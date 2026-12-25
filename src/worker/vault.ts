import { DurableObject } from 'cloudflare:workers';
import { FileIndex } from '../shared/links.ts';
import { isDocPath, isFilePath, isImage, isInside, isNewDocPath, newImagePath, pathKey } from '../shared/path.ts';
import { addFile, configOf, GitHubDoc, RemoteError } from './github.ts';
import type { Env } from './index.ts';
import { GitHubRepo, type Tree } from './repo.ts';
import type { AgentToken, Member } from '../shared/protocol.ts';
import { admins, companyDomain, MemberStore } from './members.ts';
import { TokenStore } from './tokens.ts';
import { SearchIndex } from './search.ts';
import type { SearchResult } from '../shared/search.ts';

export type Result<T> = ({ ok: true } & T) | { ok: false; status: number; message: string };

/** 사용자가 고칠 수 있는 이유로 거절할 때 던진다. */
class Refused extends Error {}

interface Move {
  from: string;
  to: string;
}

/**
 * 볼트 하나의 목록과 이름을 관리한다.
 *
 * 편집 서버(room)는 경로가 아니라 고유한 id로 찾는다. 이름을 바꿔도 같은 편집 서버를 계속 쓰므로
 * 그 순간 입력하던 글이 사라지지 않는다. 옛 경로는 alias로 남겨, 끊겼다 돌아온 사람과 옛 주소도 같은 문서로 보낸다.
 */
export class Vault extends DurableObject<Env> {
  #repo: GitHubRepo;
  #search: SearchIndex;
  #tokens: TokenStore;
  #members: MemberStore;
  #running: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#repo = new GitHubRepo(configOf(env));
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS rooms (path TEXT PRIMARY KEY, room TEXT NOT NULL, alias INTEGER NOT NULL)');
    this.#tokens = new TokenStore(ctx.storage.sql);
    this.#members = new MemberStore(ctx.storage.sql);
    this.#search = new SearchIndex(ctx.storage, env.VAULT_FOLDER, this.#repo, () => this.#repo.tree(), (path) => this.#isShown(path));
  }

  /** 문서뿐 아니라 첨부 파일도 준다. 화면에서 링크와 이미지를 찾는 데 쓴다. */
  list(): Promise<Result<{ files: string[] }>> {
    // 검색하기 전에 미리 읽어 둔다.
    this.#search.refresh();
    return this.#enqueue(async () => {
      const tree = await this.#tree();
      return { files: tree.entries.map((e) => e.path).filter((path) => isFilePath(path) && this.#isShown(path)) };
    });
  }

  search(query: string): SearchResult {
    return this.#search.find(query);
  }

  /** 에이전트 접속 토큰. 토큰 자체는 만들 때 한 번만 준다. */
  tokens(): AgentToken[] {
    return this.#tokens.list();
  }

  addToken(name: string, owner: string, email: string | null): Promise<string> {
    return this.#tokens.add(name, owner, email);
  }

  removeToken(id: string) {
    this.#tokens.remove(id);
  }

  findToken(token: string): Promise<AgentToken | null> {
    return this.#tokens.find(token);
  }

  members(): Member[] {
    return this.#members.list();
  }

  isMember(email: string): boolean {
    return this.#members.has(email);
  }

  addMember(asked: string, addedBy: string): Result<{ email: string }> {
    const email = asked.trim().toLowerCase();
    const refuse = (status: number, message: string) => ({ ok: false as const, status, message });
    if (email.length > 254 || !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) return refuse(400, '이메일 주소를 확인해 주세요');
    if (admins(this.env).includes(email) || this.#members.has(email)) return refuse(409, '이미 추가한 계정입니다');
    if (companyDomain(this.env) && email.endsWith(`@${companyDomain(this.env)}`)) return refuse(409, '회사 계정은 추가하지 않아도 들어올 수 있습니다');
    this.#members.add(email, addedBy);
    return { ok: true, email };
  }

  /** 다시 들어오지 못하게 한 뒤, 열어 둔 화면과 그 사람이 만든 에이전트 토큰도 끊는다. */
  async removeMember(email: string) {
    this.#tokens.removeOf(email);
    const rooms = this.#members.remove(email);
    const results = await Promise.allSettled(rooms.map((room) => this.#stub(room).disconnect(email)));
    for (const result of results) if (result.status === 'rejected') console.error('disconnect failed', result.reason);
  }

  create(path: string, editor: string, text = ''): Promise<Result<{ path: string }>> {
    return this.#enqueue(async () => {
      if (!isNewDocPath(path) || !this.#isShown(path)) throw new Refused('쓸 수 없는 이름입니다');
      checkFree(await this.#tree(), path);
      const doc = new GitHubDoc(configOf(this.env), path);
      const saved = await doc.write({ id: crypto.randomUUID(), text, baseSha: null, editors: [editor] });
      if (saved === 'stale') throw new Refused('같은 이름의 문서가 이미 있습니다');
      this.#dropAlias(path);
      return { path };
    });
  }

  /** 그림을 커밋하고 문서에 쓸 링크를 돌려준다. 똑같은 그림이 이미 있으면 그것을 가리킨다. */
  addImage(doc: string, name: string, bytes: Uint8Array, editor: string): Promise<Result<{ link: string }>> {
    return this.#enqueue(async () => {
      if (!isDocPath(doc) || !this.#isShown(doc)) throw new Refused('이 문서에는 그림을 넣을 수 없습니다');
      const sha = await blobSha(bytes);
      for (let round = 0; round < 3; round++) {
        const { entries } = await this.#tree();
        const same = entries.find((e) => e.sha === sha && isImage(e.path) && isFilePath(e.path) && this.#isShown(e.path))?.path;
        const names = new Set(entries.map((e) => pathKey(e.path.slice(e.path.lastIndexOf('/') + 1))));
        const path = same ?? newImagePath(doc, this.env.ATTACHMENT_FOLDER, name, (file) => names.has(pathKey(file)));
        if (!path) throw new Refused('PNG, JPG, GIF, WebP, AVIF, SVG, BMP 그림만 넣을 수 있습니다');
        if (!isFilePath(path) || !this.#isShown(path)) throw new Refused('그림을 넣을 폴더가 웹에 보여 주는 폴더 밖에 있습니다. ATTACHMENT_FOLDER 설정을 확인하세요');
        if (!same && !(await addFile(configOf(this.env), path, bytes, editor))) continue;
        const file = path.slice(path.lastIndexOf('/') + 1);
        const index = new FileIndex([...entries.map((e) => e.path), path]);
        return { link: `![[${index.find(file, doc) === path ? file : path}]]` };
      }
      throw new RemoteError('저장소가 계속 바뀌어 그림을 올리지 못했습니다. 잠시 뒤 다시 해 주세요');
    });
  }

  rename(from: string, to: string, editor: string): Promise<Result<{ path: string; relinked: number }>> {
    return this.#enqueue(async () => {
      if (!isDocPath(from) || !isNewDocPath(to) || !this.#isShown(from) || !this.#isShown(to)) throw new Refused('쓸 수 없는 이름입니다');
      if (from === to) return { path: to, relinked: 0 };
      await this.#tree(); // 앞서 끝내지 못한 이동이 있으면 여기서 정리된다.
      await this.#flush(from);

      const relinked = await this.#repo.rename(
        from,
        to,
        editor,
        (tree) => {
          if (!tree.entries.some((e) => e.path === from)) throw new Refused('저장소에 이 문서가 없습니다. 먼저 저장해 주세요');
          checkFree(tree, to, from);
        },
        () => this.ctx.storage.kv.put<Move>('move', { from, to }),
      );
      await this.#finishMove({ from, to });
      return { path: to, relinked };
    });
  }

  /** 열어 둔 화면에는 삭제됐다고 알리고, 거기서 다시 만들 수 있게 내용을 남겨 둔다. */
  remove(path: string, editor: string): Promise<Result<{ path: string }>> {
    return this.#enqueue(async () => {
      if (!isDocPath(path) || !this.#isShown(path)) throw new Refused('삭제할 수 없는 문서입니다');
      await this.#tree(); // 앞서 끝내지 못한 이동이 있으면 여기서 정리된다.
      const room = await this.#flush(path);
      await this.#repo.remove(path, editor, (tree) => {
        if (!tree.entries.some((e) => e.path === path)) throw new Refused('저장소에 이 문서가 없습니다. 이미 삭제됐을 수 있습니다');
      });
      if (room) await this.#stub(room).pull();
      return { path };
    });
  }

  /** 옮기거나 지우기 전에, 웹에서 쓰던 글까지 저장소 기록에 남긴다. 문서를 맡은 편집 서버를 돌려준다. */
  async #flush(path: string): Promise<string | undefined> {
    const room = this.#row(path)?.room;
    if (room && !(await this.#stub(room).flush())) throw new Refused('이 문서에 아직 저장하지 못한 내용이 있습니다. 저장된 뒤 다시 해 주세요');
    return room;
  }

  /** 문서를 맡은 편집 서버. room은 이미 열어 둔 화면이 다시 접속할 때, member는 사이트에서 추가한 사람이 열 때 보낸다. */
  async resolve(path: string, room: string | null, member?: string): Promise<{ room: string; path: string }> {
    const target = await this.#resolve(path, room);
    if (member) this.#members.opened(member, target.room);
    return target;
  }

  async #resolve(path: string, room: string | null): Promise<{ room: string; path: string }> {
    if (room) {
      const [known] = this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE room = ? AND alias = 0', room).toArray();
      if (known) return { room, path: known.path };
    }
    // 옛 이름으로 새 문서가 생겼는지는 저장소를 봐야 안다. 볼 수 없으면 옮긴 문서로 보낸다.
    if (this.#row(path)?.alias) await this.list();
    const row = this.#row(path);
    if (!row) {
      this.#setRow(path, path, false);
      return { room: path, path };
    }
    if (!row.alias) return { room: row.room, path };
    const { path: current } = this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE room = ? AND alias = 0', row.room).one();
    return { room: row.room, path: current };
  }

  #isShown(path: string) {
    return isInside(path, this.env.VAULT_FOLDER);
  }

  /** 최신 파일 목록. 읽을 때마다 끝내지 못한 이동과 쓸모없어진 옛 이름을 정리한다. */
  async #tree(): Promise<Tree> {
    const tree = await this.#repo.tree();
    const has = (path: string) => tree.entries.some((e) => e.path === path);
    const move = this.ctx.storage.kv.get<Move>('move');
    if (move) {
      if (has(move.to) && !has(move.from)) await this.#finishMove(move);
      else this.ctx.storage.kv.delete('move');
    }
    for (const { path } of this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE alias = 1').toArray()) {
      if (has(path)) this.#dropAlias(path);
    }
    return tree;
  }

  async #finishMove({ from, to }: Move) {
    const room = this.#row(from)?.room ?? from;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM rooms WHERE path = ? OR (alias = 1 AND room = (SELECT room FROM rooms WHERE path = ? AND alias = 0))', to, to);
      this.#setRow(to, room, false);
      this.#setRow(from, room, true);
    });
    await this.#stub(room).moveTo(to);
    this.ctx.storage.kv.delete('move');
  }

  /** 옛 이름에 새 문서가 생겼다. 옮긴 문서와 섞이지 않게 새 편집 서버를 준다. */
  #dropAlias(path: string) {
    if (this.#row(path)?.alias) this.#setRow(path, `${path}#${crypto.randomUUID()}`, false);
  }

  #row(path: string) {
    const row = this.ctx.storage.sql.exec<{ room: string; alias: number }>('SELECT room, alias FROM rooms WHERE path = ?', path).toArray()[0];
    return row && { room: row.room, alias: row.alias === 1 };
  }

  #setRow(path: string, room: string, alias: boolean) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO rooms (path, room, alias) VALUES (?, ?, ?)', path, room, alias ? 1 : 0);
  }

  #stub(room: string) {
    return this.env.DOC_ROOM.getByName(roomName(this.env, room));
  }

  /** 목록을 바꾸는 작업은 한 번에 하나만 돈다. */
  #enqueue<T extends object>(work: () => Promise<T>): Promise<Result<T>> {
    const run = this.#running.then(async (): Promise<Result<T>> => {
      try {
        return { ok: true, ...(await work()) };
      } catch (error) {
        if (error instanceof Refused) return { ok: false, status: 409, message: error.message };
        if (error instanceof RemoteError) return { ok: false, status: 502, message: error.message };
        console.error('vault failed', error);
        return { ok: false, status: 500, message: '작업을 끝내지 못했습니다. 잠시 뒤 다시 해 주세요' };
      }
    });
    this.#running = run;
    return run;
  }
}

/** Git이 파일 내용에 붙이는 이름. */
async function blobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', all)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function checkFree(tree: Tree, path: string, except?: string) {
  const key = pathKey(path);
  if (tree.entries.some((e) => e.path !== except && pathKey(e.path) === key)) throw new Refused('같은 이름의 문서가 이미 있습니다');
}

export const vaultName = (env: Env) => `${env.GITHUB_REPO}@${env.GITHUB_BRANCH}`;
export const roomName = (env: Env, room: string) => `${vaultName(env)}:${room}`;
