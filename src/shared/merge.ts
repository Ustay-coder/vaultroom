import diff from 'fast-diff';
import type * as Y from 'yjs';
import { rangeAt, type TextRange } from './range.ts';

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

/** base의 [start, end)번째 조각을 insert로 바꾼다. */
interface TokenHunk {
  start: number;
  end: number;
  insert: string[];
}

/** 조각마다 글자 하나를 배정해 비교한다. 조각의 종류가 너무 많으면 전체가 바뀐 것으로 본다. */
function diffTokens(base: string[], next: string[]): TokenHunk[] {
  const ids = new Map<string, number>();
  const encode = (tokens: string[]) => {
    const codes: string[] = [];
    for (const token of tokens) {
      let id = ids.get(token);
      if (id === undefined) ids.set(token, (id = ids.size));
      codes.push(String.fromCharCode(id < FIRST_SURROGATE ? id : id - FIRST_SURROGATE + AFTER_SURROGATES));
    }
    return codes.join('');
  };
  const [encodedBase, encodedNext] = [encode(base), encode(next)];
  if (ids.size > MAX_TOKENS) return [{ start: 0, end: base.length, insert: next }];

  const hunks: TokenHunk[] = [];
  let at = 0;
  let nextAt = 0;
  let open: TokenHunk | null = null;
  for (const [op, code] of diff(encodedBase, encodedNext)) {
    if (op === diff.EQUAL) {
      open = null;
      at += code.length;
      nextAt += code.length;
      continue;
    }
    if (!open) hunks.push((open = { start: at, end: at, insert: [] }));
    if (op === diff.INSERT) {
      open.insert = open.insert.concat(next.slice(nextAt, nextAt + code.length));
      nextAt += code.length;
    } else open.end = at += code.length;
  }
  return hunks;
}

const startsOf = (parts: string[], gap: number) => {
  let at = 0;
  return [0, ...parts.map((part) => (at += part.length + gap))];
};

/** 낱말 단위로 비교한다. 글자 단위로 비교하면 양쪽이 고친 낱말의 글자가 서로 섞여 읽을 수 없게 된다. */
export function hunksBetween(base: string, next: string): Hunk[] {
  if (base === next) return [];
  const tokens = base.match(TOKENS) ?? [];
  const starts = startsOf(tokens, 0);
  return diffTokens(tokens, next.match(TOKENS) ?? []).map(({ start, end, insert }) => ({ start: starts[start]!, end: starts[end]!, insert: insert.join('') }));
}

const same = (a: Hunk, b: Hunk) => a.start === b.start && a.end === b.end && a.insert === b.insert;
const overlaps = (a: Hunk, b: Hunk) => a.start === b.start || (a.start < b.end && b.start < a.end);

/** 편집 중인 문서의 [from, to). */
type Span = [from: number, to: number];

/** 양쪽이 같은 곳을 다르게 고친 자리. 그 부분을 지운 쪽은 null이다. */
export interface Clash {
  web: TextRange | null;
  outside: TextRange | null;
}

/** 붙어 있거나 겹치는 줄 수정의 묶음. base의 [start, end)번째 줄. */
interface Cluster {
  start: number;
  end: number;
  web: TokenHunk[];
  outside: TokenHunk[];
}

/** 이웃한 줄을 여럿 고쳤으면 줄마다 나눈다. 한 줄만 겹쳤을 때 옆줄까지 두 번 남지 않는다. */
const byLine = (hunks: TokenHunk[]) =>
  hunks.flatMap((hunk) =>
    hunk.insert.length === hunk.end - hunk.start ? hunk.insert.map((line, i) => ({ start: hunk.start + i, end: hunk.start + i + 1, insert: [line] })) : [hunk],
  );

function clusters(web: TokenHunk[], outside: TokenHunk[]): Cluster[] {
  const all = [...web.map((hunk) => ({ hunk, side: 'web' as const })), ...outside.map((hunk) => ({ hunk, side: 'outside' as const }))];
  all.sort((a, b) => a.hunk.start - b.hunk.start || Number(a.hunk.end > a.hunk.start) - Number(b.hunk.end > b.hunk.start));
  const found: Cluster[] = [];
  for (const { hunk, side } of all) {
    let last = found.at(-1);
    const bothInsert = last && last.start === last.end && hunk.start === hunk.end && hunk.start === last.start;
    // 고친 줄의 바로 앞이나 뒤에 줄을 넣은 것은 같은 곳이 아니다.
    const inside = last && hunk.start < last.end && (hunk.end > hunk.start || hunk.start > last.start);
    if (!last || !(bothInsert || inside)) found.push((last = { start: hunk.start, end: hunk.end, web: [], outside: [] }));
    last.end = Math.max(last.end, hunk.end);
    last[side].push(hunk);
  }
  return found;
}

/** base의 [start, end)번째 줄에 그 안의 수정을 적용한 줄들. */
function applied(base: string[], start: number, end: number, hunks: TokenHunk[]): string[] {
  let out: string[] = [];
  let at = start;
  for (const hunk of hunks) {
    out = out.concat(base.slice(at, hunk.start), hunk.insert);
    at = hunk.end;
  }
  return out.concat(base.slice(at, end));
}

const isBlank = (lines: string[]) => lines.every((line) => !line.trim());

/**
 * 저장소의 변경(base → remote)을 편집 중인 문서에 합친다.
 * 문서 전체를 갈아 끼우지 않고 바뀐 자리만 고쳐서 다른 사람의 커서와 입력을 지킨다.
 * 같은 줄이라도 다른 낱말을 고쳤으면 한 줄로 합친다. 같은 낱말을 다르게 고쳤으면 글을 섞지 않고
 * 웹의 줄 바로 아래에 저장소의 줄을 통째로 넣은 뒤 그 자리를 돌려준다.
 */
export function mergeRemote(text: Y.Text, base: string, remote: string): Clash[] {
  const live = text.toString();
  if (live === remote) return [];
  const [baseLines, liveLines, remoteLines] = [base.split('\n'), live.split('\n'), remote.split('\n')];
  const starts = startsOf(liveLines, 1);
  const found = clusters(byLine(diffTokens(baseLines, liveLines)), byLine(diffTokens(baseLines, remoteLines)));
  /** 묶음마다 편집 중인 문서에서 시작하는 줄. */
  let shift = 0;
  const placed = found.map((cluster) => {
    const web = applied(baseLines, cluster.start, cluster.end, cluster.web);
    const at = cluster.start + shift;
    shift += web.length - (cluster.end - cluster.start);
    return { ...cluster, at, webLines: web };
  });

  const clashes: Clash[] = [];
  // 뒤에서부터 고치므로 앞줄의 위치는 그대로다. last는 지금 문서가 끝나는 줄이다.
  let last = liveLines.length;
  const insertLines = (at: number, lines: string[]): Span => {
    const joined = lines.join('\n');
    const from = at < last ? starts[at]! : text.length + 1;
    text.insert(at < last ? from : from - 1, at < last ? `${joined}\n` : `\n${joined}`);
    return [from, from + joined.length];
  };
  const deleteLines = (from: number, to: number) => {
    if (to < last) return text.delete(starts[from]!, starts[to]! - starts[from]!);
    const at = Math.max(0, starts[from]! - 1);
    text.delete(at, text.length - at);
    last = Math.max(1, from);
  };

  const apply = () => {
    for (const { start, end, web, outside, at, webLines } of placed.toReversed()) {
      if (!outside.length) continue;
      const before = baseLines.slice(start, end);
      const lines = applied(baseLines, start, end, outside);
      if (!web.length && !before.length) insertLines(at, lines);
      else if (!web.length && !lines.length) deleteLines(at, at + before.length);
      else if (!(before.length && lines.length && webLines.length && mergeWords(text, starts[at]!, before.join('\n'), webLines.join('\n'), lines.join('\n')))) {
        // 양쪽에 똑같이 있는 앞뒤 줄은 한 번만 남긴다.
        const shorter = Math.min(webLines.length, lines.length);
        let head = 0;
        while (head < shorter && webLines[head] === lines[head]) head++;
        let tail = 0;
        while (tail < shorter - head && webLines.at(-1 - tail) === lines.at(-1 - tail)) tail++;
        const ours = webLines.slice(head, webLines.length - tail);
        const theirs = lines.slice(head, lines.length - tail);
        const from = at + head;
        const inserted = isBlank(theirs) ? null : insertLines(from + ours.length, theirs);
        // 빈자리에 각자 새 줄을 쓴 것은 겹친 것이 아니다. 두 글이 줄을 나눠 온전히 남는다.
        if (isBlank(before) || (isBlank(ours) && isBlank(theirs))) continue;
        const lastLine = from + ours.length - 1;
        clashes.unshift({
          web: isBlank(ours) ? null : rangeAt(text, starts[from]!, starts[lastLine]! + liveLines[lastLine]!.length),
          outside: inserted && rangeAt(text, ...inserted),
        });
      }
    }
  };
  if (text.doc) text.doc.transact(apply, 'remote');
  else apply();
  return clashes;
}

/** 양쪽이 서로 다른 낱말을 고쳤으면 at에서 시작하는 웹의 글에 저장소의 수정을 넣는다. 같은 낱말을 고쳤으면 그대로 두고 false를 돌려준다. */
function mergeWords(text: Y.Text, at: number, base: string, web: string, remote: string): boolean {
  const local = hunksBetween(base, web);
  const incoming = hunksBetween(base, remote).filter((r) => !local.some((l) => same(l, r)));
  if (incoming.some((r) => local.some((l) => overlaps(l, r)))) return false;
  for (const hunk of incoming.toReversed()) {
    for (const [from, to] of survivingRanges(local, hunk.start, hunk.end).toReversed()) text.delete(at + from, to - from);
    if (hunk.insert) text.insert(at + livePosition(local, hunk.start), hunk.insert);
  }
  return true;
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
function survivingRanges(local: Hunk[], start: number, end: number): Span[] {
  const ranges: Span[] = [];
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
