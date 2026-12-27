/*
 * 마크다운 표의 칸과 줄을 고친다. 표를 다시 쓰지 않고 바뀐 자리만 돌려줘서
 * 다른 사람이 같은 표를 고치고 있어도 서로의 글을 지우지 않는다.
 * 위치는 모두 표의 첫 글자를 0으로 센다.
 */

export interface Change {
  from: number;
  to: number;
  insert: string;
}

/** 칸의 글. 앞뒤 공백은 빼고, 빈 칸이면 글이 들어갈 자리다. */
export interface Cell {
  from: number;
  to: number;
  /** 이 칸을 닫는 세로줄의 위치. 없으면 -1. */
  bar: number;
}

export interface Row {
  from: number;
  to: number;
  cells: Cell[];
}

export type Align = 'left' | 'center' | 'right' | null;

export interface Table {
  text: string;
  /** 첫 줄은 제목 줄이다. 구분 줄(| --- |)은 여기 없다. */
  rows: Row[];
  divider: Row;
  align: Align[];
}

const isBlank = (char: string | undefined) => char === ' ' || char === '\t';

/** \|는 칸을 나누지 않는 세로줄이다. */
function bars(line: string): number[] {
  const found: number[] = [];
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '|' && !escaped) found.push(i);
    escaped = !escaped && line[i] === '\\';
  }
  return found;
}

export const hasBar = (line: string) => bars(line).length > 0;

function parseRow(line: string, offset: number): Row {
  const ends = bars(line);
  const cells: Cell[] = [];
  let start = 0;
  for (const bar of [...ends, -1]) {
    const end = bar < 0 ? line.length : bar;
    const content = line.slice(start, end);
    const text = content.trim();
    // 맨 앞의 세로줄 앞과 맨 뒤의 세로줄 뒤는 칸이 아니다.
    if (text || (bar >= 0 && start > 0)) {
      const from = text ? start + content.indexOf(text) : Math.min(start + 1, end);
      cells.push({ from: offset + from, to: offset + from + text.length, bar: bar < 0 ? -1 : offset + bar });
    }
    start = end + 1;
  }
  return { from: offset, to: offset + line.length, cells };
}

export function parseTable(text: string): Table {
  const rows: Row[] = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    rows.push(parseRow(line, offset));
    offset += line.length + 1;
  }
  const [divider] = rows.splice(1, 1) as [Row];
  const align = divider.cells.map(({ from, to }): Align => {
    const [left, right] = [text[from] === ':', text[to - 1] === ':'];
    return left && right ? 'center' : right ? 'right' : left ? 'left' : null;
  });
  return { text, rows, divider, align };
}

/** 칸을 고칠 때 보여 줄 글. 세로줄과 줄바꿈을 기호 없이 보여 준다. */
export function cellText({ text, rows }: Table, row: number, column: number): string {
  const cell = rows[row]?.cells[column];
  return cell ? text.slice(cell.from, cell.to).replaceAll('\\|', '|').replaceAll('<br>', '\n') : '';
}

/** 칸 안의 세로줄과 줄바꿈은 표를 깨뜨리므로 바꿔 적는다. */
const encode = (text: string) =>
  text
    .trim()
    .replace(/\r?\n/g, '<br>')
    .replace(/(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes.length % 2 ? '' : '\\'}|`)
    // 끝의 \는 뒤따르는 세로줄까지 글자로 만든다. 사이에 늘 공백을 둔다.
    .replace(/\\$/, '\\ ');

export function setCell(table: Table, row: number, column: number, value: string): Change | null {
  const { text } = table;
  const { cells, to: end } = table.rows[row]!;
  const cell = cells[column];
  let next = encode(value);
  if (!cell) {
    // 이 줄에만 칸이 모자란다. 세로줄을 더 써서 자리를 만든다.
    if (!next) return null;
    const closed = cells.at(-1)?.bar !== -1;
    return { from: end, to: end, insert: `${closed ? '' : ' |'}${'  |'.repeat(column - cells.length)} ${next} |` };
  }
  let { from, to } = cell;
  const before = text.slice(from, to);
  if (before === next.trimEnd()) return null;
  // 앞에 세로줄이 없는 첫 칸을 비우면 둘째 칸이 첫 칸이 된다.
  if (!next && column === 0 && !text.slice(table.rows[row]!.from, from).includes('|')) next = '| ';
  let same = 0;
  while (same < before.length && same < next.length && before[same] === next[same]) same++;
  let tail = 0;
  while (tail < before.length - same && tail < next.length - same && before.at(-1 - tail) === next.at(-1 - tail)) tail++;
  let insert = next.slice(same, next.length - tail);
  if (same === 0 && text[from - 1] === '|') insert = ` ${insert}`;
  if (tail === 0 && text[to] === '|') insert += ' ';
  return { from: from + same, to: to - tail, insert };
}

/** row 아래에 빈 줄을 넣는다. */
export function addRow({ rows, divider, align }: Table, row: number): Change {
  const at = row === 0 ? divider.to : rows[row]!.to;
  return { from: at, to: at, insert: `\n|${'  |'.repeat(align.length)}` };
}

/** 제목 줄은 지울 수 없다. */
export function removeRow({ rows }: Table, row: number): Change | null {
  return row > 0 && rows[row] ? { from: rows[row].from - 1, to: rows[row].to, insert: '' } : null;
}

/** column 오른쪽에 빈 칸을 넣는다. */
export function addColumn({ rows, divider }: Table, column: number): Change[] {
  return [rows[0]!, divider, ...rows.slice(1)].flatMap((row) => {
    const cell = row.cells[column];
    if (!cell) return [];
    const blank = row === divider ? ' --- |' : '  |';
    const at = cell.bar < 0 ? row.to : cell.bar + 1;
    return [{ from: at, to: at, insert: cell.bar < 0 ? ` |${blank}` : blank }];
  });
}

export function removeColumn({ text, rows, divider, align }: Table, column: number): Change[] {
  if (align.length < 2) return [];
  const all = [rows[0]!, divider, ...rows.slice(1)];
  if (align.length === 2 && all.some(({ from, to }) => bars(text.slice(from, to)).length < 2)) {
    // 바깥 세로줄이 없는 표는 열이 하나만 남으면 표로 읽히지 않는다.
    return all.map(({ from, to, cells }) => {
      const rest = cells[1 - column];
      return { from, to, insert: `| ${rest ? text.slice(rest.from, rest.to) : ''} |` };
    });
  }
  return all.flatMap((row) => {
    const cell = row.cells[column];
    if (!cell) return [];
    const previous = column > 0 ? row.cells[column - 1]!.bar : text.slice(row.from, cell.from).lastIndexOf('|') + row.from;
    const from = Math.max(previous + 1, row.from);
    // 닫는 세로줄이 없는 마지막 칸은 앞의 세로줄을 닫는 세로줄로 남긴다.
    return [{ from, to: cell.bar < 0 ? row.to : cell.bar + 1, insert: '' }];
  });
}
