import { expect, test } from 'vitest';
import { findFolder } from '../src/shared/folders.ts';

const known = ['인사', '회의', '회의/정기', '09_보안_ISMS-P', 'Design', '2026'];
const similar = (typed: string, top?: string) => {
  const found = findFolder(typed, known, top);
  return 'folder' in found ? found : found.similar;
};

test('있는 폴더는 목록에 있는 이름으로 찾는다', () => {
  expect(findFolder('', known)).toEqual({ folder: '' });
  expect(findFolder(' 회의 / 정기/', known)).toEqual({ folder: '회의/정기' });
  expect(findFolder('design', known)).toEqual({ folder: 'Design' });
  expect(findFolder('회의'.normalize('NFD'), known)).toEqual({ folder: '회의' });
  expect(findFolder('회의', ['회의'.normalize('NFD')])).toEqual({ folder: '회의' });
});

test('없는 폴더는 새로 생기는 부분만 알려 준다', () => {
  expect(findFolder('마케팅', known)).toEqual({ inside: '', made: '마케팅', similar: [] });
  expect(findFolder('회의/분기/1분기', known)).toEqual({ inside: '회의', made: '분기/1분기', similar: [] });
});

test('잘못 적은 폴더에는 비슷한 폴더를 보여 준다', () => {
  expect(similar('회으')).toEqual(['회의']);
  expect(similar('회 의')).toEqual(['회의']);
  expect(similar('desing')).toEqual(['Design']);
  expect(similar('보안')).toEqual(['09_보안_ISMS-P']);
  expect(similar('정기')).toEqual(['회의/정기']);
  expect(similar('회으/정기')).toEqual(['회의/정기']);
  expect(similar('회으/분기')).toEqual(['회의/분기']);
  expect(similar('회사/회의', '회사/')).toContain('회의');
  expect(similar('---')).toEqual([]);
});
