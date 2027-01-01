import { FileIndex, movedPath, rewriteLinks, type Move } from '../shared/links.ts';
import { blobId } from '../shared/pack.ts';
import { pathKey } from '../shared/path.ts';
import type { Edit } from '../shared/protocol.ts';
import { isReadableDoc, READ_BATCH, RemoteError, type Deletion, type Entry, type RemoteDoc, type SaveRequest, type StagePush, type Store, type Tree } from './store.ts';

const SAVE_ID = /^Vaultroom-Save: (\S+)$/m;
const EDITORS = /^편집: (.+)$/m;
const MOVED = /^(.+?) (폴더 )?이름을 (.+)로 변경$/;
const REMOVED = /^(.+) 삭제$/;
const RESTORED = /^(.+) 되살림$/;
const ADDED = /^.+ 추가$/;
const IMPORTED = /^옵시디언에서 .+ 옮김$/;
/** 이름을 여러 번 바꾼 문서에서 거슬러 올라갈 횟수. */
const MAX_MOVES = 5;

export interface Commit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } | null };
  parents: { sha: string }[];
}

export const saveMessage = (path: string, { id, baseSha, editors }: SaveRequest) =>
  `${path} ${baseSha ? '수정' : '추가'}\n\n${editors.length ? `편집: ${editors.join(', ')}\n\n` : ''}Vaultroom-Save: ${id}`;
export const addMessage = (path: string, editor: string) => `${path} 추가\n\n편집: ${editor}`;
/** 메시지에 적은 편집한 사람. */
export const editorsOf = (message: string): string | null => EDITORS.exec(message)?.[1] ?? null;

/** ids 가운데 commits에 들어 있는 저장. */
export function landedSaves(ids: string[], commits: Commit[]): Set<string> {
  const seen = new Set(commits.map((c) => SAVE_ID.exec(c.commit.message)?.[1]));
  return new Set(ids.filter((id) => seen.has(id)));
}

/**
 * 저장소 기록에서 마지막으로 고친 사람과 시각을 찾는다.
 * 이름 바꾸기와 그때 따라온 링크 수정, 삭제와 되살리기는 글을 고친 일이 아니라서 건너뛰고, 옮기기 전 경로의 기록을 이어 본다.
 */
export async function findLastEdit(doc: string, history: (path: string, from: string | null) => Promise<Commit[]>): Promise<Edit | null> {
  let path = doc;
  let from: string | null = null;
  let moved: Edit | null = null;
  for (let i = 0; i <= MAX_MOVES; i++) {
    const now = path;
    for (const commit of await history(path, from)) {
      const { message } = commit.commit;
      const move = moveOf(message);
      if (!move && removedBy(message) === null && !isRestore(message)) return editOf(commit);
      moved ??= editOf(commit);
      if (!move) continue;
      path = movedPath(now, { ...move, from: move.to, to: move.from });
      if (path === now) continue;
      if (!commit.parents[0]) return moved;
      from = commit.parents[0].sha;
      break;
    }
    if (path === now) break;
  }
  return moved;
}

/** 웹에서 이름을 바꾼 커밋이면 무엇을 옮겼는지. */
function moveOf(message: string): Move | null {
  const [, from, folder, to] = MOVED.exec(message.split('\n', 1)[0]!) ?? [];
  return from && to && EDITORS.test(message) ? { from, to, folder: !!folder } : null;
}

const byEditor = (message: string, headline: RegExp) => (EDITORS.test(message) ? headline.exec(message.split('\n', 1)[0]!) : null);

/** 웹에서 문서를 지운 커밋이면 그 경로. */
export const removedBy = (message: string): string | null => byEditor(message, REMOVED)?.[1] ?? null;
const isRestore = (message: string) => byEditor(message, RESTORED) !== null;

/** 웹에서 올린 커밋인가. 문서가 지워지는 웹 커밋은 removedBy로 알 수 있는 것뿐이다. */
export const isOurs = (message: string) =>
  SAVE_ID.test(message) || moveOf(message) !== null || [REMOVED, RESTORED, ADDED, IMPORTED].some((headline) => byEditor(message, headline));

/** 웹에서 저장한 커밋의 작성자는 토큰 주인이라, 메시지에 적은 이름을 쓴다. */
export function editOf({ commit }: Commit): (Edit & { at: number }) | null {
  if (!commit.author) return null;
  const names = isOurs(commit.message) ? (EDITORS.exec(commit.message)?.[1]?.split(', ') ?? []) : [commit.author.name];
  return { names, at: Date.parse(commit.author.date) };
}

/** 커밋에서 지금 없는 지운 문서를 모은다. 웹 밖에서 올린 커밋이 무엇을 지웠는지는 outside가 알려 준다. */
export function deletionsOf(commits: Commit[], tree: Tree, more: boolean, outside: (commit: Commit) => { paths: string[]; more: boolean } | null): { docs: Deletion[]; more: boolean } {
  const taken = new Set(tree.entries.map((e) => pathKey(e.path)));
  const docs: Deletion[] = [];
  for (const commit of commits) {
    const parent = commit.parents[0]?.sha;
    const edit = editOf(commit);
    if (!parent || !edit) continue;
    const removed = removedBy(commit.commit.message);
    const known = removed === null ? outside(commit) : { paths: [removed], more: false };
    if (known?.more) more = true;
    for (const path of known?.paths ?? []) {
      if (taken.has(pathKey(path))) continue;
      taken.add(pathKey(path)); // 여러 번 지웠으면 마지막 것만 보여 준다.
      docs.push({ path, parent, ...edit });
    }
  }
  return { docs, more };
}

const isVisible = (path: string) => path.split('/').every((part) => !part.startsWith('.'));

export const treeOf = (commit: string, files: Entry[]): Tree => ({ commit, entries: files.filter((e) => isVisible(e.path)), hidden: files.filter((e) => !isVisible(e.path)) });

/** 커밋 하나에서 바꿀 파일. sha가 null이면 지운다. */
export type Change = { path: string; mode: string } & ({ sha: string | null } | { content: string });

const MAX_ROUNDS = 3;

/** 저장소 전체를 다루는 작업. 목록을 읽고 바꿀 것을 계산해 커밋 하나로 올린다. 어떻게 읽고 올리는지만 저장소마다 다르다. */
export abstract class CommitStore implements Store {
  abstract doc(path: string): RemoteDoc;
  abstract tree(): Promise<Tree>;
  abstract get lastTree(): Tree | null;
  abstract open(path: string): Promise<ReadableStream | null>;
  abstract addFile(path: string, bytes: Uint8Array, editor: string): Promise<boolean>;
  abstract deleted(tree: Tree): Promise<{ docs: Deletion[]; more: boolean }>;
  abstract stage(push: StagePush): Promise<'ok' | 'stale'>;
  abstract staged(branch: string): Promise<{ commit: string; ids: Set<string> } | null>;
  abstract dropStaged(branch: string): Promise<void>;

  /** tree 위에 커밋을 올린다. 그사이 다른 커밋이 올라왔으면 아무것도 바꾸지 않고 false를 돌려준다. what은 실패했을 때 알릴 말. */
  protected abstract commit(what: string, tree: Tree, changes: Change[], message: string, beforePublish?: () => void): Promise<boolean>;
  /** 여러 문서를 한꺼번에 읽는다. 온전히 읽지 못한 문서는 null이다. */
  protected abstract readTexts(docs: Entry[]): Promise<(string | null)[]>;
  /** 문서 하나를 원본 그대로 읽는다. UTF-8이 아니면 null. */
  protected abstract exactText(doc: Entry): Promise<string | null>;
  protected abstract shaAt(commit: string, path: string): Promise<string>;

  /** 그사이 다른 커밋이 생기면 처음부터 다시 계산한다. */
  async rename(move: Move, editor: string, check: (tree: Tree) => void, beforePublish: () => void): Promise<number> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      const edited = await this.#relink(tree, move);
      const changes: Change[] = [];
      let relinked = 0;
      for (const { path, mode, sha } of [...tree.entries, ...tree.hidden]) {
        const to = movedPath(path, move);
        const content = edited.get(path);
        if (to !== path) changes.push({ path, mode, sha: null });
        else if (content !== undefined) relinked++;
        if (to !== path || content !== undefined) changes.push({ path: to, mode, ...(content === undefined ? { sha } : { content }) });
      }
      const links = relinked ? `링크를 고친 문서: ${relinked}개\n` : '';
      const message = `${move.from} ${move.folder ? '폴더 ' : ''}이름을 ${move.to}로 변경\n\n${links}편집: ${editor}`;
      if (await this.commit('이름을 바꾸지', tree, changes, message, beforePublish)) return relinked;
    }
    throw new RemoteError('저장소가 계속 바뀌어 이름을 바꾸지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  async remove(path: string, editor: string, check: (tree: Tree) => void): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      const { mode } = tree.entries.find((e) => e.path === path)!;
      if (await this.commit('문서를 삭제하지', tree, [{ path, mode, sha: null }], `${path} 삭제\n\n편집: ${editor}`)) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 삭제하지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  async restore({ path, parent }: Deletion, editor: string, check: (tree: Tree) => void): Promise<void> {
    const sha = await this.shaAt(parent, path);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      if (await this.commit('문서를 되살리지', tree, [{ path, mode: '100644', sha }], `${path} 되살림\n\n편집: ${editor}`)) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 되살리지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  async place(plan: (tree: Tree) => { path: string; sha: string }[], message: (count: number) => string): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      const files = plan(tree);
      if (!files.length) return;
      if (await this.commit('파일을 옮기지', tree, files.map(({ path, sha }) => ({ path, mode: '100644', sha })), message(files.length))) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 옮기지 못했습니다. 잠시 뒤 다시 눌러 주세요');
  }

  async texts(docs: Entry[]): Promise<string[]> {
    const texts = await this.readTexts(docs);
    for (const [n, doc] of docs.entries()) texts[n] ??= (await this.exactText(doc)) ?? '';
    return texts as string[];
  }

  /** 이름을 바꾸면 내용이 달라지는 문서와 그 새 내용. */
  async #relink(tree: Tree, move: Move): Promise<Map<string, string>> {
    const paths = tree.entries.map((e) => e.path);
    const before = new FileIndex(paths);
    const after = new FileIndex(paths.map((p) => movedPath(p, move)));
    const rewrite = (path: string, text: string) => rewriteLinks(text, path, move, before, after);

    const docs = tree.entries.filter(isReadableDoc);
    const edited = new Map<string, string>();
    for (let i = 0; i < docs.length; i += READ_BATCH) {
      const batch = docs.slice(i, i + READ_BATCH);
      const texts = await this.readTexts(batch);
      for (const [n, doc] of batch.entries()) {
        const text = texts[n];
        if (text !== null && rewrite(doc.path, text!) === text) continue;
        // GitHub의 GraphQL은 큰 문서를 자르고 깨진 글자를 바꿔 준다. 고칠 문서가 원본과 다르면 원본 바이트로 다시 읽는다.
        const exact = text !== null && (await blobId(new TextEncoder().encode(text!))) === doc.sha;
        const original = exact ? text! : await this.exactText(doc);
        if (original === null) continue;
        const next = rewrite(doc.path, original);
        if (next !== original) edited.set(doc.path, next);
      }
    }
    return edited;
  }
}
