/**
 * 파일을 Git이 받는 묶음(packfile)으로 만든다. 옵시디언 플러그인에서도 돌도록 웹 표준 API만 쓴다.
 * https://git-scm.com/docs/pack-format
 */

const TYPES = { commit: 1, tree: 2, blob: 3 } as const;
type Type = keyof typeof TYPES;
type Bytes = Uint8Array<ArrayBuffer>;

export const NO_COMMIT = '0'.repeat(40);

const encoder = new TextEncoder();
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
const sha1 = async (bytes: Bytes) => new Uint8Array(await crypto.subtle.digest('SHA-1', bytes));

function concat(parts: Uint8Array[]): Bytes {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

const idOf = async (type: Type, body: Uint8Array) => toHex(await sha1(concat([encoder.encode(`${type} ${body.length}\0`), body])));

/** Git이 파일 내용에 붙이는 이름. */
export const blobId = (bytes: Uint8Array) => idOf('blob', bytes);

async function packed(type: Type, body: Bytes): Promise<Bytes> {
  const head: number[] = [];
  let rest = Math.floor(body.length / 16);
  let byte = (TYPES[type] << 4) | (body.length & 15);
  for (; rest; rest = Math.floor(rest / 128)) {
    head.push(byte | 128);
    byte = rest & 127;
  }
  head.push(byte);
  const zipped = new Blob([body]).stream().pipeThrough(new CompressionStream('deflate'));
  return concat([Uint8Array.from(head), new Uint8Array(await new Response(zipped).arrayBuffer())]);
}

/**
 * 새 내용과, 지금까지 올린 내용(ids)을 모두 가리키는 커밋을 묶는다.
 * 임시로 맡기는 것이라 파일 이름 대신 내용의 이름을 쓴다. 진짜 경로는 끝낼 때 서버가 정한다.
 */
export async function buildPack(blobs: Bytes[], ids: Iterable<string>, parent: string | null): Promise<{ commit: string; pack: Bytes }> {
  const tree = concat([...new Set(ids)].sort().flatMap((id) => [encoder.encode(`100644 ${id}\0`), fromHex(id)]));
  const who = `Vaultroom <vaultroom@localhost> ${Math.floor(Date.now() / 1000)} +0000`;
  const commit = encoder.encode(`tree ${await idOf('tree', tree)}\n${parent ? `parent ${parent}\n` : ''}author ${who}\ncommitter ${who}\n\n옵시디언에서 가져오는 중\n`);
  const objects: [Type, Bytes][] = [...blobs.map((blob): [Type, Bytes] => ['blob', blob]), ['tree', tree], ['commit', commit]];
  const head = concat([encoder.encode('PACK'), new Uint8Array(8)]);
  new DataView(head.buffer).setUint32(4, 2);
  new DataView(head.buffer).setUint32(8, objects.length);
  const parts: Bytes[] = [head];
  for (const [type, body] of objects) parts.push(await packed(type, body));
  const body = concat(parts);
  return { commit: await idOf('commit', commit), pack: concat([body, await sha1(body)]) };
}
