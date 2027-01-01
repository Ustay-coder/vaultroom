import { missing, packOf, packSize, readPackets, type History } from './export.ts';
import type { Objects } from './objects.ts';
import type { BackupStatus } from '../shared/protocol.ts';
import { NO_COMMIT } from '../shared/pack.ts';

const KEY = 'backup';
const REF = 'refs/heads/main';
/** 실패가 이어져도 이만큼마다는 다시 해 본다. */
const MAX_WAIT = 6 * 60 * 60_000;

/** 정한 때에서 이만큼 지나도 끝나지 않았으면 도중에 꺼진 것이다. */
const STUCK = 15 * 60_000;

interface Config {
  /** 주소를 바꾸거나 끈 뒤에 앞선 백업의 결과가 덮어쓰지 않게 구별한다. */
  id: string;
  url: string;
  user: string;
  token: string;
  /** 다음에 보낼 시각. 보낼 것이 없으면 null. */
  next: number | null;
  /** 마지막으로 보낸 커밋과 시각. */
  commit: string | null;
  at: number | null;
  error: string | null;
  failures: number;
}

/** 관리자에게 그대로 보여 줄 까닭. */
class BackupError extends Error {}

/** 문서와 기록을 사용자가 고른 Git 저장소로 보낸다. 어느 서비스든 git push를 받으면 된다. 그쪽 기록은 덮어쓰지 않는다. */
export class Backup {
  #pushing = false;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly objects: Objects,
    private readonly history: () => History,
    /** 글이 바뀌고 보낼 때까지 모아 두는 시간. */
    private readonly wait: number,
  ) {}

  /** 토큰은 돌려주지 않는다. */
  status(): BackupStatus {
    const config = this.#config();
    if (!config) return { url: null };
    const { url, at, error, commit, next } = config;
    return { url, at, error, latest: commit === this.history().head, running: this.#pushing || (next !== null && next <= Date.now()) };
  }

  /** 잘못 적었으면 까닭을 돌려준다. */
  async set(asked: string, token: string): Promise<string | null> {
    const url = URL.parse(asked.trim());
    const isLocal = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
    if (!url || (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) || url.pathname === '/') return 'https://로 시작하는 Git 저장소 주소를 적어 주세요';
    if (!token.trim()) return '토큰을 적어 주세요';
    // 대부분의 서비스는 토큰만 보고, 몇몇은 정해진 사용자 이름을 주소에 적게 한다.
    const user = decodeURIComponent(url.username) || 'vaultroom';
    const clean = url.origin + url.pathname.replace(/\/+$/, '');
    this.#save({ id: crypto.randomUUID(), url: clean, user, token: token.trim(), next: null, commit: null, at: null, error: null, failures: 0 });
    await this.now();
    return null;
  }

  async stop() {
    this.storage.kv.delete(KEY);
    await this.storage.deleteAlarm();
  }

  async now() {
    const config = this.#config();
    if (config) await this.#schedule(config, 0);
  }

  /** 새 커밋이 생겼다. 이미 보낼 때를 정해 두었으면 그때 함께 보낸다. */
  async changed() {
    const config = this.#config();
    if (config && (config.next === null || config.next < Date.now() - STUCK)) await this.#schedule(config, this.wait);
  }

  async run() {
    const config = this.#config();
    if (!config || config.next === null || this.#pushing) return;
    this.#pushing = true;
    let sent: { commit: string; url: string } | null = null;
    let error = '';
    try {
      sent = await this.#push(config);
    } catch (reason) {
      console.error('backup failed', reason instanceof Error ? reason.message : reason);
      error = reason instanceof BackupError ? reason.message : '백업할 저장소에 연결하지 못했습니다';
    } finally {
      this.#pushing = false;
    }
    const latest = this.#config();
    if (!latest) return;
    if (latest.id !== config.id) return this.now();
    if (!sent) {
      const failures = latest.failures + 1;
      return this.#schedule({ ...latest, error, failures }, Math.min(this.wait * 2 ** failures, MAX_WAIT));
    }
    const done = { ...latest, url: sent.url, commit: sent.commit, at: Date.now(), error: null, failures: 0, next: null };
    // 보내는 사이에 쓴 글은 다음에 보낸다.
    if (sent.commit === this.history().head) this.#save(done);
    else await this.#schedule(done, this.wait);
  }

  async #push({ url: asked, user, token }: Config): Promise<{ commit: string; url: string }> {
    const headers = { Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`, 'User-Agent': 'git/vaultroom' };
    const query = '/info/refs?service=git-receive-pack';
    let url = asked;
    const look = () => fetch(url + query, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    let res = await look();
    const moved = res.status >= 300 && res.status < 400 ? URL.parse(res.headers.get('location') ?? '', url + query) : null;
    // 토큰을 다른 서버에 넘기지 않게, 같은 서버 안에서 옮긴 주소만 따라간다.
    if (moved?.origin === new URL(url).origin && moved.href.endsWith(query)) {
      url = moved.href.slice(0, -query.length);
      res = await look();
    }
    if (res.status === 401 || res.status === 403) throw new BackupError('저장소에서 토큰을 받아 주지 않았습니다. 토큰이 맞는지, 쓰기 권한이 있는지 확인해 주세요');
    if (res.status === 404) throw new BackupError('저장소를 찾지 못했습니다. 주소와 토큰의 권한을 확인해 주세요');
    if (!res.ok) throw new BackupError(`저장소가 답하지 않았습니다 (${res.status})`);
    if (!res.headers.get('content-type')?.startsWith('application/x-git-receive-pack-advertisement')) throw new BackupError('Git 저장소 주소가 아닙니다');
    const lines = readPackets(Buffer.from(await res.arrayBuffer())) ?? [];
    const theirs = lines.map((line) => line.split('\0')[0]!.trim()).find((line) => line.endsWith(` ${REF}`))?.slice(0, 40) ?? null;

    const history = this.history();
    const commit = history.head;
    if (theirs === commit) return { commit, url };
    if (theirs && !history.has(theirs)) throw new BackupError('그 저장소의 main에 Vaultroom이 올리지 않은 글이 있습니다. 덮어쓰지 않았습니다. 빈 저장소를 새로 만들어 주세요');

    const ids = missing(this.objects, history, theirs ? [theirs] : [], commit);
    const command = `${theirs ?? NO_COMMIT} ${commit} ${REF}\0 report-status agent=vaultroom\n`;
    const head = `${(command.length + 4).toString(16).padStart(4, '0')}${command}0000`;
    const { readable, writable } = new FixedLengthStream(head.length + packSize(this.objects, ids));
    const sending = (async () => {
      const writer = writable.getWriter();
      for (const chunk of packOf(this.objects, ids, head)) await writer.write(chunk);
      await writer.close();
    })();
    // 다 받기 전에 거절하면 보내기도 실패한다. 까닭은 응답에 있다.
    sending.catch(() => {});
    const pushed = await fetch(`${url}/git-receive-pack`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-git-receive-pack-request' },
      body: readable,
      redirect: 'manual',
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const report = await pushed.text();
    if (pushed.status === 401 || pushed.status === 403) throw new BackupError('토큰에 이 저장소에 쓸 권한이 없습니다');
    if (!pushed.ok) throw new BackupError(`저장소가 글을 받지 않았습니다 (${pushed.status})`);
    if (!report.includes(`ok ${REF}`) || report.includes(`ng ${REF}`)) {
      const why = /(?:ng refs\/heads\/main|unpack) (?!ok\b)([^\n]+)/.exec(report)?.[1]?.slice(0, 200);
      throw new BackupError(`저장소가 글을 받지 않았습니다${why ? ` (${why})` : ''}`);
    }
    return { commit, url };
  }

  async #schedule(config: Config, wait: number) {
    const next = Date.now() + wait;
    this.#save({ ...config, next });
    await this.storage.setAlarm(next);
  }

  #config(): Config | null {
    return this.storage.kv.get<Config>(KEY) ?? null;
  }

  #save(config: Config) {
    this.storage.kv.put<Config>(KEY, config);
  }
}
