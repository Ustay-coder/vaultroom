import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Prec, type ChangeSpec, type EditorState, type Text } from '@codemirror/state';
import { keymap, type Command } from '@codemirror/view';

const TAB = 4;
const ITEM = /^([ \t]*)([-*+]|(\d{1,9})[.)])([ \t]+|$)/;

interface Item {
  line: number;
  /** 기호가 시작하는 칸. */
  column: number;
  /** 아래 단계의 글이 시작하는 칸. */
  inner: number;
  number: number | null;
}

const width = (indent: string) => [...indent].reduce((column, char) => (char === '\t' ? column + TAB - (column % TAB) : column + 1), 0);
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];

function readItem(text: string, line: number): Item | null {
  const match = ITEM.exec(text);
  if (!match) return null;
  const column = width(match[1]!);
  return { line, column, inner: column + match[2]!.length + 1, number: match[3] === undefined ? null : +match[3] };
}

/**
 * 목록 항목을 아래에 딸린 줄과 함께 한 단계 옮긴 줄들을 준다. from부터 to까지에 있는 항목을 옮긴다.
 *
 * 들여쓰기는 바로 앞 항목의 아래 단계로만 한다. 앞 항목이 없는데 더 들여 쓰면 목록이 아니라 코드로 읽힐 수 있다.
 */
export function shiftItems(before: string[], from: number, to: number, deeper: boolean): string[] {
  const lines = [...before];
  const tabs = lines.some((line) => /^\t+(?:[-*+]|\d+[.)])[ \t]/.test(line));
  const moved = new Set<number>();
  for (let at = from; at <= to; at++) {
    const item = moved.has(at) ? null : readItem(lines[at]!, at);
    if (!item) continue;
    let end = at + 1;
    while (end < lines.length && (!lines[end]!.trim() || width(indentOf(lines[end]!)) > item.column)) end++;
    const above = lines.slice(0, at).flatMap((line, n) => readItem(line, n) ?? []);
    let shift: (indent: string) => string;
    if (deeper) {
      const sibling = above.findLast((other) => other.column <= item.column);
      // 앞 항목의 아래 단계가 이미 이 칸이면 더 옮길 곳이 없다.
      if (!sibling || item.column >= sibling.inner) shift = (indent) => indent;
      else {
        const unit = tabs ? '\t' : ' '.repeat(sibling.inner - item.column);
        shift = (indent) => unit + indent;
      }
    } else {
      const parent = above.findLast((other) => other.column < item.column);
      const less = item.column - (parent?.column ?? 0);
      shift = (indent) => {
        let cut = 0;
        while (cut < indent.length && width(indent.slice(0, cut)) < less) cut++;
        return ' '.repeat(Math.max(0, width(indent.slice(0, cut)) - less)) + indent.slice(cut);
      };
    }
    for (let n = at; n < end; n++) {
      moved.add(n);
      const line = lines[n]!;
      const indent = indentOf(line);
      if (line.trim()) lines[n] = shift(indent) + line.slice(indent.length);
    }
  }
  return renumber(before, lines);
}

/** 차례로 매긴 번호만 옮긴 자리에 맞게 고친다. 모두 1로 적은 목록은 그대로 둔다. */
function renumber(before: string[], after: string[]): string[] {
  const read = (lines: string[]) => lines.map((line, n) => readItem(line, n));
  const old = read(before);
  const now = read(after);
  const previous = (items: (Item | null)[], at: number) => {
    for (let n = at - 1; n >= 0; n--) {
      const other = items[n];
      if (!other || other.column > items[at]!.column) continue;
      return other.column === items[at]!.column && other.number !== null ? other : null;
    }
    return null;
  };
  return after.map((line, n) => {
    const item = now[n];
    if (!item || item.number === null) return line;
    const was = previous(old, n);
    const is = previous(now, n);
    const isMoved = old[n]!.column !== item.column;
    const followed = was ? old[n]!.number === was.number! + 1 : isMoved;
    if (!followed || (!isMoved && was?.line === is?.line && was?.number === is?.number)) return line;
    item.number = is ? is.number! + 1 : 1;
    return line.replace(/\d+/, String(item.number));
  });
}

/** 이 줄이 든 목록 항목의 첫 줄. 목록이 아니면 null. */
function itemLine(state: EditorState, line: number): number | null {
  const { from, to, text } = state.doc.line(line);
  if (!text.trim()) return null;
  const tree = ensureSyntaxTree(state, to, 200) ?? syntaxTree(state);
  for (let node = tree.resolveInner(from + indentOf(text).length, 1); ; node = node.parent) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return null;
    if (node.name === 'ListItem') return state.doc.lineAt(node.from).number;
    if (!node.parent) return null;
  }
}

/** 이 줄이 든 목록의 처음과 끝. 들여 쓰지 않은 보통 글에서 끊는다. */
function listRange(doc: Text, first: number, last: number): [number, number] {
  const belongs = (n: number) => {
    const { text } = doc.line(n);
    return !text.trim() || /^[ \t]/.test(text) || ITEM.test(text);
  };
  while (first > 1 && belongs(first - 1)) first--;
  while (last < doc.lines && belongs(last + 1)) last++;
  return [first, last];
}

const shiftList =
  (deeper: boolean): Command =>
  ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const changes: ChangeSpec[] = [];
    let end = 0;
    for (const range of state.selection.ranges) {
      const from = state.doc.lineAt(range.from);
      let to = state.doc.lineAt(range.to);
      // 다음 줄의 맨 앞까지 고른 것은 그 줄을 고른 것이 아니다.
      if (to.number > from.number && range.to === to.from) to = state.doc.line(to.number - 1);
      const first = itemLine(state, from.number);
      if (first === null) return false;
      const [start, stop] = listRange(state.doc, first, to.number);
      if (start <= end) continue; // 같은 목록에 커서가 여럿이면 첫 커서만 따른다.
      end = stop;
      const before = Array.from({ length: stop - start + 1 }, (_, n) => state.doc.line(start + n).text);
      shiftItems(before, first - start, to.number - start, deeper).forEach((after, n) => {
        const line = state.doc.line(start + n);
        if (after === line.text) return;
        // 함께 쓰는 사람의 글과 섞이지 않게 줄 앞의 바뀐 부분만 고친다.
        const same = commonEnd(line.text, after);
        changes.push({ from: line.from, to: line.to - same, insert: after.slice(0, after.length - same) });
      });
    }
    if (changes.length) dispatch(state.update({ changes, scrollIntoView: true, userEvent: deeper ? 'input.indent' : 'delete.dedent' }));
    return true; // 옮길 곳이 없어도 초점이 빠져나가 이어 친 글이 버려지지 않게 한다.
  };

function commonEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/** 목록에서만 Tab과 Shift Tab으로 단계를 바꾼다. 다른 곳과 Esc 다음의 Tab은 원래대로 초점을 옮긴다. */
export const listTab = Prec.high(keymap.of([{ key: 'Tab', run: shiftList(true), shift: shiftList(false) }]));
