import { createHash } from 'node:crypto';
import { crc32, createInflate, deflateSync, inflateSync } from 'node:zlib';

/** Git 묶음에 적는 번호. https://git-scm.com/docs/pack-format */
export const COMMIT = 1;
export const TREE = 2;
export const BLOB = 3;
/** 다른 내용(base)과의 차이로 적은 것. */
const DELTA = 7;
const NAMES = ['', 'commit', 'tree', 'blob'];

/** SQLite 행 하나는 2MB까지다. */
const PART = 1_000_000;
/** 이보다 큰 파일은 메모리에 펼치지 않고 흘려보내며 읽는다. Durable Object의 메모리는 128MB다. */
const IN_MEMORY = 16_000_000;
/** 차이로 적은 파일은 앞뒤 내용을 모두 메모리에 펼쳐야 한다. */
const MAX_DELTA = 20 * 1024 * 1024;
const BIG_DELTA = '20MB가 넘는 파일이 바뀌었습니다. git config core.bigFileThreshold 20m을 한 번 실행하고 다시 올려 주세요';
/** 앞에 붙는 2바이트와 뒤에 붙는 4바이트를 빼면 ZIP에 그대로 넣을 수 있는 deflate 자료다. */
export const ZLIB_HEAD = 2;
export const ZLIB_TAIL = 4;

export interface TreeEntry {
  mode: string;
  name: string;
  id: string;
}

export interface Stored {
  type: number;
  /** 원래 크기. */
  size: number;
  /** 압축한 크기. */
  packed: number;
  crc: number;
}

/** Git 내용물(파일, 폴더, 커밋)을 SQLite에 zlib으로 압축해 둔다. 이름은 Git과 똑같이 내용의 SHA-1이라 같은 내용은 한 번만 들어간다. */
export class Objects {
  constructor(private readonly storage: DurableObjectStorage) {
    const { sql } = storage;
    sql.exec('CREATE TABLE IF NOT EXISTS objects (id TEXT PRIMARY KEY, type INTEGER NOT NULL, size INTEGER NOT NULL, packed INTEGER NOT NULL, crc INTEGER NOT NULL, data BLOB, big INTEGER) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS parts (big INTEGER NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (big, n)) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS loading (big INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL)');
    // 받다가 꺼진 큰 파일의 조각.
    sql.exec('DELETE FROM parts WHERE big IN (SELECT big FROM loading)');
    sql.exec('DELETE FROM loading');
  }

  find(id: string): Stored | null {
    return this.storage.sql.exec<Stored & Record<string, SqlStorageValue>>('SELECT type, size, packed, crc FROM objects WHERE id = ?', id).toArray()[0] ?? null;
  }

  /** zipped는 이미 압축된 것이 있을 때 넘긴다. */
  put(type: number, body: Uint8Array, zipped?: Uint8Array): string {
    const id = createHash('sha1').update(`${NAMES[type]} ${body.length}\0`).update(body).digest('hex');
    if (this.find(id)) return id;
    const data = zipped ?? deflateSync(body);
    const crc = type === BLOB ? crc32(body) : 0;
    this.storage.transactionSync(() => {
      if (data.length <= PART) return this.#insert(id, { type, size: body.length, packed: data.length, crc }, data, null);
      const big = this.#startBig();
      for (let n = 0; n * PART < data.length; n++) this.#part(big, n, data.subarray(n * PART, (n + 1) * PART));
      this.#finishBig(id, { type, size: body.length, packed: data.length, crc }, big);
    });
    return id;
  }

  /** 압축된 그대로, 1MB 안팎의 조각으로 나눠 준다. */
  *zipped(id: string): Generator<Uint8Array> {
    const row = this.storage.sql.exec<{ data: ArrayBuffer | null; big: number | null }>('SELECT data, big FROM objects WHERE id = ?', id).toArray()[0];
    if (!row) throw new Error(`missing object ${id}`);
    if (row.data) return yield new Uint8Array(row.data);
    for (let n = 0; ; n++) {
      const part = this.storage.sql.exec<{ data: ArrayBuffer }>('SELECT data FROM parts WHERE big = ? AND n = ?', row.big, n).toArray()[0];
      if (!part) return;
      yield new Uint8Array(part.data);
    }
  }

  read(id: string): Uint8Array {
    return inflateSync(Buffer.concat([...this.zipped(id)]));
  }

  entries(tree: string): TreeEntry[] {
    const body = Buffer.from(this.read(tree));
    const entries: TreeEntry[] = [];
    for (let at = 0; at < body.length; ) {
      const space = body.indexOf(0x20, at);
      const end = space < 0 ? -1 : body.indexOf(0, space);
      if (end < 0 || end + 21 > body.length) throw new BadPack('broken tree');
      entries.push({ mode: body.toString('latin1', at, space), name: body.toString('utf8', space + 1, end), id: body.toString('hex', end + 1, end + 21) });
      at = end + 21;
    }
    return entries;
  }

  putTree(entries: TreeEntry[]): string {
    // Git은 폴더 이름 뒤에 /가 있는 것처럼 바이트 순서로 늘어놓는다.
    const keyed = entries.map((entry) => ({ entry, key: Buffer.from(isFolder(entry) ? `${entry.name}/` : entry.name) }));
    keyed.sort((a, b) => Buffer.compare(a.key, b.key));
    return this.put(TREE, Buffer.concat(keyed.flatMap(({ entry }) => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.id, 'hex')])));
  }

  drop(id: string) {
    this.storage.sql.exec('DELETE FROM parts WHERE big = (SELECT big FROM objects WHERE id = ?)', id);
    this.storage.sql.exec('DELETE FROM objects WHERE id = ?', id);
  }

  /** Git 묶음을 흘려받아 넣는다. */
  async unpack(pack: ReadableStream | Input): Promise<void> {
    const input = pack instanceof Input ? pack : new Input(pack);
    try {
      await this.#unpackAll(input);
    } catch (error) {
      // 다 받아야 보낸 쪽이 거절한 까닭을 읽는다.
      if (error instanceof BadPack) await input.drain();
      throw error;
    }
  }

  async #unpackAll(input: Input) {
    const head = await input.take(12);
    if (head.toString('latin1', 0, 4) !== 'PACK' || head.readUInt32BE(4) !== 2) throw new BadPack('not a pack');
    for (let left = head.readUInt32BE(8); left > 0; left--) {
      let byte = (await input.take(1))[0]!;
      const type = (byte >> 4) & 7;
      let size = byte & 15;
      for (let unit = 16; byte & 128; unit *= 128) {
        byte = (await input.take(1))[0]!;
        size += (byte & 127) * unit;
      }
      if (type === DELTA) {
        await this.#unpackDelta(input, size);
        continue;
      }
      if (!NAMES[type]) throw new BadPack(`object type ${type}`);
      if (size <= IN_MEMORY) await this.#unpackSmall(input, type, size);
      else if (type === BLOB) await this.#unpackBig(input, size);
      else throw new BadPack('too big');
    }
    const sum = input.sum();
    if (!(await input.take(20)).equals(sum)) throw new BadPack('checksum');
  }

  async #unpackSmall(input: Input, type: number, size: number) {
    const { body, zipped } = await this.#inflate(input, size);
    this.put(type, body, zipped);
  }

  async #inflate(input: Input, size: number): Promise<{ body: Buffer; zipped: Buffer }> {
    // 압축이 안 되는 내용도 이만큼을 넘지 않는다.
    const ahead = await input.peek(size + Math.ceil(size / 1000) + 64);
    let result: { buffer: Buffer; engine: { bytesWritten: number } };
    try {
      result = inflateSync(ahead, { info: true, maxOutputLength: Math.max(size, 1) } as object) as unknown as typeof result;
    } catch {
      throw new BadPack('broken data');
    }
    if (result.buffer.length !== size) throw new BadPack('wrong size');
    return { body: result.buffer, zipped: await input.take(result.engine.bytesWritten) };
  }

  /** git은 차이를 적을 때 바탕이 되는 내용을 먼저 보낸다. */
  async #unpackDelta(input: Input, size: number) {
    const base = (await input.take(20)).toString('hex');
    const found = this.find(base);
    if (!found) throw new BadPack(`missing base ${base}`);
    if (size > MAX_DELTA || found.size > MAX_DELTA) throw new PushRefused(BIG_DELTA);
    const { body } = await this.#inflate(input, size);
    this.put(found.type, applyDelta(this.read(base), body));
  }

  async #unpackBig(input: Input, size: number) {
    const big = this.#startBig();
    try {
      const hash = createHash('sha1').update(`blob ${size}\0`);
      let [crc, seen, packed, n] = [0, 0, 0, 0];
      let waiting: Uint8Array[] = [];
      let waitingSize = 0;
      const store = () => {
        this.#part(big, n++, Buffer.concat(waiting));
        [waiting, waitingSize] = [[], 0];
      };
      const inflate = createInflate();
      inflate.on('data', (chunk: Buffer) => {
        hash.update(chunk);
        crc = crc32(chunk, crc);
        seen += chunk.length;
      });
      const failed = new Promise<never>((_, reject) => inflate.once('error', () => reject(new BadPack('broken data'))));
      for (;;) {
        const chunk = await input.peek(64 * 1024);
        if (!chunk.length) throw new BadPack('cut off');
        const before = inflate.bytesWritten;
        await Promise.race([new Promise<void>((resolve) => inflate.write(chunk, () => resolve())), failed]);
        const used = inflate.bytesWritten - before;
        if (used) {
          waiting.push(await input.take(used));
          waitingSize += used;
          packed += used;
        }
        if (waitingSize + 64 * 1024 > PART) store();
        if (seen > size) throw new BadPack('wrong size');
        // 남긴 것이 있으면 이 파일은 끝났고 나머지는 다음 내용이다.
        if (used < chunk.length) break;
      }
      if (waitingSize) store();
      // 마지막 조각까지 해시에 들어간 뒤에 이름을 짓는다.
      await Promise.race([inflate.readableEnded ? null : new Promise<void>((resolve) => inflate.once('end', () => resolve())), failed]);
      if (seen !== size) throw new BadPack('wrong size');
      const id = hash.digest('hex');
      if (this.find(id)) return this.#abandonBig(big);
      this.storage.transactionSync(() => this.#finishBig(id, { type: BLOB, size, packed, crc }, big));
    } catch (error) {
      this.#abandonBig(big);
      throw error;
    }
  }

  #startBig(): number {
    return this.storage.sql.exec<{ big: number }>('INSERT INTO loading (at) VALUES (?) RETURNING big', Date.now()).one().big;
  }

  #part(big: number, n: number, data: Uint8Array) {
    this.storage.sql.exec('INSERT INTO parts (big, n, data) VALUES (?, ?, ?)', big, n, data);
  }

  #finishBig(id: string, stored: Stored, big: number) {
    this.#insert(id, stored, null, big);
    this.storage.sql.exec('DELETE FROM loading WHERE big = ?', big);
  }

  #abandonBig(big: number) {
    this.storage.sql.exec('DELETE FROM parts WHERE big = ?', big);
    this.storage.sql.exec('DELETE FROM loading WHERE big = ?', big);
  }

  #insert(id: string, { type, size, packed, crc }: Stored, data: Uint8Array | null, big: number | null) {
    this.storage.sql.exec('INSERT INTO objects (id, type, size, packed, crc, data, big) VALUES (?, ?, ?, ?, ?, ?, ?)', id, type, size, packed, crc, data, big);
  }
}

export const isFolder = (entry: TreeEntry) => entry.mode === '40000';

/** https://git-scm.com/docs/pack-format#_deltified_representation */
function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  let at = 0;
  const next = () => {
    if (at >= delta.length) throw new BadPack('broken delta');
    return delta[at++]!;
  };
  const number = () => {
    let value = 0;
    for (let unit = 1, byte = 128; byte & 128; unit *= 128) {
      byte = next();
      value += (byte & 127) * unit;
    }
    return value;
  };
  if (number() !== base.length) throw new BadPack('wrong base');
  const size = number();
  if (size > MAX_DELTA) throw new PushRefused(BIG_DELTA);
  const result = new Uint8Array(size);
  let filled = 0;
  while (at < delta.length) {
    const op = next();
    let piece: Uint8Array;
    if (op & 128) {
      let [from, length] = [0, 0];
      for (let n = 0; n < 4; n++) if (op & (1 << n)) from += next() * 2 ** (8 * n);
      for (let n = 0; n < 3; n++) if (op & (16 << n)) length += next() * 2 ** (8 * n);
      length ||= 0x10000;
      if (from + length > base.length) throw new BadPack('broken delta');
      piece = base.subarray(from, from + length);
    } else {
      if (!op || at + op > delta.length) throw new BadPack('broken delta');
      piece = delta.subarray(at, at + op);
      at += op;
    }
    if (filled + piece.length > size) throw new BadPack('broken delta');
    result.set(piece, filled);
    filled += piece.length;
  }
  if (filled !== size) throw new BadPack('broken delta');
  return result;
}

/** 보낸 묶음이 잘못됐다. */
export class BadPack extends Error {}

/** 올린 사람의 터미널에 그대로 보여 줄 까닭. */
export class PushRefused extends BadPack {}

/** 흘러오는 바이트를 필요한 만큼씩 꺼낸다. 꺼낸 바이트로 묶음 끝의 확인값을 셈한다. */
export class Input {
  #buffer: Buffer = Buffer.alloc(0);
  #done = false;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #hash = createHash('sha1');

  constructor(stream: ReadableStream<Uint8Array>) {
    this.#reader = stream.getReader();
  }

  /** 많아야 size바이트를 꺼내지 않고 본다. 끝에 닿았을 때만 모자랄 수 있다. */
  async peek(size: number): Promise<Buffer> {
    if (this.#buffer.length < size && !this.#done) {
      const chunks = [this.#buffer];
      for (let length = this.#buffer.length; length < size; ) {
        const { value, done } = await this.#reader.read();
        if (done) {
          this.#done = true;
          break;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        length += value.byteLength;
      }
      this.#buffer = Buffer.concat(chunks);
    }
    return this.#buffer.subarray(0, size);
  }

  async take(size: number): Promise<Buffer> {
    const bytes = await this.peek(size);
    if (bytes.length < size) throw new BadPack('cut off');
    this.#buffer = this.#buffer.subarray(size);
    this.#hash.update(bytes);
    return bytes;
  }

  async drain() {
    while (!this.#done) this.#done = (await this.#reader.read()).done;
  }

  /** 여기부터 다시 셈한다. */
  restartSum() {
    this.#hash = createHash('sha1');
  }

  /** 지금까지 꺼낸 바이트의 SHA-1. */
  sum(): Buffer {
    return this.#hash.copy().digest();
  }
}
