import { createHash } from 'node:crypto';
import { BLOB, COMMIT, isFolder, TREE, ZLIB_HEAD, ZLIB_TAIL, type Objects } from './objects.ts';
import type { Entry } from './store.ts';

/** clone이 물어볼 수 있는 기록. */
export interface History {
  head: string;
  has(commit: string): boolean;
  /** after 다음부터 to까지의 커밋. after가 null이면 처음부터. */
  between(after: string | null, to: string): string[];
  rootOf(commit: string): string;
  latest(commits: string[]): string | null;
}

const SERVICE = 'git-upload-pack';
/** 받는 쪽이 가진 커밋을 적어 보내는 요청의 크기. */
const MAX_REQUEST = 1_000_000;
const FLUSH = '0000';
const line = (text: string) => `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, '0')}${text}`;

/**
 * git clone과 git fetch에 답한다. 올리는 것(push)은 받지 않는다.
 * https://git-scm.com/docs/http-protocol
 */
export async function serveClone(request: Request, objects: Objects, history: History): Promise<Response> {
  const url = new URL(request.url);
  const headers = { 'Cache-Control': 'no-store' };
  if (url.pathname.endsWith('/info/refs') && request.method === 'GET') {
    if (url.searchParams.get('service') !== SERVICE) return new Response('읽기만 할 수 있습니다\n', { status: 403 });
    const { head } = history;
    const body = [line(`# service=${SERVICE}\n`), FLUSH, line(`${head} HEAD\0symref=HEAD:refs/heads/main multi_ack_detailed agent=vaultroom\n`), line(`${head} refs/heads/main\n`), FLUSH].join('');
    return new Response(body, { headers: { ...headers, 'Content-Type': `application/x-${SERVICE}-advertisement` } });
  }
  if (!url.pathname.endsWith(`/${SERVICE}`) || request.method !== 'POST' || !request.body) return new Response('not found\n', { status: 404 });

  const asked = await readLines(request);
  if (!asked) return new Response('bad request\n', { status: 400 });
  const answer = (body: BodyInit) => new Response(body, { headers: { ...headers, 'Content-Type': `application/x-${SERVICE}-result` } });
  const ids = (word: string) => asked.flatMap((text) => (text.startsWith(`${word} `) ? [text.slice(word.length + 1, word.length + 41)] : []));
  const wants = ids('want');
  if (!wants.length || wants.some((id) => !history.has(id))) return answer(line('ERR 없는 커밋입니다\n'));
  const common = history.latest(ids('have').filter((id) => history.has(id)));
  const reply = line(common ? `ACK ${common}\n` : 'NAK\n');
  if (!asked.includes('done')) {
    // 기록이 한 줄이라 겹치는 커밋을 하나만 찾으면 더 물어볼 것이 없다.
    const detailed = common && asked.some((text) => text.startsWith('want ') && text.includes('multi_ack_detailed'));
    return answer(detailed ? [line(`ACK ${common} common\n`), line(`ACK ${common} ready\n`), line('NAK\n')].join('') : reply);
  }
  return answer(streamOf(packOf(objects, missing(objects, history, common, history.latest(wants)!), reply)));
}

async function readLines(request: Request): Promise<string[] | null> {
  const zipped = request.headers.get('content-encoding') === 'gzip';
  const body = zipped ? request.body!.pipeThrough(new DecompressionStream('gzip')) : request.body!;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body as ReadableStream<Uint8Array>) {
    chunks.push(chunk);
    if ((size += chunk.length) > MAX_REQUEST) return null;
  }
  return readPackets(Buffer.concat(chunks));
}

/** Git이 주고받는 줄. 형식이 틀리면 null. */
export function readPackets(all: Buffer): string[] | null {
  const lines: string[] = [];
  for (let at = 0; at < all.length; ) {
    const length = parseInt(all.toString('latin1', at, at + 4), 16);
    if (Number.isNaN(length) || (length && length < 4)) return null;
    if (length) lines.push(all.toString('utf8', at + 4, at + length).trimEnd());
    at += length || 4;
  }
  return lines;
}

/** 받는 쪽에 없는 것. have까지의 커밋이 가리키는 것은 이미 있다. */
export function missing(objects: Objects, history: History, have: string | null, want: string): [id: string, type: number][] {
  const seen = new Set<string>();
  const found: [string, number][] = [];
  const walk = (tree: string, add: boolean) => {
    if (seen.has(tree)) return;
    seen.add(tree);
    if (add) found.push([tree, TREE]);
    for (const entry of objects.entries(tree)) {
      if (isFolder(entry)) walk(entry.id, add);
      else if (!seen.has(entry.id)) {
        seen.add(entry.id);
        if (add) found.push([entry.id, BLOB]);
      }
    }
  };
  if (have) walk(history.rootOf(have), false);
  for (const commit of history.between(have, want)) {
    found.push([commit, COMMIT]);
    walk(history.rootOf(commit), true);
  }
  return found;
}

const headOf = (type: number, size: number): Uint8Array => {
  const bytes: number[] = [];
  let byte = (type << 4) | (size & 15);
  for (let rest = Math.floor(size / 16); rest; rest = Math.floor(rest / 128)) {
    bytes.push(byte | 128);
    byte = rest & 127;
  }
  return Uint8Array.from([...bytes, byte]);
};

/** packOf가 만들 묶음의 크기. 앞에 붙이는 reply는 뺀다. */
export const packSize = (objects: Objects, ids: [id: string, type: number][]) =>
  ids.reduce((sum, [id, type]) => {
    const { size, packed } = objects.find(id)!;
    return sum + headOf(type, size).length + packed;
  }, 12 + 20);

export function* packOf(objects: Objects, ids: [id: string, type: number][], reply: string): Generator<Uint8Array> {
  const hash = createHash('sha1');
  const head = Buffer.alloc(12);
  head.write('PACK');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(ids.length, 8);
  hash.update(head);
  yield Buffer.concat([Buffer.from(reply), head]);
  function* bodies() {
    for (const [id, type] of ids) {
      yield headOf(type, objects.find(id)!.size);
      yield* objects.zipped(id);
    }
  }
  for (const chunk of gathered(bodies())) {
    hash.update(chunk);
    yield chunk;
  }
  yield hash.digest();
}

/** 작은 조각을 모아 보낸다. */
function* gathered(chunks: Iterable<Uint8Array>): Generator<Uint8Array> {
  let waiting: Uint8Array[] = [];
  let size = 0;
  for (const chunk of chunks) {
    waiting.push(chunk);
    size += chunk.length;
    if (size < 256 * 1024) continue;
    yield Buffer.concat(waiting);
    [waiting, size] = [[], 0];
  }
  if (size) yield Buffer.concat(waiting);
}

/** 기본 ZIP 형식에 적을 수 있는 한도. */
const MAX_FILES = 65_535;
const MAX_ZIP = 0xffffffff;

/** 지금 파일을 ZIP 하나로 묶는다. 이미 압축해 둔 것을 그대로 쓰므로 다시 압축하지 않는다. */
export function zipFiles(objects: Objects, files: Entry[], at: number): Response {
  const listed = files.map((file) => ({ name: Buffer.from(file.path), ...objects.find(file.sha)!, sha: file.sha }));
  const total = listed.reduce((sum, { name, packed }) => sum + packed + 2 * name.length + 76, 22);
  if (files.length > MAX_FILES || total > MAX_ZIP || listed.some(({ size }) => size > MAX_ZIP)) {
    return new Response('ZIP 하나에 담기에는 너무 많습니다. git clone으로 꺼내 주세요', { status: 413 });
  }
  const when = new Date(at * 1000);
  const time = (when.getUTCHours() << 11) | (when.getUTCMinutes() << 5) | (when.getUTCSeconds() >> 1);
  const date = ((when.getUTCFullYear() - 1980) << 9) | ((when.getUTCMonth() + 1) << 5) | when.getUTCDate();

  function* parts(): Generator<Uint8Array> {
    const central: Buffer[] = [];
    let offset = 0;
    for (const { name, size, packed, crc, sha } of listed) {
      const deflated = packed - ZLIB_HEAD - ZLIB_TAIL;
      // 두 머리말에 똑같이 들어가는 부분. 0x0800은 이름이 UTF-8이라는 표시, 8은 deflate다.
      const common = Buffer.alloc(26);
      common.writeUInt16LE(20, 0);
      common.writeUInt16LE(0x0800, 2);
      common.writeUInt16LE(8, 4);
      common.writeUInt16LE(time, 6);
      common.writeUInt16LE(date, 8);
      common.writeUInt32LE(crc, 10);
      common.writeUInt32LE(deflated, 14);
      common.writeUInt32LE(size, 18);
      common.writeUInt16LE(name.length, 22);
      yield Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, name]);

      let seen = 0;
      for (const chunk of objects.zipped(sha)) {
        yield chunk.subarray(Math.max(0, ZLIB_HEAD - seen), Math.max(0, packed - ZLIB_TAIL - seen));
        seen += chunk.length;
      }

      const rest = Buffer.alloc(14);
      rest.writeUInt32LE((0o100644 << 16) >>> 0, 6);
      rest.writeUInt32LE(offset, 10);
      central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x03', 'latin1'), common, rest, name]));
      offset += 30 + name.length + deflated;
    }
    const list = Buffer.concat(central);
    yield list;
    const end = Buffer.alloc(22);
    end.write('PK\x05\x06', 'latin1');
    end.writeUInt16LE(listed.length, 8);
    end.writeUInt16LE(listed.length, 10);
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(offset, 16);
    yield end;
  }
  return new Response(streamOf(gathered(parts())), {
    headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="vaultroom.zip"', 'Cache-Control': 'no-store' },
  });
}

/** 받는 쪽이 읽는 만큼만 꺼낸다. */
export function streamOf(chunks: Iterator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    type: 'bytes',
    pull(controller) {
      const { value, done } = chunks.next();
      if (done) {
        controller.close();
        controller.byobRequest?.respond(0);
      } else controller.enqueue(value);
    },
  });
}
