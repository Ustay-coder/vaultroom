import diff from 'fast-diff';
import type * as Y from 'yjs';

/** base의 [start, end) 구간을 insert로 바꾼다. */
export interface Hunk {
  start: number;
  end: number;
  insert: string;
}

/** 낱말, 공백, 줄바꿈, 문장 부호 하나씩으로 나눈다. u 플래그라서 이모지 하나가 둘로 쪼개지지 않는다. */
const TOKENS = /[\p{L}\p{N}\p{M}_]+|\n|[^\S\n]+|[^]/gu;
const FIRST_SURROGATE = 0xd800;
const AFTER_SURROGATES = 0xe000;
const MAX_TOKENS = FIRST_SURROGATE + (0x10000 - AFTER_SURROGATES);

/**
 * 낱말 단위로 비교한다. 글자 단위로 비교하면 양쪽이 고친 낱말의 글자가 서로 섞여 읽을 수 없게 된다.
 * 낱말마다 글자 하나를 배정해 비교한 뒤 원래 위치로 되돌린다.
 */
export function hunksBetween(base: string, next: string): Hunk[] {
  const ids = new Map<string, number>();
  const tokens: string[] = [];
  const encode = (text: string) => {
    let out = '';
    for (const [token] of text.matchAll(TOKENS)) {
      let id = ids.get(token);
      if (id === undefined) {
        id = tokens.push(token) - 1;
        ids.set(token, id);
      }
      out += String.fromCharCode(id < FIRST_SURROGATE ? id : id - FIRST_SURROGATE + AFTER_SURROGATES);
    }
    return out;
  };
  const decode = (code: string) => {
    let out = '';
    for (let i = 0; i < code.length; i++) {
      const c = code.charCodeAt(i);
      out += tokens[c < FIRST_SURROGATE ? c : c - AFTER_SURROGATES + FIRST_SURROGATE];
    }
    return out;
  };
  const encodedBase = encode(base);
  const encodedNext = encode(next);
  if (tokens.length > MAX_TOKENS) return base === next ? [] : [{ start: 0, end: base.length, insert: next }];

  const hunks: Hunk[] = [];
  let at = 0;
  let open: Hunk | null = null;
  for (const [op, code] of diff(encodedBase, encodedNext)) {
    const text = decode(code);
    if (op === diff.EQUAL) {
      open = null;
      at += text.length;
      continue;
    }
    if (!open) hunks.push((open = { start: at, end: at, insert: '' }));
    if (op === diff.INSERT) open.insert += text;
    else open.end = at += text.length;
  }
  return hunks;
}

const same = (a: Hunk, b: Hunk) => a.start === b.start && a.end === b.end && a.insert === b.insert;
const overlaps = (a: Hunk, b: Hunk) => a.start === b.start || (a.start < b.end && b.start < a.end);

/**
 * 저장소의 변경(base → remote)을 편집 중인 문서에 합친다.
 * 문서 전체를 갈아 끼우지 않고 바뀐 자리만 고쳐서 다른 사람의 커서와 입력을 지킨다.
 * 양쪽이 새로 쓴 글자는 어느 쪽도 버리지 않는다. 같은 자리를 고쳤으면 true를 돌려준다.
 */
export function mergeRemote(text: Y.Text, base: string, remote: string): boolean {
  const live = text.toString();
  if (live === remote) return false;
  const local = hunksBetween(base, live);
  const incoming = hunksBetween(base, remote).filter((r) => !local.some((l) => same(l, r)));
  const conflicted = incoming.some((r) => local.some((l) => overlaps(l, r)));

  const apply = () => {
    for (const hunk of incoming.toReversed()) {
      for (const [from, to] of survivingRanges(local, hunk.start, hunk.end).toReversed()) text.delete(from, to - from);
      if (hunk.insert) text.insert(livePosition(local, hunk.start), hunk.insert);
    }
  };
  if (text.doc) text.doc.transact(apply, 'remote');
  else apply();
  return conflicted;
}

/** base 위치를 편집 중인 문서의 위치로 옮긴다. 같은 자리에 웹에서 쓴 글이 있으면 그 뒤를 가리킨다. */
function livePosition(local: Hunk[], at: number): number {
  let shift = 0;
  for (const h of local) {
    if (h.start > at) break;
    if (at < h.end) return h.start + shift + h.insert.length;
    shift += h.insert.length - (h.end - h.start);
  }
  return at + shift;
}

/** base의 [start, end) 가운데 웹에서 지우지 않은 구간을 편집 중인 문서의 위치로 돌려준다. */
function survivingRanges(local: Hunk[], start: number, end: number): [number, number][] {
  const ranges: [number, number][] = [];
  let shift = 0;
  let from = start;
  for (const h of local) {
    if (h.start >= end) break;
    if (h.start > from) ranges.push([from + shift, h.start + shift]);
    from = Math.max(from, h.end);
    shift += h.insert.length - (h.end - h.start);
  }
  if (from < end) ranges.push([from + shift, end + shift]);
  return ranges;
}
