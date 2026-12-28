import { expect, test } from 'vitest';
import { planImport, type Manifest } from '../src/shared/importing.ts';

const [A, B, C] = ['a', 'b', 'c'].map((c) => c.repeat(40)) as [string, string, string];
const plan = (files: Manifest, web: Manifest, before: Manifest = [], prefix = '') => planImport(files, web, new Map(before), prefix);

test('지난번에 옮긴 내용과 견줘 어느 쪽이 고쳤는지 가리고, 웹의 글은 덮어쓰지 않는다', () => {
  const file: Manifest = [['글.md', B]];
  expect(plan(file, [])).toEqual([{ kind: 'add', path: '글.md', sha: B }]);
  expect(plan(file, [['글.md', B]])).toEqual([{ kind: 'same', path: '글.md' }]);
  expect(plan(file, [['글.md', A]], [['글.md', A]])).toEqual([{ kind: 'update', path: '글.md', sha: B }]);
  expect(plan(file, [['글.md', C]], [['글.md', B]])).toEqual([{ kind: 'kept', path: '글.md' }]);
  expect(plan(file, [['글.md', C]], [['글.md', A]])).toEqual([{ kind: 'copy', path: '글 (옵시디언).md', sha: B, from: '글.md' }]);
  expect(plan(file, [['글.md', C]])).toEqual([{ kind: 'copy', path: '글 (옵시디언).md', sha: B, from: '글.md' }]);
  expect(plan(file, [], [['글.md', A]])).toEqual([{ kind: 'removed', path: '글.md' }]);
});

test('다른 이름으로 이미 넣은 글은 또 넣지 않고, 그 뒤에 달라진 글은 번호를 붙여 넣는다', () => {
  const web: Manifest = [['글.md', C], ['글 (옵시디언).md', B]];
  expect(plan([['글.md', B]], web)).toEqual([{ kind: 'same', path: '글.md' }]);
  expect(plan([['글.md', A]], web)).toEqual([{ kind: 'copy', path: '글 (옵시디언 2).md', sha: A, from: '글.md' }]);
});

test('보여 주는 폴더 안에 넣고, 대소문자만 다른 웹의 문서를 같은 문서로 본다', () => {
  expect(plan([['Note.md', B], ['새 글.md', A]], [['회사/note.md', A]], [['Note.md', A]], '회사/')).toEqual([
    { kind: 'update', path: '회사/note.md', sha: B },
    { kind: 'add', path: '회사/새 글.md', sha: A },
  ]);
});

test('폴더 밖이나 숨김 폴더로 나가는 경로, 웹의 파일을 지우게 되는 경로는 넣지 않는다', () => {
  const files: Manifest = [['../밖.md', A], ['.git/config', A], ['a//b.md', A], ['자료/글.md', A], ['사진', A]];
  const steps = plan(files, [['자료', B], ['사진/1.png', B]]);
  expect(steps.map(({ kind }) => kind)).toEqual(['refused', 'refused', 'refused', 'refused', 'refused']);
});
