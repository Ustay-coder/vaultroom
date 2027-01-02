import type { MoveStatus } from '../shared/protocol.ts';
import { FLUSH, line } from './export.ts';
import { BadPack, Input, type Objects, PushRefused } from './objects.ts';
import type { Env } from './index.ts';

const KEY = 'move';
const SERVICE = 'git-upload-pack';
/** 도중에 꺼지지 않았다면 이 안에 끝난다. */
const STUCK = 15 * 60_000;
/** 마지막으로 가져온 뒤, 배포로 꺼지던 옛 편집 서버가 GitHub에 남긴 글이 있는지 다시 보는 간격. */
const SETTLE = 3_000;

interface State {
  /** 가져오기 시작한 시각. 쉬고 있으면 null. */
  running: number | null;
  /** 마지막으로 가져온 커밋과 시각. */
  commit: string | null;
  at: number | null;
  error: string | null;
  /** GitHub 대신 여기를 원본으로 쓰기 시작했다. 그 뒤로는 GitHub에서 가져오지 않는다. */
  moved: boolean;
}

/** 관리자에게 그대로 보여 줄 까닭. */
class MoveError extends Error {}

/** 문서를 GitHub에 두던 사이트를, 기록까지 그대로 Vaultroom에 직접 두게 옮긴다. GitHub에는 아무것도 쓰지 않는다. */
export class Mover {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly objects: Objects,
    private readonly env: Env,
    private readonly store: { head: () => string; has: (commit: string) => boolean; count: () => number; accept: (from: string, to: string) => void },
  ) {}

  status(): MoveStatus {
    const { running, at, error, commit } = this.#state();
    return { running: running !== null && running > Date.now() - STUCK, at, error, commits: commit === null ? 0 : this.store.count() };
  }

  async start() {
    if (this.status().running) return;
    this.#save({ ...this.#state(), running: Date.now(), error: null, moved: false });
    await this.storage.setAlarm(Date.now());
  }

  /** 시작해 둔 가져오기가 있으면 한다. */
  async run() {
    if (this.#state().running === null) return;
    let error: string | null = null;
    try {
      await this.#copy();
    } catch (reason) {
      console.error('move failed', reason instanceof Error ? reason.message : reason);
      error = reason instanceof MoveError || reason instanceof PushRefused ? reason.message : 'GitHub에서 기록을 가져오지 못했습니다';
    }
    this.#save({ ...this.#state(), running: null, error });
  }

  /** 여기를 원본으로 쓰기 직전에 나머지를 가져온다. 이번에 처음 옮겼으면 true. */
  async finish(): Promise<boolean> {
    const state = this.#state();
    if (state.moved) return false;
    // 빈 사이트를 열면 편집 중이던 문서가 모두 지워진 것으로 보인다.
    if (state.commit === null) throw new Error('GitHub에서 기록을 먼저 가져와야 합니다. STORE 설정을 지우고 다시 배포하세요');
    await this.#copy();
    do await new Promise((resolve) => setTimeout(resolve, SETTLE));
    while (await this.#copy());
    this.#save({ ...this.#state(), running: null, error: null, moved: true });
    return true;
  }

  /** 새로 가져온 것이 있으면 true. */
  async #copy(): Promise<boolean> {
    const { GITHUB_GIT_URL, GITHUB_REPO, GITHUB_BRANCH, GITHUB_TOKEN } = this.env;
    const url = `${GITHUB_GIT_URL}/${GITHUB_REPO}.git`;
    const headers = { Authorization: `Basic ${btoa(`x-access-token:${GITHUB_TOKEN}`)}`, 'User-Agent': 'git/vaultroom' };
    const refs = await fetch(`${url}/info/refs?service=${SERVICE}`, { headers, signal: AbortSignal.timeout(20_000) });
    if (!refs.ok) throw new MoveError(`GitHub가 답하지 않았습니다 (${refs.status})`);
    const theirs = (await refs.text()).split('\n').find((text) => text.endsWith(` refs/heads/${GITHUB_BRANCH}`))?.match(/([0-9a-f]{40}) /)?.[1];
    if (!theirs) throw new MoveError(`GitHub 저장소에 ${GITHUB_BRANCH} 브랜치가 없습니다`);
    const head = this.store.head();
    if (theirs !== head) {
      if (this.store.has(theirs)) throw new MoveError('Vaultroom에만 있는 글이 있습니다. GitHub에 먼저 올려 주세요');
      const have = this.#state().commit === null ? '' : line(`have ${head}\n`);
      const answer = await fetch(`${url}/${SERVICE}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': `application/x-${SERVICE}-request` },
        body: `${line(`want ${theirs} side-band-64k no-progress agent=vaultroom\n`)}${FLUSH}${have}${line('done\n')}`,
      });
      if (!answer.ok || !answer.body) throw new MoveError(`GitHub가 기록을 보내지 않았습니다 (${answer.status})`);
      await this.objects.unpack(packIn(answer.body));
      this.store.accept(head, theirs);
    }
    this.#save({ ...this.#state(), commit: theirs, at: Date.now() });
    return theirs !== head;
  }

  #state(): State {
    return this.storage.kv.get<State>(KEY) ?? { running: null, commit: null, at: null, error: null, moved: false };
  }

  #save(state: State) {
    this.storage.kv.put<State>(KEY, state);
  }
}

/** 여러 채널로 섞여 오는 답에서 묶음만 꺼낸다. */
function packIn(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const input = new Input(body);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const length = parseInt((await input.take(4)).toString('latin1'), 16);
        if (length === 0) return controller.close();
        if (!(length > 4)) throw new BadPack('bad packet');
        const packet = await input.take(length - 4);
        if (packet[0] === 1) return controller.enqueue(packet.subarray(1));
        if (packet[0] === 3) throw new MoveError(`GitHub가 기록을 보내지 못했습니다 (${packet.toString('utf8', 1, 200).trim()})`);
      }
    },
  });
}
