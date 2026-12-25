import { expect, test } from 'vitest';
import { FileIndex, findHash, linkTarget, movedPath, rewriteLinks } from '../src/shared/links.ts';
import { newDocPath } from '../src/shared/path.ts';

/** 이름을 바꾼 뒤 source 문서의 내용. */
function rename(files: string[], from: string, to: string, source: string, text: string, folder = false) {
  const move = { from, to, folder };
  const after = files.map((f) => movedPath(f, move));
  return rewriteLinks(text, source, move, new FileIndex(files), new FileIndex(after));
}

test('여러 꼴의 위키 링크를 고치고 별명, 제목, 나머지 원문은 그대로 둔다', () => {
  const files = ['홈.md', '인사/채용.md', '인사/채용 절차.md'];
  const text = '[[채용]] [[채용|뽑기]] [[채용#일정|일정]] [[채용^b1]] ![[채용]] [[인사/채용]] [[채용.md]] [[채용 절차]]\r\n| [[채용\\|표]] |\r\n채용 [채용] [[없는 문서]]';
  expect(rename(files, '인사/채용.md', '인사/채용 계획.md', '홈.md', text)).toBe(
    '[[채용 계획]] [[채용 계획|뽑기]] [[채용 계획#일정|일정]] [[채용 계획^b1]] ![[채용 계획]] [[인사/채용 계획]] [[채용 계획.md]] [[채용 절차]]\r\n| [[채용 계획\\|표]] |\r\n채용 [채용] [[없는 문서]]',
  );
});

test('코드 안의 글자는 바꾸지 않는다', () => {
  const text = '`[[가]]` [[가]]\n```\n[[가]] [x](가.md)\n```\n[[가]]\n~~~\n[[가]]';
  expect(rename(['가.md', '나.md'], '가.md', '다라마바.md', '나.md', text)).toBe(
    '`[[가]]` [[다라마바]]\n```\n[[가]] [x](가.md)\n```\n[[다라마바]]\n~~~\n[[가]]',
  );
});

test('폴더만 옮기면 이름으로 건 링크는 그대로이고 경로로 건 링크만 바뀐다', () => {
  expect(rename(['가.md', '나.md'], '가.md', '보관/가.md', '나.md', '[[가]] [글](가.md) [글](./가.md#절)')).toBe(
    '[[가]] [글](보관/가.md) [글](./보관/가.md#절)',
  );
});

test('폴더를 옮기면 안팎의 경로 링크만 바뀌고, 함께 옮긴 파일끼리의 상대 경로는 그대로다', () => {
  const files = ['팀/회의.md', '팀/계획/올해.md', '팀/img/표.png', '팀원/회의.md', '홈.md'];
  expect(rename(files, '팀', '조직/제품팀', '홈.md', '[[팀/회의]] [[올해]] [글](팀/계획/올해.md) [[팀원/회의]] [[팀]]', true)).toBe(
    '[[조직/제품팀/회의]] [[올해]] [글](조직/제품팀/계획/올해.md) [[팀원/회의]] [[팀]]',
  );
  expect(rename(files, '팀', '조직/제품팀', '팀/계획/올해.md', '![](../img/표.png) [홈](../../홈.md) [[팀/회의]] [[../회의]]', true)).toBe(
    '![](../img/표.png) [홈](../../../홈.md) [[조직/제품팀/회의]] [[../회의]]',
  );
});

test('옮긴 문서 안의 상대 경로와 자기 자신을 가리키는 링크도 맞춘다', () => {
  const files = ['팀/회의.md', '팀/img/a b.png', '홈.md'];
  const text = '![](img/a%20b.png) ![](<img/a b.png>) [홈](../홈.md) [[회의#위]] [웹](https://a.b/회의.md)';
  expect(rename(files, '팀/회의.md', '회의록.md', '팀/회의.md', text)).toBe(
    '![](팀/img/a%20b.png) ![](<팀/img/a b.png>) [홈](홈.md) [[회의록#위]] [웹](https://a.b/회의.md)',
  );
});

test('이름이 겹치게 되면 다른 문서를 가리키던 링크도 그대로 그 문서를 가리킨다', () => {
  const files = ['가/메모.md', '나/초안.md', '나/글.md'];
  expect(rename(files, '나/초안.md', '나/메모.md', '나/글.md', '[[메모]] [[초안]]')).toBe('[[가/메모]] [[메모]]');
});

test('한글 조합 방식이 다른 링크도 같은 문서로 본다', () => {
  expect(rename(['회의.md', '홈.md'], '회의.md', '모임.md', '홈.md', `[[${'회의'.normalize('NFD')}]]`)).toBe('[[모임]]');
});

test('새 문서 이름은 한글과 띄어쓰기를 그대로 쓰고 링크를 깨뜨리는 이름은 막는다', () => {
  expect(newDocPath(' 인사 / 2026/', ' 채용 계획.md ')).toEqual({ path: '인사/2026/채용 계획.md' });
  expect(newDocPath('', '회의'.normalize('NFD'))).toEqual({ path: '회의.md' });
  for (const name of ['', '.숨김', 'a#b', 'a|b', 'a/../b', 'a[b', 'a:b', '끝.']) expect(newDocPath('', name)).toHaveProperty('error');
  expect(newDocPath('../밖', '글')).toHaveProperty('error');
  expect(newDocPath('보고', '3/4분기')).toEqual({ error: expect.stringContaining('/를 쓸 수 없습니다') });
});

test('링크가 여는 곳을 찾고, 없는 문서는 새로 만들 자리를 알려 준다', () => {
  const files = new FileIndex(['인사/채용.md', '인사/온보딩.md', '그림/a b.png']);
  const wiki = (target: string) => linkTarget({ wiki: true, target }, '인사/온보딩.md', files);
  const web = (target: string) => linkTarget({ wiki: false, target }, '인사/온보딩.md', files);
  expect(wiki('채용#일정')).toEqual({ kind: 'file', path: '인사/채용.md', hash: '일정' });
  expect(wiki('#절')).toEqual({ kind: 'file', path: '인사/온보딩.md', hash: '절' });
  expect(wiki('휴가')).toEqual({ kind: 'new', path: '인사/휴가.md', hash: '' });
  expect(wiki('총무/비품')).toEqual({ kind: 'new', path: '총무/비품.md', hash: '' });
  expect(wiki('없는 그림.png')).toBeNull();
  expect(web('../그림/a%20b.png')).toEqual({ kind: 'file', path: '그림/a b.png', hash: '' });
  expect(web('https://a.b/c#d')).toEqual({ kind: 'external', url: 'https://a.b/c#d' });
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,x', '//a.b', 'file:///etc/passwd', '없는.md']) expect(web(bad)).toBeNull();
});

test('링크 뒤의 제목과 블록 이름으로 줄을 찾는다', () => {
  const lines = ['# 채용', '글 ^b1', '## 첫 주: 할 일', '글'];
  expect(findHash(lines, '첫 주 할 일')).toBe(2);
  expect(findHash(lines, '채용#첫-주-할-일')).toBe(2);
  expect(findHash(lines, '^b1')).toBe(1);
  expect(findHash(lines, '없음')).toBe(-1);
});

test('../ 단계가 틀려도 옵시디언처럼 경로 끝이 같은 문서를 찾는다', () => {
  const files = ['가/폴더/문서.md', '가/다른/글.md'];
  expect(new FileIndex(files).find('../../폴더/문서', '가/다른/글.md')).toBe('가/폴더/문서.md');
  expect(rename(files, '가/폴더/문서.md', '가/폴더/새 문서.md', '가/다른/글.md', '[[../../폴더/문서]]')).toBe('[[../폴더/새 문서]]');
});

test('대괄호로 싸인 글자의 마크다운 링크를 위키 링크로 읽지 않는다', () => {
  const text = '[[문서]](/주소/[문서]) [[문서]](https://a.b) [[문서]](필수)';
  expect(rename(['문서.md', '글.md'], '문서.md', '새 문서.md', '글.md', text)).toBe('[[문서]](/주소/[문서]) [[문서]](https://a.b) [[새 문서]](필수)');
});
