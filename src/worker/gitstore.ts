import { DurableObject } from 'cloudflare:workers';
import { Backup } from './backup.ts';
import type { Commit } from './commits.ts';
import type { Env } from './index.ts';
import { serveClone, streamOf, zipFiles, type History } from './export.ts';
import { BadPack, BLOB, COMMIT, isFolder, Objects, PushRefused, TREE, type TreeEntry } from './objects.ts';
import { changesOf, checkTree, diffTrees, newCommits, serveReceive } from './receive.ts';
import { Mover } from './move.ts';
import { isMoved } from './site.ts';
import type { Entry } from './store.ts';
import type { BackupStatus, MoveStatus } from '../shared/protocol.ts';

/** 폴더를 펼쳐 기억해 둘 항목 수. */
const MAX_CACHED = 50_000;
/** 내용을 한 번에 넘길 크기. Durable Object와 주고받는 값은 32MB까지다. */
const ANSWER_BYTES = 8_000_000;
/** 메모리에 펼쳐 넘길 수 있는 파일. */
export const MAX_READ_BYTES = 20_000_000;

/** 이미 넣어 둔 내용(sha)을 경로에 놓는다. null이면 지운다. */
export type Placing = { path: string; mode: string; sha: string | null };
/** conflict는 같은 이름의 파일과 폴더가 함께 생기는 경우다. */
export type Outcome = 'ok' | 'stale' | 'conflict';

/** 올려도 되는 사람이면 Worker가 붙인다. */
export const CAN_PUSH = 'x-vaultroom-can-push';

/** 파일 하나를 여는 주소. 밖에서 온 요청은 이 주소로 오지 않는다. RPC로 스트림을 돌려주면 다 읽어도 기록에 취소된 것으로 남는다. */
export const OPEN = '/open';

type CommitRow = { id: string; parent: string | null; message: string; author: string; at: number };

/**
 * 문서 원본을 Git 형식 그대로 보관한다. GitHub 없이 쓰는 사이트에 하나 있다.
 *
 * 커밋에는 넣은 차례(seq)가 있고, 부모는 늘 자식보다 앞선다. 마지막 커밋이 지금 글이다. 형식이 Git이라 언제든 git clone으로 기록까지 가지고 나갈 수 있다.
 */
export class GitStore extends DurableObject<Env> {
  readonly #objects: Objects;
  readonly #backup: Backup;
  readonly #mover: Mover;
  #folders = new Map<string, TreeEntry[]>();
  #cached = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#objects = new Objects(ctx.storage);
    this.#backup = new Backup(ctx.storage, this.#objects, () => this.#history(), Number(env.BACKUP_IDLE_MS));
    this.#mover = new Mover(ctx.storage, this.#objects, env, {
      head: () => this.#head(),
      has: (commit) => this.#seq(commit) !== null,
      count: () => ctx.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM commits').one().n,
      accept: (from, to) => this.#accept(from, to),
    });
    const { sql } = ctx.storage;
    sql.exec('CREATE TABLE IF NOT EXISTS commits (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, parent TEXT, message TEXT NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL)');
    // 처음 만든 표에는 합친 커밋의 나머지 부모가 없다.
    if (!sql.exec<{ name: string }>('PRAGMA table_info(commits)').toArray().some(({ name }) => name === 'merged')) sql.exec("ALTER TABLE commits ADD COLUMN merged TEXT NOT NULL DEFAULT ''");
    sql.exec('CREATE TABLE IF NOT EXISTS changes (path TEXT NOT NULL, seq INTEGER NOT NULL, removed INTEGER NOT NULL, PRIMARY KEY (path, seq)) WITHOUT ROWID');
    sql.exec('CREATE INDEX IF NOT EXISTS removals ON changes (seq) WHERE removed = 1');
    sql.exec('CREATE TABLE IF NOT EXISTS staged (branch TEXT PRIMARY KEY, id TEXT NOT NULL)');
    if (!sql.exec('SELECT 1 FROM commits LIMIT 1').toArray().length) {
      ctx.storage.transactionSync(() => this.#record(this.#objects.putTree([]), null, 'Vaultroom 시작', 'Vaultroom', []));
    }
    // 다 옮기기 전에는 아무 요청도 받지 않는다. 실패하면 다음 요청 때 다시 한다.
    if (isMoved(env)) {
      void ctx.blockConcurrencyWhile(async () => {
        // 되돌릴 수 있게 그 뒤에 쓴 글도 GitHub에 남긴다.
        if ((await this.#mover.finish()) && env.GITHUB_BRANCH === 'main') await this.#backup.set(`${env.GITHUB_GIT_URL.replace('://', '://x-access-token@')}/${env.GITHUB_REPO}.git`, env.GITHUB_TOKEN!);
      });
    }
  }

  /** known이 지금 커밋이면 목록은 null이다. */
  tree(known: string | null): { commit: string; files: Entry[] | null } {
    const commit = this.#head();
    return { commit, files: commit === known ? null : this.#files(commit) };
  }

  /** 파일이 없으면 null. known과 같거나 펼치기에 너무 크면 내용은 null이다. */
  read(path: string, known: string | null): { sha: string; mode: string; size: number; bytes: Uint8Array | null } | null {
    const entry = this.#at(this.#head(), path);
    if (!entry) return null;
    const { size } = this.#objects.find(entry.id)!;
    return { sha: entry.id, mode: entry.mode, size, bytes: entry.id === known || size > MAX_READ_BYTES ? null : this.#objects.read(entry.id) };
  }

  shaAt(commit: string, path: string): string | null {
    return this.#seq(commit) === null ? null : (this.#at(commit, path)?.id ?? null);
  }

  /** 앞에서부터 한 번에 넘길 수 있는 만큼만 준다. 펼치기에 너무 큰 것은 null이다. */
  blobs(ids: string[]): (Uint8Array | null)[] {
    const found: (Uint8Array | null)[] = [];
    let total = 0;
    for (const id of ids) {
      const size = this.#objects.find(id)?.size ?? Infinity;
      if (size <= MAX_READ_BYTES && total && total + size > ANSWER_BYTES) break;
      found.push(size > MAX_READ_BYTES ? null : this.#objects.read(id));
      if (size <= MAX_READ_BYTES) total += size;
    }
    return found;
  }

  /** 파일 하나가 base 그대로일 때만 바꾼다. base가 null이면 없을 때만 만든다. 다른 파일이 바뀐 것은 상관없다. */
  save(path: string, bytes: Uint8Array, base: string | null, message: string, author: string): { sha: string } | 'stale' | 'conflict' {
    if ((this.#at(this.#head(), path)?.id ?? null) !== base) return 'stale';
    const sha = this.#objects.put(BLOB, bytes);
    const mode = this.#at(this.#head(), path)?.mode ?? '100644';
    const outcome = sha === base ? 'ok' : this.commit(this.#head(), [{ path, mode, sha }], message, author);
    return outcome === 'ok' ? { sha } : outcome;
  }

  /** 아직 어느 경로에도 놓지 않은 내용을 넣는다. */
  add(contents: Uint8Array[]): string[] {
    return contents.map((bytes) => this.#objects.put(BLOB, bytes));
  }

  /** parent가 마지막 커밋일 때만 그 위에 올린다. */
  commit(parent: string, changes: Placing[], message: string, author: string): Outcome {
    if (parent !== this.#head()) return 'stale';
    for (const { sha } of changes) if (sha && this.#objects.find(sha)?.type !== BLOB) throw new Error(`missing blob ${sha}`);
    try {
      this.ctx.storage.transactionSync(() => {
        const root = this.#apply(this.#rootOf(parent), changes.map((change) => ({ ...change, parts: change.path.split('/') })));
        this.#record(root ?? this.#objects.putTree([]), parent, message, author, changes);
      });
    } catch (error) {
      if (error instanceof Conflict) return 'conflict';
      throw error;
    }
    this.ctx.waitUntil(this.#backup.changed());
    return 'ok';
  }

  /** 응답을 잃은 커밋이 실제로 올라갔는지. */
  landed(parent: string, message: string): boolean {
    return this.ctx.storage.sql.exec('SELECT 1 FROM commits WHERE parent = ? AND message = ?', parent, message).toArray().length > 0;
  }

  /** path를 바꾼 커밋을 from부터 거슬러 올라가며 찾는다. */
  history(path: string, from: string | null, count: number): Commit[] {
    const last = from ? this.#seq(from) : Number.MAX_SAFE_INTEGER;
    if (last === null) return [];
    return this.ctx.storage.sql
      .exec<CommitRow>('SELECT id, parent, message, author, at FROM changes JOIN commits USING (seq) WHERE path = ? AND seq <= ? ORDER BY seq DESC LIMIT ?', path, last, count)
      .toArray()
      .map(toCommit);
  }

  /** 파일이 없어진 커밋과 없어진 문서. 최근 것부터 준다. */
  removals(count: number): { commit: Commit; paths: string[] }[] {
    const rows = this.ctx.storage.sql
      .exec<CommitRow & { seq: number }>('SELECT seq, id, parent, message, author, at FROM commits WHERE seq IN (SELECT DISTINCT seq FROM changes WHERE removed = 1 ORDER BY seq DESC LIMIT ?) ORDER BY seq DESC', count)
      .toArray();
    return rows.map((row) => ({
      commit: toCommit(row),
      paths: this.ctx.storage.sql
        .exec<{ path: string }>("SELECT path FROM changes INDEXED BY removals WHERE removed = 1 AND seq = ? AND path LIKE '%.md'", row.seq)
        .toArray()
        .map(({ path }) => path),
    }));
  }

  /** 옮길 볼트의 내용을 받아 둔다. 어느 경로에 놓을지는 commit이 정한다. */
  async stage(branch: string, from: string | null, to: string, pack: ReadableStream): Promise<'ok' | 'stale' | 'bad'> {
    if (this.#staged(branch) !== from) {
      // 다 받아야 보낸 쪽이 거절한 까닭을 읽는다.
      await pack.pipeTo(new WritableStream());
      return 'stale';
    }
    try {
      await this.#objects.unpack(pack);
      const tree = this.#objects.find(to)?.type === COMMIT ? this.#rootOf(to) : null;
      if (!tree || this.#objects.find(tree)?.type !== TREE) return 'bad';
      if (this.#objects.entries(tree).some(({ id }) => this.#objects.find(id)?.type !== BLOB)) return 'bad';
    } catch (error) {
      if (!(error instanceof BadPack)) throw error;
      console.error('bad pack', error.message);
      return 'bad';
    }
    // 받는 사이에 다른 곳에서 먼저 올렸을 수 있다.
    if (this.#staged(branch) !== from) return 'stale';
    this.ctx.storage.transactionSync(() => {
      if (from && from !== to) this.#dropStage(from, this.#rootOf(to));
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO staged (branch, id) VALUES (?, ?)', branch, to);
    });
    return 'ok';
  }

  staged(branch: string): { commit: string; ids: string[] } | null {
    const commit = this.#staged(branch);
    return commit === null ? null : { commit, ids: this.#objects.entries(this.#rootOf(commit)).map(({ id }) => id) };
  }

  dropStaged(branch: string) {
    const commit = this.#staged(branch);
    if (!commit) return;
    this.ctx.storage.transactionSync(() => {
      this.#dropStage(commit, null);
      this.ctx.storage.sql.exec('DELETE FROM staged WHERE branch = ?', branch);
    });
  }

  backupStatus(): BackupStatus {
    return this.#backup.status();
  }

  setBackup(url: string, token: string): Promise<string | null> {
    return this.#backup.set(url, token);
  }

  async backupNow() {
    await this.#backup.now();
  }

  async stopBackup() {
    await this.#backup.stop();
  }

  moveStatus(): MoveStatus {
    return this.#mover.status();
  }

  async startMove() {
    await this.#mover.start();
  }

  override async alarm() {
    await this.#mover.run();
    await this.#backup.run();
  }

  /** 흘려보낼 만큼 큰 것을 꺼낸다. 꺼내도 되는 사람인지는 Worker가 먼저 확인한다. */
  override async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === OPEN) {
      const entry = this.#at(this.#head(), searchParams.get('path')!);
      if (!entry) return new Response(null, { status: 404 });
      return new Response(streamOf(this.#objects.zipped(entry.id)).pipeThrough(new DecompressionStream('deflate')));
    }
    if (pathname === '/api/export.zip') {
      const head = this.#head();
      return zipFiles(this.#objects, this.#files(head), this.#commit(head)!.at);
    }
    const isPush = pathname.endsWith('/git-receive-pack') || (pathname.endsWith('/info/refs') && searchParams.get('service') === 'git-receive-pack');
    if (!isPush) return serveClone(request, this.#objects, this.#history());
    if (request.headers.get(CAN_PUSH) !== '1') return new Response('읽기만 할 수 있는 주소입니다\n', { status: 403 });
    return serveReceive(request, this.#objects, this.#head(), (from, to) => this.#accept(from, to));
  }

  #history(): History {
    return {
      head: this.#head(),
      has: (id) => this.#seq(id) !== null,
      missing: (haves, want) => this.#missing(haves, want),
      rootOf: (id) => this.#rootOf(id),
      latest: (ids) => ids.reduce<string | null>((best, id) => (best === null || this.#seq(id)! > this.#seq(best)! ? id : best), null),
    };
  }

  #missing(haves: string[], want: string): { commits: string[]; edge: string[] } {
    const wanted = new Map([...haves.map((id) => [id, false] as const), ...(haves.includes(want) ? [] : [[want, true] as const])]);
    const commits: string[] = [];
    const edge = new Set(haves.slice(0, 1));
    let left = haves.includes(want) ? 0 : 1;
    // 부모가 늘 앞서므로 뒤에서부터 보면 차례가 왔을 때 누구의 것인지 이미 정해져 있다.
    const rows = this.ctx.storage.sql.exec<{ id: string; parent: string | null; merged: string }>('SELECT id, parent, merged FROM commits ORDER BY seq DESC');
    for (const { id, parent, merged } of rows) {
      if (!left) break;
      const isWanted = wanted.get(id);
      if (isWanted === undefined) continue;
      if (isWanted) {
        left--;
        commits.push(id);
      }
      for (const up of parent ? [parent, ...merged.split(' ').filter(Boolean)] : []) {
        const before = wanted.get(up);
        if (isWanted && before === undefined) {
          wanted.set(up, true);
          left++;
        } else if (!isWanted && before !== false) {
          wanted.set(up, false);
          if (before) left--;
        }
        if (isWanted) edge.add(up);
      }
    }
    return { commits: commits.toReversed(), edge: [...edge].filter((id) => wanted.get(id) === false) };
  }

  /** 밖에서 올린 커밋을 기록에 잇는다. 지금 글 위에 이은 것만 받아, 웹에서 쓴 글이 사라지지 않는다. */
  #accept(from: string, to: string) {
    const head = this.#head();
    if (from !== head) throw new PushRefused('그사이 새 글이 생겼습니다. git pull을 먼저 해 주세요');
    if (to === head) return;
    const commits = newCommits(this.#objects, to, (id) => this.#seq(id) !== null);
    const { sql } = this.ctx.storage;
    const isNew = sql.exec('SELECT 1 FROM commits LIMIT 2').toArray().length === 1 && !this.#folder(this.#rootOf(head)).length;
    if (!commits.some(({ parents }) => parents.includes(head))) {
      // 아직 아무것도 쓰지 않은 사이트는 다른 곳에서 쓰던 기록을 통째로 받는다.
      if (!isNew) throw new PushRefused('지금 글 위에 이어진 기록이 아닙니다. git pull을 먼저 해 주세요');
    }
    // 지금 글에 있는 것은 이미 확인했다.
    const seen = new Set<string>();
    const mark = (tree: string) => {
      seen.add(tree);
      for (const entry of this.#folder(tree)) if (isFolder(entry)) mark(entry.id);
      else seen.add(entry.id);
    };
    mark(this.#rootOf(head));
    for (const { tree } of commits) checkTree(this.#objects, tree, seen);
    this.ctx.storage.transactionSync(() => {
      if (isNew && !commits.some(({ parents }) => parents.includes(head))) sql.exec('DELETE FROM commits');
      for (const { id, tree, parents, author, at, message } of commits) {
        const [parent = null, ...merged] = parents;
        const { seq } = sql.exec<{ seq: number }>('INSERT INTO commits (id, parent, message, author, at, merged) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq', id, parent, message, author, at, merged.join(' ')).one();
        const diffs = (parents.length ? parents : [null]).map((up) => diffTrees((folder) => this.#folder(folder), up && this.#rootOf(up), tree));
        for (const { path, removed } of changesOf(diffs)) sql.exec('INSERT INTO changes (path, seq, removed) VALUES (?, ?, ?)', path, seq, removed ? 1 : 0);
      }
    });
    this.ctx.waitUntil(this.#backup.changed());
  }

  #head(): string {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM commits ORDER BY seq DESC LIMIT 1').one().id;
  }

  #commit(id: string): CommitRow | null {
    return this.ctx.storage.sql.exec<CommitRow>('SELECT id, parent, message, author, at FROM commits WHERE id = ?', id).toArray()[0] ?? null;
  }

  #seq(id: string): number | null {
    return this.ctx.storage.sql.exec<{ seq: number }>('SELECT seq FROM commits WHERE id = ?', id).toArray()[0]?.seq ?? null;
  }

  #staged(branch: string): string | null {
    return this.ctx.storage.sql.exec<{ id: string }>('SELECT id FROM staged WHERE branch = ?', branch).toArray()[0]?.id ?? null;
  }

  /** 맡긴 목록은 파일 이름 대신 내용의 이름을 쓰므로 진짜 폴더와 겹치지 않는다. 내용은 남겨 둔다. */
  #dropStage(commit: string, keep: string | null) {
    const tree = this.#rootOf(commit);
    if (tree !== keep && tree !== this.#rootOf(this.#head())) this.#objects.drop(tree);
    this.#objects.drop(commit);
  }

  #rootOf(commit: string): string {
    return Buffer.from(this.#objects.read(commit)).toString('latin1', 5, 45);
  }

  #folder(tree: string): TreeEntry[] {
    let entries = this.#folders.get(tree);
    if (entries) return entries;
    entries = this.#objects.entries(tree);
    if (this.#cached > MAX_CACHED) {
      this.#folders.clear();
      this.#cached = 0;
    }
    this.#folders.set(tree, entries);
    this.#cached += entries.length;
    return entries;
  }

  #at(commit: string, path: string): TreeEntry | null {
    let tree = this.#rootOf(commit);
    const parts = path.split('/');
    for (const [n, name] of parts.entries()) {
      const entry = this.#folder(tree).find((e) => e.name === name);
      if (!entry) return null;
      if (n === parts.length - 1) return isFolder(entry) ? null : entry;
      if (!isFolder(entry)) return null;
      tree = entry.id;
    }
    return null;
  }

  #files(commit: string): Entry[] {
    const files: Entry[] = [];
    const walk = (tree: string, prefix: string) => {
      for (const entry of this.#folder(tree)) {
        if (isFolder(entry)) walk(entry.id, `${prefix}${entry.name}/`);
        else files.push({ path: prefix + entry.name, mode: entry.mode, type: 'blob', sha: entry.id });
      }
    };
    walk(this.#rootOf(commit), '');
    return files;
  }

  /** tree에서 changes만 바꾼 폴더를 만든다. 아무것도 남지 않으면 null. */
  #apply(tree: string | null, changes: (Placing & { parts: string[] })[]): string | null {
    const entries = new Map(tree ? this.#folder(tree).map((entry) => [entry.name, entry]) : []);
    const groups = new Map<string, typeof changes>();
    for (const change of changes) {
      const name = change.parts[0]!;
      const group = groups.get(name);
      if (group) group.push(change);
      else groups.set(name, [change]);
    }
    for (const [name, group] of groups) {
      const here = group.filter(({ parts }) => parts.length === 1);
      const inside = group.filter(({ parts }) => parts.length > 1).map((change) => ({ ...change, parts: change.parts.slice(1) }));
      let entry = entries.get(name);
      // 옮기는 파일의 옛 이름 자리에 폴더가 들어올 수 있어 지우기부터 한다.
      if (entry && !isFolder(entry) && here.some(({ sha }) => sha === null)) entry = undefined;
      if (inside.length) {
        if (entry && !isFolder(entry)) {
          if (inside.some(({ sha }) => sha !== null)) throw new Conflict();
        } else {
          const id = this.#apply(entry?.id ?? null, inside);
          entry = id ? { mode: '40000', name, id } : undefined;
        }
      }
      const placed = here.findLast(({ sha }) => sha !== null);
      if (placed) {
        if (entry && isFolder(entry)) throw new Conflict();
        entry = { mode: placed.mode, name, id: placed.sha! };
      }
      if (entry) entries.set(name, entry);
      else entries.delete(name);
    }
    return entries.size ? this.#objects.putTree([...entries.values()]) : null;
  }

  #record(tree: string, parent: string | null, message: string, author: string, changes: Placing[]) {
    const { sql } = this.ctx.storage;
    const at = Math.floor(Date.now() / 1000);
    const name = author.replace(/[<>\n\0]/g, '').trim() || 'Vaultroom';
    const who = `${name} <vaultroom@localhost> ${at} +0000`;
    const id = this.#objects.put(COMMIT, Buffer.from(`tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author ${who}\ncommitter ${who}\n\n${message}\n`));
    const { seq } = sql.exec<{ seq: number }>('INSERT INTO commits (id, parent, message, author, at) VALUES (?, ?, ?, ?, ?) RETURNING seq', id, parent, message, name, at).one();
    const removed = new Map<string, boolean>();
    for (const { path, sha } of changes) removed.set(path, sha === null && removed.get(path) !== false);
    for (const [path, gone] of removed) sql.exec('INSERT INTO changes (path, seq, removed) VALUES (?, ?, ?)', path, seq, gone ? 1 : 0);
  }
}

class Conflict extends Error {}

const toCommit = ({ id, parent, message, author, at }: CommitRow): Commit => ({
  sha: id,
  commit: { message, author: { name: author, date: new Date(at * 1000).toISOString() } },
  parents: parent ? [{ sha: parent }] : [],
});
