import type * as Y from 'yjs';
import { mergeRemote } from '../shared/merge.ts';
import type { Edit, Overlap } from '../shared/protocol.ts';
import type { RemoteDoc } from './github.ts';

/** 웹 편집기와 저장소가 마지막으로 일치한 내용. 줄바꿈은 LF로 맞춰 둔다. */
interface Base {
  text: string;
  sha: string;
}

export interface SyncState {
  base: Base | null;
  /** 결과를 확인하지 못한 저장. 커밋됐는데 응답만 잃었을 수 있어 내용을 함께 둔다. */
  attempts: { id: string; text: string }[];
  crlf: boolean;
  removed: boolean;
  editors: string[];
  /** 아직 누가 고르지 않은 겹친 곳. */
  overlaps: Overlap[];
  /** 저장된 내용을 마지막으로 고친 일. sha가 base와 다르면 지난 내용의 것이다. */
  edit: (Edit & { sha: string }) | null;
}

export const initialSyncState = (): SyncState => ({
  base: null,
  attempts: [],
  crlf: false,
  removed: false,
  editors: [],
  overlaps: [],
  edit: null,
});

const toLF = (text: string) => text.replace(/\r\n?/g, '\n');
const MAX_ROUNDS = 5;

/**
 * 편집 중인 문서와 저장소의 원본을 맞춘다.
 * 상태를 바꿀 때마다 persist를 부르므로 어느 지점에서 멈춰도 다시 실행하면 이어진다.
 */
export async function syncDoc(
  text: Y.Text,
  state: SyncState,
  remote: RemoteDoc,
  persist: () => void,
  { push }: { push: boolean },
): Promise<void> {
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const file = await remote.read();

    if (state.attempts.length && file && file.sha !== state.base?.sha) {
      // 저장소가 달라졌다. 우리가 보낸 커밋이면 그 내용을 기준으로 삼아야 같은 수정을 두 번 합치지 않는다.
      const landed = await remote.findSaves(state.attempts.map((a) => a.id));
      const ours = state.attempts.findLast((a) => landed.has(a.id));
      if (ours) {
        state.base = { text: ours.text, sha: '' };
        state.attempts = [];
        persist();
      }
    }

    if (!file) {
      if (state.base) {
        state.removed = true;
        persist();
        return;
      }
    } else {
      state.removed = false;
      const fresh: Overlap[] = [];
      if (file.sha !== state.base?.sha) {
        const incoming = toLF(file.text);
        for (const { web, outside } of mergeRemote(text, state.base?.text ?? '', incoming)) {
          const overlap = { id: crypto.randomUUID(), web: { names: [...state.editors], range: web }, outside: { names: [], range: outside } };
          state.overlaps.push(overlap);
          fresh.push(overlap);
        }
        state.crlf = file.text.includes('\r\n');
        state.base = { text: incoming, sha: file.sha };
      }
      persist();
      if (fresh.length) {
        // 우리가 저장하고 나면 마지막 수정이 우리 것이 되므로 지금 찾는다. 이름을 몰라도 저장은 한다.
        const names = (await remote.lastEdit().catch(() => null))?.names ?? [];
        for (const { outside } of fresh) outside.names = names;
        persist();
      }
    }

    const next = text.toString();
    if (!push || next === (state.base?.text ?? '')) return;

    const id = crypto.randomUUID();
    const editors = state.editors;
    state.attempts = [...state.attempts.slice(-9), { id, text: next }];
    state.editors = [];
    persist();
    let result;
    try {
      result = await remote.write({
        id,
        text: state.crlf ? next.replaceAll('\n', '\r\n') : next,
        baseSha: state.base?.sha ?? null,
        editors,
      });
    } catch (error) {
      state.editors = [...new Set([...editors, ...state.editors])];
      persist();
      throw error;
    }
    if (result !== 'stale') {
      state.base = { text: next, sha: result.sha };
      state.edit = { sha: result.sha, names: editors, at: Date.now() };
      state.attempts = [];
      persist();
      return;
    }
    state.editors = [...new Set([...editors, ...state.editors])];
    persist();
  }
  throw new Error('저장소가 계속 바뀌어 저장을 미룹니다');
}

/** 저장소에서 지워진 문서를 다음 저장 때 새 파일로 다시 만든다. */
export function restoreRemoved(state: SyncState) {
  if (!state.removed) return;
  state.base = null;
  state.attempts = [];
  state.removed = false;
}
