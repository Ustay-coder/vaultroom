import { expect, test } from 'vitest';
import { addColumn, addRow, cellText, parseTable, removeColumn, removeRow, setCell, type Change } from '../src/shared/table.ts';

const TABLE = '| 단계 | 담당 |\n| --- | :-: |\n| 서류 | 민수 |\n| 면접 |  |';
const BARE = '단계 | 담당\n--- | ---\n서류 | 민수';

function apply(text: string, changes: Change | Change[] | null) {
  for (const { from, to, insert } of [changes ?? []].flat().toReversed()) text = text.slice(0, from) + insert + text.slice(to);
  return text;
}
const set = (text: string, row: number, column: number, value: string) => apply(text, setCell(parseTable(text), row, column, value));
const grid = (text: string) => {
  const table = parseTable(text);
  return table.rows.map((_, r) => table.align.map((_, c) => cellText(table, r, c)));
};

test('표를 칸으로 나눈다', () => {
  expect(grid(TABLE)).toEqual([['단계', '담당'], ['서류', '민수'], ['면접', '']]);
  expect(parseTable(TABLE).align).toEqual([null, 'center']);
  expect(grid(BARE)).toEqual([['단계', '담당'], ['서류', '민수']]);
  expect(grid('| a | b |\n|---|---|\n|[[글\\|이름]]|한 줄<br>두 줄|\n||끝|')).toEqual([['a', 'b'], ['[[글|이름]]', '한 줄\n두 줄'], ['', '끝']]);
});

test('칸을 고치면 바뀐 글자만 바꾼다', () => {
  expect(setCell(parseTable(TABLE), 1, 1, '민수, 서연')).toEqual({ from: TABLE.indexOf('민수') + 2, to: TABLE.indexOf('민수') + 2, insert: ', 서연' });
  expect(setCell(parseTable(TABLE), 1, 1, '민수 ')).toBeNull();
  expect(set(TABLE, 2, 1, '서연')).toBe(TABLE.replace('| 면접 |  |', '| 면접 | 서연 |'));
  expect(set('|a|b|\n|-|-|\n||x|', 1, 0, 'y')).toBe('|a|b|\n|-|-|\n| y |x|');
});

test('무엇을 써도 표가 깨지지 않고 쓴 그대로 다시 읽힌다', () => {
  for (const base of [TABLE, BARE, '|a|b|\n|-|-|\n|c|d|']) {
    for (const value of ['가 | 나', '두\n줄', '[[글|이름]]', '끝에 \\', '\\', '', '|', '- 목록', '😀']) {
      for (const column of [0, 1]) {
        const before = grid(base);
        before[1]![column] = value;
        const text = set(base, 1, column, value);
        expect(grid(text)).toEqual(before);
        expect(grid(set(text, 1, column, '다시'))[1]![column]).toBe('다시');
      }
    }
  }
  // 칸이 모자란 줄
  expect(grid(set('| a | b | c |\n|---|---|---|\n| 1 |', 1, 2, '셋'))).toEqual([['a', 'b', 'c'], ['1', '', '셋']]);
  expect(grid(set('a | b | c\n---|---|---\n1 | 2', 1, 2, '셋'))).toEqual([['a', 'b', 'c'], ['1', '2', '셋']]);
});

test('줄과 열을 넣고 뺀다', () => {
  expect(apply(TABLE, addRow(parseTable(TABLE), 0))).toBe(TABLE.replace('| :-: |', '| :-: |\n|  |  |'));
  expect(apply(TABLE, addRow(parseTable(TABLE), 2))).toBe(`${TABLE}\n|  |  |`);
  expect(apply(TABLE, removeRow(parseTable(TABLE), 1))).toBe(TABLE.replace('| 서류 | 민수 |\n', ''));
  expect(removeRow(parseTable(TABLE), 0)).toBeNull();
  for (const base of [TABLE, BARE]) {
    for (const column of [0, 1]) {
      const wide = apply(base, addColumn(parseTable(base), column));
      expect(grid(wide)).toEqual(grid(base).map((row) => row.toSpliced(column + 1, 0, '')));
      expect(grid(apply(wide, removeColumn(parseTable(wide), column + 1)))).toEqual(grid(base));
      expect(grid(apply(base, removeColumn(parseTable(base), column)))).toEqual(grid(base).map((row) => row.toSpliced(column, 1)));
    }
  }
  expect(apply(BARE, removeColumn(parseTable(BARE), 0))).toBe('| 담당 |\n| --- |\n| 민수 |');
  expect(removeColumn(parseTable('| a |\n| - |'), 0)).toEqual([]);
});
