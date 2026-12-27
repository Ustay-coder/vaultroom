import { syntaxTree } from '@codemirror/language';
import type { ChangeSpec, EditorState, TransactionSpec } from '@codemirror/state';

/** 인용 기호와 들여쓰기, 목록 기호, 체크 칸, 글. */
const LINE = /^((?:[ \t]*>)*[ \t]*)(?:([-*+]|\d{1,9}[.)])(?:[ \t]+|$))?(\[[^\]]\](?:[ \t]+|$))?(.*)$/;
const BLOCKS = new Set(['Table', 'FencedCode', 'CodeBlock', 'Frontmatter']);

function read(text: string) {
  const [, indent, mark, box, rest] = LINE.exec(text)!;
  return { indent: indent!, mark, isTask: mark !== undefined && box !== undefined, rest: rest!, isBlank: !text.replace(/^(?:[ \t]*>)+/, '').trim() };
}

/** 표나 코드처럼 줄 사이에 할 일을 넣으면 깨지는 덩어리. */
function blockAt(state: EditorState, pos: number) {
  const { from, to } = state.doc.lineAt(pos);
  for (const side of [1, -1] as const) {
    for (let node = syntaxTree(state).resolveInner(side > 0 ? from : to, side); node.parent; node = node.parent) if (BLOCKS.has(node.name)) return node;
  }
  return null;
}

/** 고른 글이 있으면 그 줄들을 할 일로 바꾸고, 없으면 pos가 있는 줄에 새 할 일을 넣는다. 쓰여 있던 글은 그대로 두고 다음 줄에 넣는다. */
export function addTask(state: EditorState, pos: number): TransactionSpec {
  const { main } = state.selection;
  return main.empty || pos !== main.head ? insertTask(state, pos) : convertLines(state, main.from, main.to);
}

function convertLines(state: EditorState, from: number, to: number): TransactionSpec {
  const { doc } = state;
  const changes: ChangeSpec[] = [];
  const last = doc.lineAt(to);
  // 다음 줄의 맨 앞까지 고른 것은 그 줄을 고른 것이 아니다.
  const end = to === last.from && to > from ? last.number - 1 : last.number;
  for (let n = doc.lineAt(from).number; n <= end; n++) {
    const line = doc.line(n);
    const { indent, mark, isTask, rest, isBlank } = read(line.text);
    if (isTask || isBlank || /^#{1,6}\s/.test(rest) || blockAt(state, line.from)) continue;
    changes.push(mark ? { from: line.to - rest.length, insert: '[ ] ' } : { from: line.from + indent.length, insert: '- [ ] ' });
  }
  return { changes, scrollIntoView: true, userEvent: 'input' };
}

function insertTask(state: EditorState, pos: number): TransactionSpec {
  const { doc } = state;
  const block = blockAt(state, pos);
  let line = doc.lineAt(block ? Math.max(block.from, block.to - 1) : pos);
  const { indent, mark, isTask, rest, isBlank } = read(line.text);
  let from = line.from;
  let insert: string;
  if (!block && isTask && !rest) return { selection: { anchor: line.to }, scrollIntoView: true };
  if (block) {
    from = line.to;
    insert = `\n${block.name === 'Table' ? '\n' : ''}- [ ] `;
  } else if (isBlank || (mark && !rest)) {
    insert = `${indent && !/[ \t]$/.test(indent) ? `${indent} ` : indent}${mark ?? '-'} [ ] `;
  } else {
    // 딸린 항목이 있으면 그 아래에 넣어, 딸린 항목이 새 할 일로 옮겨 가지 않게 한다.
    const depth = indent.length;
    while (mark && line.number < doc.lines) {
      const next = doc.line(line.number + 1);
      const { indent: deeper, isBlank: gap } = read(next.text);
      if (gap || deeper.length <= depth) break;
      line = next;
    }
    from = line.to;
    insert = `\n${indent}- [ ] `;
  }
  const to = line.to;
  // 바로 아래의 보통 글이 할 일에 이어진 글로 읽히지 않게 띄운다.
  const next = line.number < doc.lines ? read(doc.line(line.number + 1).text) : null;
  const gap = next && !next.isBlank && !next.mark ? `\n${indent.trimEnd()}` : '';
  return { changes: { from, to, insert: insert + gap }, selection: { anchor: from + insert.length }, scrollIntoView: true, userEvent: 'input' };
}
