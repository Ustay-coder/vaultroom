import { DurableObject } from 'cloudflare:workers';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { hunksBetween, type Clash } from '../shared/merge.ts';
import { findRange, rangeAt, type TextRange } from '../shared/range.ts';
import {
  MESSAGE_AWARENESS,
  MESSAGE_COMMAND,
  MESSAGE_ECHO,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_STATUS,
  MESSAGE_SYNC,
  type Command,
  type Overlap,
  type Edit,
  type Keep,
  type RoomStatus,
  type SaveState,
} from '../shared/protocol.ts';
import { openStore } from './site.ts';
import { MAX_BYTES, RemoteError, UnsupportedError, type RemoteDoc } from './store.ts';
import { initialSyncState, restoreRemoved, syncDoc, type SyncState } from './sync.ts';
import type { Env } from './index.ts';

interface Cursor {
  clock: number;
  /** 클라이언트가 보낸 JSON 문자열 그대로. */
  state: string;
}

/** 에이전트의 수정이나 겹친 글 정리처럼 서버가 누구를 대신해 고친 것. 접속한 사람의 입력처럼 편집한 사람을 남기고 저장한다. */
class ServerEdit {
  constructor(readonly name: string) {}
}

export type AgentRead = { ok: true; text: string } | { ok: false; message: string };
export type AgentWrite = { ok: true; saved: boolean; message: string } | { ok: false; message: string };

interface Connection {
  name: string;
  /** 구글로 들어온 사람만 있다. */
  email: string;
  /** 이 연결의 커서와 이름. 새로 들어온 사람에게 바로 보여 주고, 연결이 끊기면 지우는 데 쓴다. */
  cursors: Record<string, Cursor>;
}

/** SQLite 행 하나는 2MB까지다. */
const CHUNK = 1_000_000;
/** 한 글자가 UTF-8로 3바이트, 이스케이프로 6바이트까지 늘어난다. */
const SYNC_CHUNK = 250_000;
const COMPACT_AFTER = 200;
const MAX_RETRY_MS = 600_000;
/** 화면 하나가 한 번에 알릴 수 있는 겹친 곳. */
const MAX_CLASHES = 200;

/** 문서 하나의 편집 서버. 접속자의 입력을 합치고 저장소와 맞춘다. */
export class DocRoom extends DurableObject<Env> {
  #doc = new Y.Doc();
  #sync: SyncState = initialSyncState();
  #path: string | null = null;
  /** 이 편집 서버의 id. 문서 이름이 바뀌어도 그대로다. */
  #room = '';
  #loaded = false;
  #remote: RemoteDoc | null = null;
  #save: SaveState = { kind: 'saved' };
  #running: Promise<void> = Promise.resolve();
  #lastEdit = 0;
  #dirtySince = 0;
  #failures = 0;
  #updates = 0;
  #findingEdit = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS updates (id INTEGER, part INTEGER, data BLOB, PRIMARY KEY (id, part))');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    this.#path = this.#meta<string>('path');
    this.#loaded = this.#path !== null;
    this.#room = this.#meta<string>('room') ?? '';
    // 전에 저장한 상태에 없던 항목은 처음 값으로 둔다.
    this.#sync = { ...initialSyncState(), ...this.#loadSync() };
    this.#loadDoc();
    if (this.#dirty) this.#save = { kind: 'dirty' };
    if (this.#sync.removed) this.#save = { kind: 'removed' };
    this.#doc.on('update', (update: Uint8Array, origin: unknown) => this.#onUpdate(update, origin));
  }

  get #text() {
    return this.#doc.getText('md');
  }

  get #dirty() {
    return this.#text.toString() !== (this.#sync.base?.text ?? '');
  }

  override async fetch(request: Request): Promise<Response> {
    const path = decodeURIComponent(request.headers.get('x-vaultroom-path') ?? '');
    try {
      const pulled = await this.#open(decodeURIComponent(request.headers.get('x-vaultroom-room') ?? ''), path);
      this.ctx.waitUntil(pulled.done.catch(() => {}));
    } catch {
      return this.#refuse();
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const name = decodeURIComponent(request.headers.get('x-vaultroom-user') ?? '');
    const email = decodeURIComponent(request.headers.get('x-vaultroom-email') ?? '');
    server.serializeAttachment({ name, email, cursors: {} } satisfies Connection);
    server.send(message(MESSAGE_SYNC, (e) => syncProtocol.writeSyncStep1(e, this.#doc)));
    server.send(this.#statusMessage());
    const present = this.ctx.getWebSockets().flatMap((ws) => Object.entries(cursorsOf(ws)));
    if (present.length) server.send(awarenessMessage(present));
    await this.#schedule(Number(this.env.POLL_MS));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** 처음 여는 문서는 원본을 다 읽은 뒤에 연다. 빈 문서가 잠깐이라도 보이면 안 된다. 이미 연 문서를 새로 읽는 일은 done으로 기다린다. */
  async #open(room: string, path: string): Promise<{ done: Promise<void> }> {
    this.#room = room;
    this.#setMeta('room', room);
    if (this.#loaded && path !== this.#path) await this.moveTo(path);
    if (this.#loaded) return { done: this.#enqueue(false) };
    this.#path = path;
    await this.#enqueue(false);
    this.#setMeta('path', this.#path);
    this.#loaded = true;
    return { done: Promise.resolve() };
  }

  /** 웹에서 쓰고 있어 아직 커밋하지 않은 글까지 준다. */
  async readForAgent(room: string, path: string): Promise<AgentRead> {
    try {
      await (await this.#open(room, path)).done;
    } catch (error) {
      if (!this.#loaded) return { ok: false, message: describe(error) };
    }
    if (this.#sync.removed) return { ok: false, message: '저장소에서 삭제된 문서입니다' };
    return { ok: true, text: this.#text.toString() };
  }

  /** before를 after로 바꾸고 바로 커밋한다. before가 비어 있으면 문서 끝에 붙인다. */
  async editForAgent(room: string, path: string, before: string, after: string, all: boolean, name: string): Promise<AgentWrite> {
    const read = await this.readForAgent(room, path);
    if (!read.ok) return read;
    const { text } = read;
    const count = before ? text.split(before).length - 1 : 1;
    if (count === 0) return { ok: false, message: 'old_text가 문서에 없습니다. 문서를 다시 읽고 띄어쓰기와 줄바꿈까지 똑같이 적어 주세요' };
    if (count > 1 && !all) return { ok: false, message: `old_text가 ${count}곳에 있습니다. 앞뒤 글을 더 넣어 한 곳만 가리키거나 replace_all을 쓰세요` };
    const next = before ? text.split(before).join(after) : text + after;
    if (new TextEncoder().encode(next).length > MAX_BYTES) return { ok: false, message: '문서가 1MB를 넘게 되어 고칠 수 없습니다' };

    // 바뀐 자리만 고쳐 같은 문서를 열어 둔 사람의 커서와 입력을 지킨다.
    this.#doc.transact(() => {
      for (const hunk of hunksBetween(text, next).toReversed()) {
        this.#text.delete(hunk.start, hunk.end - hunk.start);
        this.#text.insert(hunk.start, hunk.insert);
      }
    }, new ServerEdit(name));
    await this.#enqueue(true).catch(() => {});
    if (this.#save.kind === 'error') return { ok: true, saved: false, message: `문서는 고쳤지만 저장소에 아직 저장하지 못했습니다. 자동으로 다시 저장합니다 (${this.#save.message})` };
    return { ok: true, saved: true, message: '고치고 저장소에 커밋했습니다' };
  }

  /** 이름을 바꾸거나 지우기 전에 남은 수정을 저장한다. 다 저장됐으면 true. */
  async flush(): Promise<boolean> {
    if (!this.#loaded) return true;
    await this.#running;
    // 남은 글이 없거나 이미 지워진 문서면 저장소에 물어볼 것도 없다.
    if (!this.#dirty || this.#sync.removed) return true;
    await this.#enqueue(true).catch(() => {});
    return this.#save.kind !== 'error';
  }

  /** 저장소가 바뀐 것을 기다리지 않고 바로 확인한다. 실패하면 열린 화면이 있는 동안 알람이 다시 확인한다. */
  async pull() {
    if (this.#loaded) await this.#enqueue(false).catch(() => {});
  }

  /** 이제 들어올 수 없는 사람의 화면을 끊는다. 그때까지 쓴 글은 남는다. */
  disconnect(email: string) {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Connection).email !== email) continue;
      this.#dropAwareness(ws);
      ws.close(4403, 'removed');
    }
  }

  /** 저장소에서 파일이 옮겨졌다. 접속과 입력 중인 내용은 그대로 두고 저장할 곳만 바꾼다. */
  async moveTo(path: string) {
    if (!this.#loaded) return;
    // 옛 경로로 저장하던 작업이 끝난 뒤에 바꾼다.
    this.#running = this.#running.then(() => {
      this.#path = path;
      this.#remote = null;
      this.#setMeta('path', path);
      this.#announce();
    });
    await this.#running;
    // 아무도 보고 있지 않으면 다음에 열 때 맞춘다. 큰 폴더를 옮길 때 GitHub에 요청이 몰리지 않는다.
    if (!this.#dirty && !this.ctx.getWebSockets().length) return;
    await this.#enqueue(false).catch(() => {});
    if (this.#dirty) await this.#schedule(Number(this.env.SAVE_IDLE_MS));
  }

  /** 브라우저는 WebSocket 연결이 거절된 이유를 볼 수 없어서, 연결한 뒤 이유를 보내고 끊는다. */
  #refuse() {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.send(this.#statusMessage());
    server.close(1011, 'load failed');
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    // 끊기로 한 연결에 이미 와 있던 입력은 받지 않는다.
    if (ws.readyState !== WebSocket.OPEN) return;
    if (typeof data === 'string') return ws.close(1003, 'binary only');
    try {
      const decoder = decoding.createDecoder(new Uint8Array(data));
      const type = decoding.readVarUint(decoder);
      if (type === MESSAGE_SYNC) {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MESSAGE_SYNC);
        syncProtocol.readSyncMessage(decoder, reply, this.#doc, ws, (error) => {
          throw error;
        });
        if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
      } else if (type === MESSAGE_AWARENESS) {
        this.#onAwareness(ws, decoding.readVarUint8Array(decoder));
      } else if (type === MESSAGE_COMMAND) {
        await this.#command(decoding.readVarString(decoder) as Command, (ws.deserializeAttachment() as Connection).name);
      } else if (type === MESSAGE_ECHO) {
        ws.send(data);
      } else if (type !== MESSAGE_QUERY_AWARENESS) {
        ws.close(1003, 'unknown message');
      }
    } catch (error) {
      console.error('bad message', error);
      ws.close(1007, 'bad message');
    }
  }

  override webSocketClose(ws: WebSocket) {
    this.#dropAwareness(ws);
  }

  override webSocketError(ws: WebSocket) {
    this.#dropAwareness(ws);
  }

  override async alarm() {
    const now = Date.now();
    const saveAt = Math.min(this.#lastEdit + Number(this.env.SAVE_IDLE_MS), this.#dirtySince + Number(this.env.SAVE_MAX_WAIT_MS));
    const push = this.#dirty && now >= saveAt;
    await this.#enqueue(push).catch(() => {});

    if (this.#save.kind === 'error') {
      await this.#schedule(Math.min(Number(this.env.POLL_MS) * 2 ** this.#failures, MAX_RETRY_MS));
    } else if (this.#dirty && !this.#sync.removed) {
      await this.#schedule(Math.max(saveAt - Date.now(), 100));
    }
    if (this.ctx.getWebSockets().length) await this.#schedule(Number(this.env.POLL_MS));
  }

  async #command(command: Command, name: string) {
    const [kind, keep, id] = command.split(':');
    if (kind === 'clash') return this.#addClashes(JSON.parse(command.slice(kind.length + 1)) as Clash[], name);
    if (kind === 'settle') return this.#settle(id!, keep as Keep, name);
    if (command === 'restore') restoreRemoved(this.#sync);
    await this.#enqueue(true).catch(() => {});
  }

  /** 겹친 두 글에서 고르지 않은 쪽을 지운다. 두 사람이 함께 눌러도 먼저 누른 것만 따라서 두 글이 다 지워지는 일이 없다. */
  #settle(id: string, keep: Keep, name: string) {
    const overlap = this.#sync.overlaps.find((each) => each.id === id);
    if (!overlap) return;
    this.#dropOverlaps([overlap]);
    const drop = keep === 'web' ? overlap.outside.range : keep === 'outside' ? overlap.web.range : null;
    const found = drop && findRange(this.#doc, drop);
    if (!found) return;
    // 빈 줄이 남지 않게 줄바꿈 하나를 함께 지운다.
    const text = this.#text.toString();
    let { from, to } = found;
    if ((from === 0 || text[from - 1] === '\n') && text[to] === '\n') to++;
    else if (to === text.length && text[from - 1] === '\n') from--;
    this.#doc.transact(() => this.#text.delete(from, to - from), new ServerEdit(name));
  }

  /** 끊긴 화면이 다시 들어오며 알려 준 겹친 곳. 글은 이미 두 줄로 나뉘어 들어왔다. */
  #addClashes(clashes: Clash[], name: string) {
    const others = (names: string[]) => names.filter((each) => each !== name);
    const unsaved = others(this.#sync.editors);
    const { edit, base } = this.#sync;
    const saved = edit && edit.sha === base?.sha ? others(edit.names) : [];
    const names = unsaved.length ? unsaved : saved;
    // 화면이 보낸 값을 그대로 저장하지 않고, 문서에서 찾은 자리로 다시 만든다.
    const check = (range: TextRange | null) => {
      const at = range && findRange(this.#doc, range);
      return at && rangeAt(this.#text, at.from, at.to);
    };
    for (const clash of clashes.slice(0, MAX_CLASHES)) {
      const [web, outside] = [check(clash.web), check(clash.outside)];
      if (!!web !== !!clash.web || !!outside !== !!clash.outside || !(web || outside)) continue;
      this.#sync.overlaps.push({ id: crypto.randomUUID(), web: { names, range: web }, outside: { names: name ? [name] : [], range: outside }, offline: true });
    }
    this.#persistSync();
    this.#announce();
  }

  #dropOverlaps(gone: Overlap[]) {
    if (!gone.length) return;
    this.#sync.overlaps = this.#sync.overlaps.filter((each) => !gone.includes(each));
    this.#persistSync();
    this.#announce();
  }

  /** 저장소와 맞추는 작업은 한 번에 하나만 돈다. */
  #enqueue(push: boolean): Promise<void> {
    const run = this.#running.then(() => this.#run(push));
    this.#running = run.catch(() => {});
    return run;
  }

  async #run(push: boolean) {
    this.#remote ??= openStore(this.env).doc(this.#path!);
    if (push) this.#setSave({ kind: 'saving' });
    try {
      await syncDoc(this.#text, this.#sync, this.#remote, () => this.#persistSync(), { push });
      this.#failures = 0;
      if (!this.#dirty) this.#dirtySince = 0;
      this.#setSave({ kind: this.#sync.removed ? 'removed' : this.#dirty ? 'dirty' : 'saved' });
      this.#compact();
      this.ctx.waitUntil(this.#findEdit());
    } catch (error) {
      this.#failures++;
      if (!(error instanceof RemoteError)) console.error('sync failed', error);
      this.#setSave({ kind: 'error', message: describe(error), retry: !(error instanceof UnsupportedError) });
      throw error;
    }
  }

  /** 밖에서 고친 내용이면 누가 언제 고쳤는지 저장소 기록에서 찾는다. 문서를 여는 일을 늦추지 않게 따로 돌고, 실패하면 다음에 맞출 때 다시 찾는다. */
  async #findEdit() {
    const sha = this.#sync.base?.sha;
    if (!sha || sha === this.#sync.edit?.sha || this.#findingEdit) return;
    this.#findingEdit = true;
    try {
      const edit = await this.#remote!.lastEdit();
      if (!edit || sha !== this.#sync.base?.sha) return;
      this.#sync.edit = { ...edit, sha };
      this.#persistSync();
      this.#announce();
    } catch (error) {
      if (!(error instanceof RemoteError)) console.error('finding the last edit failed', error);
    } finally {
      this.#findingEdit = false;
    }
  }

  get #edit(): Edit | null {
    if (this.#sync.removed) return null;
    if (this.#dirty && this.#sync.editors.length) return { names: this.#sync.editors, at: null };
    const { edit, base } = this.#sync;
    return edit && edit.sha === base?.sha ? { names: edit.names, at: edit.at } : null;
  }

  #onUpdate(update: Uint8Array, origin: unknown) {
    this.#storeUpdate(update);
    this.#broadcast(
      message(MESSAGE_SYNC, (e) => syncProtocol.writeUpdate(e, update)),
      origin instanceof WebSocket ? origin : null,
    );
    // 본문에서 한쪽 글을 손으로 지웠으면 이미 정리한 것이다.
    this.#dropOverlaps(this.#sync.overlaps.filter(({ web, outside }) => [web, outside].some(({ range }) => range && !findRange(this.#doc, range))));
    if (!(origin instanceof WebSocket || origin instanceof ServerEdit)) return;

    const { name } = origin instanceof ServerEdit ? origin : (origin.deserializeAttachment() as Connection);
    const joined = !!name && !this.#sync.editors.includes(name);
    if (joined) {
      this.#sync.editors.push(name);
      this.#persistSync();
    }
    this.#lastEdit = Date.now();
    this.#dirtySince ||= this.#lastEdit;
    if (this.#save.kind === 'saved') this.#setSave({ kind: 'dirty' });
    else if (joined) this.#announce();
    this.ctx.waitUntil(this.#schedule(Number(this.env.SAVE_IDLE_MS)));
  }

  /** 알람은 객체마다 하나뿐이라 더 이른 시각일 때만 바꾼다. */
  async #schedule(delay: number) {
    const at = Date.now() + delay;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  #setSave(save: SaveState) {
    if (JSON.stringify(save) === JSON.stringify(this.#save) && !this.#sync.overlaps.length) return;
    this.#save = save;
    this.#announce();
  }

  #announce() {
    this.#broadcast(this.#statusMessage(), null);
  }

  #statusMessage() {
    const isNew = this.#loaded && !this.#sync.base && !this.#sync.removed;
    const status: RoomStatus = { room: this.#room, path: this.#path ?? '', isNew, save: this.#save, overlaps: this.#sync.overlaps, edit: this.#edit };
    return message(MESSAGE_STATUS, (e) => encoding.writeVarString(e, JSON.stringify(status)));
  }

  #broadcast(data: Uint8Array, except: WebSocket | null) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
      ws.send(data);
    }
  }

  /**
   * y-websocket은 받은 다른 사람의 커서도 되돌려 보낸다.
   * 그대로 믿으면 한 사람이 나갈 때 남의 커서까지 지우므로, 이 연결의 것만 골라 기록하고 전달한다.
   */
  #onAwareness(ws: WebSocket, update: Uint8Array) {
    const others = new Set(this.ctx.getWebSockets().filter((o) => o !== ws).flatMap((o) => Object.keys(cursorsOf(o))));
    const connection = ws.deserializeAttachment() as Connection;
    const own: [string, Cursor][] = [];
    const decoder = decoding.createDecoder(update);
    for (let n = decoding.readVarUint(decoder); n > 0; n--) {
      const id = String(decoding.readVarUint(decoder));
      const cursor = { clock: decoding.readVarUint(decoder), state: decoding.readVarString(decoder) };
      if (others.has(id) || (cursor.state === 'null' && !(id in connection.cursors))) continue;
      own.push([id, cursor]);
      if (cursor.state === 'null') delete connection.cursors[id];
      else connection.cursors[id] = cursor;
    }
    if (!own.length) return;
    ws.serializeAttachment(connection);
    this.#broadcast(awarenessMessage(own), ws);
  }

  #dropAwareness(ws: WebSocket) {
    const gone = Object.entries(cursorsOf(ws)).map(([id, { clock }]): [string, Cursor] => [id, { clock: clock + 1, state: 'null' }]);
    if (gone.length) this.#broadcast(awarenessMessage(gone), ws);
  }

  #loadDoc() {
    const rows = this.ctx.storage.sql.exec<{ id: number; data: ArrayBuffer }>('SELECT id, data FROM updates ORDER BY id, part').toArray();
    const parts = Map.groupBy(rows, (row) => row.id);
    this.#doc.transact(() => {
      for (const chunks of parts.values()) Y.applyUpdate(this.#doc, join(chunks.map((c) => new Uint8Array(c.data))));
    });
    this.#updates = parts.size;
  }

  #storeUpdate(update: Uint8Array) {
    const { id } = this.ctx.storage.sql.exec<{ id: number }>('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM updates').one();
    for (let part = 0; part * CHUNK < update.length; part++) {
      const data = update.slice(part * CHUNK, (part + 1) * CHUNK);
      this.ctx.storage.sql.exec('INSERT INTO updates (id, part, data) VALUES (?, ?, ?)', id, part, data);
    }
    this.#updates++;
  }

  #compact() {
    if (this.#updates < COMPACT_AFTER) return;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM updates');
      this.#updates = 0;
      this.#storeUpdate(Y.encodeStateAsUpdate(this.#doc));
    });
  }

  /** 기준 내용과 확인하지 못한 저장이 각각 1MB까지라 한 행에 담기지 않을 수 있다. */
  #persistSync() {
    const json = JSON.stringify(this.#sync);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM meta WHERE key LIKE 'sync:%'");
      for (let part = 0; part * SYNC_CHUNK < json.length; part++) {
        this.#setMeta(`sync:${String(part).padStart(4, '0')}`, json.slice(part * SYNC_CHUNK, (part + 1) * SYNC_CHUNK));
      }
    });
  }

  #loadSync(): SyncState | null {
    const rows = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key LIKE 'sync:%' ORDER BY key").toArray();
    if (!rows.length) return null;
    // 전에는 합치기 전 두 글을 conflict에 통째로 두었다. 이제 쓰지 않으니 버린다.
    const { conflict: _, ...state } = JSON.parse(rows.map((r) => JSON.parse(r.value) as string).join('')) as SyncState & { conflict?: unknown };
    return state;
  }

  #meta<T>(key: string): T | null {
    const row = this.ctx.storage.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key).toArray()[0];
    return row ? (JSON.parse(row.value) as T) : null;
  }

  #setMeta(key: string, value: unknown) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }
}

function message(type: number, write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

const cursorsOf = (ws: WebSocket) => (ws.deserializeAttachment() as Connection).cursors;

function awarenessMessage(cursors: [string, Cursor][]): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, cursors.length);
  for (const [id, { clock, state }] of cursors) {
    encoding.writeVarUint(update, Number(id));
    encoding.writeVarUint(update, clock);
    encoding.writeVarString(update, state);
  }
  return message(MESSAGE_AWARENESS, (e) => encoding.writeVarUint8Array(e, encoding.toUint8Array(update)));
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : '알 수 없는 오류');
