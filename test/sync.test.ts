import { beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { RemoteError, type RemoteDoc, type RemoteFile, type SaveRequest } from '../src/worker/github.ts';
import type { OverlapSide } from '../src/shared/protocol.ts';
import { findRange } from '../src/shared/range.ts';
import { initialSyncState, restoreRemoved, syncDoc, type SyncState } from '../src/worker/sync.ts';

class FakeRemote implements RemoteDoc {
  file: RemoteFile | null = null;
  saves: SaveRequest[] = [];
  /** 커밋은 됐는데 응답을 잃는 상황을 만든다. */
  loseResponse = false;
  beforeWrite: (() => void) | null = null;
  #n = 0;

  push(text: string) {
    this.file = { text, sha: `sha${++this.#n}` };
  }
  async read() {
    return this.file;
  }
  async write(save: SaveRequest) {
    this.beforeWrite?.();
    this.beforeWrite = null;
    if ((this.file?.sha ?? null) !== save.baseSha) return 'stale' as const;
    this.push(save.text);
    this.saves.push(save);
    if (this.loseResponse) {
      this.loseResponse = false;
      throw new RemoteError('연결 끊김');
    }
    return { sha: this.file!.sha };
  }
  /** null이면 기록을 읽지 못하는 상황이다. */
  author: string | null = '도윤';
  async lastEdit() {
    if (this.author === null) throw new RemoteError('연결 끊김');
    return { names: [this.author], at: 0 };
  }
  async findSaves(ids: string[]) {
    return new Set(ids.filter((id) => this.saves.some((s) => s.id === id)));
  }
}

let remote: FakeRemote;
let text: Y.Text;
let state: SyncState;
const sync = (push = true) => syncDoc(text, state, remote, () => {}, { push });

beforeEach(() => {
  remote = new FakeRemote();
  text = new Y.Doc().getText('md');
  state = initialSyncState();
});

test('원본을 불러오고, 고친 내용을 저장하고, 바뀐 것이 없으면 커밋하지 않는다', async () => {
  remote.push('# 제목\n');
  await sync();
  expect(text.toString()).toBe('# 제목\n');
  expect(remote.saves).toHaveLength(0);
  text.insert(5, '본문');
  state.editors = ['지안'];
  await sync();
  await sync();
  expect(remote.saves).toMatchObject([{ text: '# 제목\n본문', editors: ['지안'] }]);
});

test('저장 직전에 다른 커밋이 들어오면 합친 뒤 저장한다', async () => {
  remote.push('하나\n둘\n');
  await sync();
  text.insert(0, '웹 ');
  remote.beforeWrite = () => remote.push('하나\n둘\n셋\n');
  await sync();
  expect(remote.file!.text).toBe('웹 하나\n둘\n셋\n');
  expect(text.toString()).toBe('웹 하나\n둘\n셋\n');
});

test('커밋은 됐는데 응답을 잃고 그 위에 다른 커밋이 쌓여도 같은 글이 두 번 들어가지 않는다', async () => {
  remote.push('하나\n');
  await sync();
  text.insert(3, '웹에서 쓴 줄\n');
  remote.loseResponse = true;
  await expect(sync()).rejects.toThrow('연결 끊김');
  text.insert(text.length, '그 뒤에 쓴 줄\n');
  remote.push(remote.file!.text + '에이전트가 쓴 줄\n');
  await sync();
  for (const line of ['웹에서 쓴 줄', '그 뒤에 쓴 줄', '에이전트가 쓴 줄']) {
    expect(remote.file!.text.split(line)).toHaveLength(2);
  }
  expect(state.attempts).toHaveLength(0);
});

test('저장하는 동안 이어서 쓴 글은 다음 저장에 들어간다', async () => {
  remote.push('a\n');
  await sync();
  text.insert(1, 'b');
  remote.beforeWrite = () => text.insert(2, 'c');
  await sync();
  expect(remote.file!.text).toBe('ab\n');
  await sync();
  expect(remote.file!.text).toBe('abc\n');
});

test('저장소에서 지워진 문서는 되살리기를 고를 때까지 저장하지 않는다', async () => {
  remote.push('내용');
  await sync();
  remote.file = null;
  text.insert(0, '새 ');
  await sync();
  expect(state.removed).toBe(true);
  expect(remote.file).toBeNull();
  restoreRemoved(state);
  await sync();
  expect(remote.file!.text).toBe('새 내용');
});

test('CRLF 문서는 CRLF로 저장한다', async () => {
  remote.push('하나\r\n둘\r\n');
  await sync();
  expect(remote.saves).toHaveLength(0);
  text.insert(0, '웹 ');
  await sync();
  expect(remote.file!.text).toBe('웹 하나\r\n둘\r\n');
});

test('같은 자리를 고치면 두 줄로 남기고 누구의 글이 어디에 있는지 기억한다', async () => {
  const change = (word: string) => {
    text.delete(4, 3);
    text.insert(4, word);
  };
  const read = ({ names, range }: OverlapSide) => {
    const { from, to } = findRange(text.doc!, range!)!;
    return [names.join(), text.toString().slice(from, to)];
  };
  remote.push('회의는 월요일\n');
  await sync();
  state.editors = ['지안'];
  change('화요일');
  remote.push('회의는 수요일\n');
  await sync();
  expect(remote.file!.text).toBe('회의는 화요일\n회의는 수요일\n');
  expect(state.overlaps.map(({ web, outside }) => [read(web), read(outside)])).toEqual([[['지안', '회의는 화요일'], ['도윤', '회의는 수요일']]]);

  // 앞서 겹친 곳을 정리하지 않아도 함께 남고, 이름을 찾지 못해도 저장한다.
  remote.author = null;
  change('목요일');
  remote.push(remote.file!.text.replace('화요일', '금요일'));
  await sync();
  expect(remote.file!.text).toBe('회의는 목요일\n회의는 금요일\n회의는 수요일\n');
  expect(state.overlaps).toHaveLength(2);
  expect(read(state.overlaps[1]!.outside)).toEqual(['', '회의는 금요일']);
});
