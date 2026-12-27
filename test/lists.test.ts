import { expect, test } from 'vitest';
import { shiftItems } from '../src/client/lists.ts';

const shift = (text: string, line: number, deeper: boolean, to = line) => shiftItems(text.split('\n'), line, to, deeper).join('\n');

test('앞 항목의 아래 단계로 딸린 줄과 함께 들여 쓴다', () => {
  expect(shift('- 가\n- 나\n  - 다\n\n  이어진 글\n- 라', 1, true)).toBe('- 가\n  - 나\n    - 다\n\n    이어진 글\n- 라');
  expect(shift('- 가\n- [ ] 나', 1, true)).toBe('- 가\n  - [ ] 나');
  expect(shift('- 가\n\t- 나\n- 다', 2, true)).toBe('- 가\n\t- 나\n\t- 다');
});

test('앞 항목보다 두 단계 아래로는 들여 쓰지 않는다', () => {
  expect(shift('- 가\n- 나', 0, true)).toBe('- 가\n- 나');
  expect(shift('- 가\n  - 나', 1, true)).toBe('- 가\n  - 나');
});

test('부모 항목의 단계로 내어 쓴다', () => {
  expect(shift('- 가\n  - 나\n    - 다', 1, false)).toBe('- 가\n- 나\n  - 다');
  expect(shift('- 가\n\t- 나\n\t\t- 다', 2, false)).toBe('- 가\n\t- 나\n\t- 다');
  expect(shift('- 가', 0, false)).toBe('- 가');
});

test('여러 항목을 함께 옮긴다', () => {
  expect(shift('- 가\n- 나\n- 다', 1, true, 2)).toBe('- 가\n  - 나\n  - 다');
  expect(shift('- 가\n  - 나\n  - 다', 1, false, 2)).toBe('- 가\n- 나\n- 다');
});

test('차례로 매긴 번호는 옮긴 자리에 맞게 고치고, 모두 1인 번호는 그대로 둔다', () => {
  const nested = '1. 가\n   1. 나\n2. 다\n3. 라';
  expect(shift('1. 가\n2. 나\n3. 다\n4. 라', 1, true)).toBe(nested);
  expect(shift(nested, 1, false)).toBe('1. 가\n2. 나\n3. 다\n4. 라');
  expect(shift('1. 가\n1. 나\n1. 다', 1, true)).toBe('1. 가\n   1. 나\n1. 다');
});
