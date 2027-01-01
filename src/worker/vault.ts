import { DurableObject } from 'cloudflare:workers';
import { FileIndex, movedPath, type Move } from '../shared/links.ts';
import { blobId } from '../shared/pack.ts';
import { folderPrefix, isDocPath, isFilePath, isImage, isInside, isNewDocPath, newImagePath, pathKey } from '../shared/path.ts';
import type { Env } from './index.ts';
import { openStore, roomName } from './site.ts';
import { RemoteError, UnsupportedError, type Store, type Tree } from './store.ts';
import type { AgentToken, DeletedDocs, Member } from '../shared/protocol.ts';
import { admins, companyDomain, MemberStore } from './members.ts';
import { TokenStore } from './tokens.ts';
import { ImportStore, readManifest, stagingBranch, type Importer } from './import.ts';
import { SearchIndex } from './search.ts';
import { planImport, type ImportPlan, type Manifest, type Step } from '../shared/importing.ts';
import type { SearchResult } from '../shared/search.ts';

/** 폴더를 옮기기 전에 한꺼번에 저장할 문서 수. */
const FLUSH_BATCH = 10;

export type Result<T> = ({ ok: true } & T) | { ok: false; status: number; message: string };

/** 사용자가 고칠 수 있는 이유로 거절할 때 던진다. */
class Refused extends Error {}

/**
 * 볼트 하나의 목록과 이름을 관리한다.
 *
 * 편집 서버(room)는 경로가 아니라 고유한 id로 찾는다. 이름을 바꿔도 같은 편집 서버를 계속 쓰므로
 * 그 순간 입력하던 글이 사라지지 않는다. 옛 경로는 alias로 남겨, 끊겼다 돌아온 사람과 옛 주소도 같은 문서로 보낸다.
 */
export class Vault extends DurableObject<Env> {
  #repo: Store;
  #search: SearchIndex;
  #tokens: TokenStore;
  #devices: TokenStore;
  #members: MemberStore;
  #imports: ImportStore;
  #running: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#repo = openStore(env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS rooms (path TEXT PRIMARY KEY, room TEXT NOT NULL, alias INTEGER NOT NULL)');
    this.#tokens = new TokenStore(ctx.storage.sql, 'tokens');
    this.#devices = new TokenStore(ctx.storage.sql, 'devices');
    this.#members = new MemberStore(ctx.storage.sql);
    this.#imports = new ImportStore(ctx.storage.sql);
    this.#search = new SearchIndex(ctx.storage, env.VAULT_FOLDER, this.#repo, () => this.#repo.tree(), (path) => this.#isShown(path));
  }

  /**
   * 문서뿐 아니라 첨부 파일도 준다. 화면에서 링크와 이미지를 찾는 데 쓴다.
   * 저장소에 연결하지 못하면 마지막으로 읽은 목록을 stale로 표시해 준다.
   */
  list(): Promise<Result<{ files: string[]; stale: boolean }>> {
    // 검색하기 전에 미리 읽어 둔다.
    this.#search.refresh();
    return this.#enqueue(async () => {
      let stale = false;
      const tree = await this.#tree().catch((error: unknown) => {
        const last = this.#repo.lastTree;
        if (!last || !(error instanceof RemoteError) || error instanceof UnsupportedError) throw error;
        stale = true;
        return last;
      });
      return { files: tree.entries.map((e) => e.path).filter((path) => isFilePath(path) && this.#isShown(path)), stale };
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

  /** git으로 올리고 받는 기기. */
  devices(): AgentToken[] {
    return this.#devices.list();
  }

  addDevice(name: string, owner: string, email: string | null): Promise<string> {
    return this.#devices.add(name, owner, email);
  }

  removeDevice(id: string) {
    this.#devices.remove(id);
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
      const saved = await this.#repo.doc(path).write({ id: crypto.randomUUID(), text, baseSha: null, editors: [editor] });
      if (saved === 'stale') throw new Refused('같은 이름의 문서가 이미 있습니다');
      this.#dropAlias(path);
      return { path };
    });
  }

  /** 그림을 커밋하고 문서에 쓸 링크를 돌려준다. 똑같은 그림이 이미 있으면 그것을 가리킨다. */
  addImage(doc: string, name: string, bytes: Uint8Array, editor: string): Promise<Result<{ link: string }>> {
    return this.#enqueue(async () => {
      if (!isDocPath(doc) || !this.#isShown(doc)) throw new Refused('이 문서에는 그림을 넣을 수 없습니다');
      const sha = await blobId(bytes);
      for (let round = 0; round < 3; round++) {
        const { entries } = await this.#tree();
        const same = entries.find((e) => e.sha === sha && isImage(e.path) && isFilePath(e.path) && this.#isShown(e.path))?.path;
        const names = new Set(entries.map((e) => pathKey(e.path.slice(e.path.lastIndexOf('/') + 1))));
        const path = same ?? newImagePath(doc, this.env.ATTACHMENT_FOLDER, name, (file) => names.has(pathKey(file)));
        if (!path) throw new Refused('PNG, JPG, GIF, WebP, AVIF, SVG, BMP 그림만 넣을 수 있습니다');
        if (!isFilePath(path) || !this.#isShown(path)) throw new Refused('그림을 넣을 폴더가 웹에 보여 주는 폴더 밖에 있습니다. ATTACHMENT_FOLDER 설정을 확인하세요');
        if (!same && !(await this.#repo.addFile(path, bytes, editor))) continue;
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

      const move: Move = { from, to };
      const relinked = await this.#repo.rename(
        move,
        editor,
        (tree) => {
          if (!tree.entries.some((e) => e.path === from)) throw new Refused('저장소에 이 문서가 없습니다. 먼저 저장해 주세요');
          checkFree(tree, to, from);
        },
        () => this.ctx.storage.kv.put<Move>('move', move),
      );
      await this.#finishMove(move, [from]);
      return { path: to, relinked };
    });
  }

  /** 폴더와 그 안의 모든 파일을 커밋 하나로 옮긴다. */
  renameFolder(from: string, to: string, editor: string): Promise<Result<{ path: string; moved: number; relinked: number }>> {
    return this.#enqueue(async () => {
      const inside = `${from}/`;
      // 웹에 보여 주는 맨 위 폴더는 설정에 적혀 있어 웹에서 바꿀 수 없다.
      const isOwn = (folder: string) => isFilePath(folder) && this.#isShown(`${folder}/`) && folderPrefix(folder) !== folderPrefix(this.env.VAULT_FOLDER);
      if (!isOwn(from) || !isOwn(to) || !isNewDocPath(`${to}/글.md`)) throw new Refused('쓸 수 없는 이름입니다');
      if (from === to) return { path: to, moved: 0, relinked: 0 };
      if (pathKey(to).startsWith(pathKey(inside))) throw new Refused('폴더를 그 폴더 안으로 옮길 수 없습니다');
      if (pathKey(from).startsWith(`${pathKey(to)}/`)) throw new Refused('같은 이름의 폴더가 이미 있습니다');
      await this.#tree(); // 앞서 끝내지 못한 이동이 있으면 여기서 정리된다.
      const opened = this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE alias = 0').toArray().map(({ path }) => path);
      const rooms = opened.filter((path) => path.startsWith(inside));
      for (let i = 0; i < rooms.length; i += FLUSH_BATCH) await Promise.all(rooms.slice(i, i + FLUSH_BATCH).map((path) => this.#flush(path)));

      const move: Move = { from, to, folder: true };
      let docs: string[] = [];
      const relinked = await this.#repo.rename(
        move,
        editor,
        (tree) => {
          docs = tree.entries.map((e) => e.path).filter((path) => path.startsWith(inside) && isDocPath(path));
          checkFreeFolder(tree, move);
        },
        () => this.ctx.storage.kv.put<Move>('move', move),
      );
      await this.#finishMove(move, docs);
      return { path: to, moved: docs.length, relinked };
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

  /** 되살릴 수 있는 문서. 기록을 읽는 데 몇 초 걸릴 수 있어 다른 작업을 기다리게 하지 않는다. */
  deleted(): Promise<Result<DeletedDocs>> {
    return attempt(async () => {
      const { docs, more } = await this.#repo.deleted(await this.#repo.tree());
      return { docs: docs.filter(({ path }) => this.#isRestorable(path)).map(({ path, names, at }) => ({ path, names, at })), more };
    });
  }

  /** 지운 문서를 같은 자리에 되돌린다. 지운 화면을 아직 열어 둔 사람도 바로 이어서 쓴다. */
  restore(path: string, editor: string): Promise<Result<{ path: string }>> {
    return this.#enqueue(async () => {
      const tree = await this.#tree();
      checkFree(tree, path);
      const found = (await this.#repo.deleted(tree)).docs.find((doc) => doc.path === path);
      if (!found || !this.#isRestorable(path)) throw new Refused('저장소 기록에서 이 문서를 찾지 못했습니다');
      await this.#repo.restore(found, editor, (latest) => checkFree(latest, path));
      this.#dropAlias(path);
      const room = this.#row(path)?.room;
      if (room) await this.#stub(room).pull();
      return { path };
    });
  }

  addImportCode(by: Importer): Promise<string> {
    return this.#imports.addCode(by);
  }

  exchangeImportCode(code: string): Promise<string | null> {
    return this.#imports.exchange(code);
  }

  findImporter(token: string): Promise<Importer | null> {
    return this.#imports.find(token);
  }

  addExportKey(by: Importer): Promise<string> {
    return this.#imports.addExportKey(by);
  }

  /** git 주소에 든 열쇠의 주인. 꺼내기용 열쇠로는 올릴 수 없다. */
  async findGitUser(key: string): Promise<(Importer & { canPush: boolean }) | null> {
    const device = await this.#devices.ownerOf(key);
    const by = device ?? (await this.#imports.findExporter(key));
    return by && { ...by, canPush: device !== null };
  }

  /** 옵시디언의 파일 목록을 받아 무엇을 보내야 하는지 알려 준다. */
  planImport(text: string): Promise<Result<ImportPlan>> {
    return this.#enqueue(async () => {
      const { vault, files } = asked(text);
      const steps = this.#importSteps(await this.#tree(), files, this.#imports.before(vault));
      const staged = await this.#repo.staged(stagingBranch(vault));
      const upload = files.flatMap(([path], n) => (shaOf(steps[n]!) && !staged?.ids.has(shaOf(steps[n]!)!) ? [path] : []));
      return { head: staged?.commit ?? null, staged: [...(staged?.ids ?? [])], upload, steps };
    });
  }

  /** 맡긴 내용을 제자리에 커밋 하나로 넣는다. 응답을 잃어 다시 불러도 같은 결과가 된다. */
  finishImport(text: string, editor: string): Promise<Result<{ steps: Step[] }>> {
    return this.#enqueue(async () => {
      const { vault, files } = asked(text);
      const before = this.#imports.before(vault);
      await this.#tree(); // 앞서 끝내지 못한 이동이 있으면 여기서 정리된다.
      const staged = await this.#repo.staged(stagingBranch(vault));
      let steps: Step[] = [];
      await this.#repo.place(
        (tree) => {
          steps = this.#importSteps(tree, files, before);
          const placed = steps.flatMap((step) => (shaOf(step) ? [{ path: step.path, sha: shaOf(step)! }] : []));
          if (placed.some(({ sha }) => !staged?.ids.has(sha))) throw new Refused('아직 다 보내지 못한 파일이 있습니다. 다시 눌러 이어서 보내 주세요');
          return placed;
        },
        (count) => `옵시디언에서 파일 ${count}개 옮김\n\n편집: ${editor}`,
      );
      this.ctx.storage.transactionSync(() => this.#imports.remember(vault, files));
      await this.#tree(); // 옛 이름으로 들어온 문서에 새 편집 서버를 준다.
      this.#search.refresh();
      // 남아도 해가 없고 다음에 옮길 때 다시 쓴다.
      if (staged) await this.#repo.dropStaged(stagingBranch(vault)).catch((error: unknown) => console.error('staging branch left', error));
      return { steps };
    });
  }

  #importSteps(tree: Tree, files: Manifest, before: Map<string, string>): Step[] {
    return planImport(files, tree.entries.map(({ path, sha }) => [path, sha]), before, folderPrefix(this.env.VAULT_FOLDER));
  }

  #isRestorable(path: string) {
    return isDocPath(path) && this.#isShown(path);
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

  /** 옮긴 문서면 지금 경로. */
  currentPath(path: string): string {
    const row = this.#row(path);
    return row?.alias ? this.#pathOf(row.room) : path;
  }

  #pathOf(room: string): string {
    return this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE room = ? AND alias = 0', room).one().path;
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
    return { room: row.room, path: this.#pathOf(row.room) };
  }

  #isShown(path: string) {
    return isInside(path, this.env.VAULT_FOLDER);
  }

  /** 최신 파일 목록. 읽을 때마다 끝내지 못한 이동과 쓸모없어진 옛 이름을 정리한다. */
  async #tree(): Promise<Tree> {
    const tree = await this.#repo.tree();
    const paths = new Set(tree.entries.map((e) => e.path));
    const move = this.ctx.storage.kv.get<Move>('move');
    if (move) {
      const back: Move = { ...move, from: move.to, to: move.from };
      const landed = [...paths].map((path) => movedPath(path, back)).filter((path) => !paths.has(path));
      const left = [...paths].some((path) => movedPath(path, move) !== path);
      if (landed.length && !left) await this.#finishMove(move, landed.filter(isDocPath));
      else this.ctx.storage.kv.delete('move');
    }
    for (const { path } of this.ctx.storage.sql.exec<{ path: string }>('SELECT path FROM rooms WHERE alias = 1').toArray()) {
      if (paths.has(path)) this.#dropAlias(path);
    }
    return tree;
  }

  /** 저장소에서 옮긴 문서(옛 경로)를 편집 서버에도 반영한다. 아직 저장소에 없는 새 문서도 폴더를 따라간다. */
  async #finishMove(move: Move, docs: string[]) {
    const opened = this.ctx.storage.sql.exec<{ path: string; room: string }>('SELECT path, room FROM rooms WHERE alias = 0').toArray();
    const rooms = new Map(opened.map(({ path, room }) => [path, room]));
    const moving = new Set([...docs, ...[...rooms.keys()].filter((path) => movedPath(path, move) !== path)]);
    this.ctx.storage.transactionSync(() => {
      for (const from of moving) {
        const to = movedPath(from, move);
        // 옛 이름만 남은 자리에 밖에서 만든 문서면, 앞서 옮긴 문서와 섞이지 않게 새 편집 서버를 준다.
        const room = rooms.get(from) ?? (this.#row(from) ? `${from}#${crypto.randomUUID()}` : from);
        this.ctx.storage.sql.exec('DELETE FROM rooms WHERE path = ? OR (alias = 1 AND room = (SELECT room FROM rooms WHERE path = ? AND alias = 0))', to, to);
        this.#setRow(to, room, false);
        this.#setRow(from, room, true);
      }
    });
    this.#search.moved(move, docs);
    await Promise.all([...moving].filter((path) => rooms.has(path)).map((path) => this.#stub(rooms.get(path)!).moveTo(movedPath(path, move))));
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
    const run = this.#running.then(() => attempt(work));
    this.#running = run;
    return run;
  }
}

/** 새로 넣을 내용. 넣을 것이 없는 결과면 undefined. */
const shaOf = (step: Step) => ('sha' in step ? step.sha : undefined);

function asked(text: string) {
  const manifest = readManifest(text);
  if (!manifest) throw new Refused('파일 목록을 읽지 못했습니다. 플러그인을 새 버전으로 바꿔 주세요');
  return manifest;
}

async function attempt<T extends object>(work: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, status: 409, message: error.message };
    if (error instanceof UnsupportedError) return { ok: false, status: 422, message: error.message };
    if (error instanceof RemoteError) return { ok: false, status: 502, message: error.message };
    console.error('vault failed', error);
    return { ok: false, status: 500, message: '작업을 끝내지 못했습니다. 잠시 뒤 다시 해 주세요' };
  }
}

function checkFree(tree: Tree, path: string, except?: string) {
  const key = pathKey(path);
  if (tree.entries.some((e) => e.path !== except && pathKey(e.path) === key)) throw new Refused('같은 이름의 문서가 이미 있습니다');
}

function checkFreeFolder(tree: Tree, move: Move) {
  const isMoving = (path: string) => movedPath(path, move) !== path;
  const files = [...tree.entries, ...tree.hidden].map((e) => e.path);
  if (!files.some(isMoving)) throw new Refused('저장소에 이 폴더가 없습니다. 이미 옮겼을 수 있습니다');
  if (files.some((path) => isMoving(path) && movedPath(path, move).length > 500)) throw new Refused('경로가 너무 길어지는 문서가 있습니다. 더 짧은 이름을 쓰세요');
  const key = pathKey(move.to);
  if (files.some((path) => !isMoving(path) && `${pathKey(path)}/`.startsWith(`${key}/`))) throw new Refused('같은 이름의 폴더가 이미 있습니다');
}
