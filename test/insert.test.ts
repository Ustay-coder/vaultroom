import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { expect, test } from 'vitest';
import { addTask } from '../src/client/tasks.ts';
import { completeLink, suggest } from '../src/client/wikilinks.ts';
import { FileIndex } from '../src/shared/links.ts';
import { keystrokes } from '../src/shared/typing.ts';

/** 글 안의 ‸는 커서, 둘이면 고른 범위다. */
function open(marked: string) {
  const [before, middle, after] = marked.split('‸') as [string, string, string?];
  const doc = before + middle + (after ?? '');
  const head = after === undefined ? before.length : before.length + middle.length;
  const state = EditorState.create({ doc, selection: { anchor: before.length, head }, extensions: yamlFrontmatter({ content: markdown({ base: markdownLanguage }) }) });
  ensureSyntaxTree(state, doc.length, 5000);
  return state;
}
function show(state: EditorState, spec: TransactionSpec) {
  const after = state.update(spec).state;
  const { head } = after.selection.main;
  return `${after.sliceDoc(0, head)}‸${after.sliceDoc(head)}`;
}
const task = (marked: string) => {
  const state = open(marked);
  return show(state, addTask(state, state.selection.main.head));
};

test('빈 줄에는 그 자리에, 글이 있는 줄에는 다음 줄에 할 일을 넣는다', () => {
  expect(task('‸')).toBe('- [ ] ‸');
  expect(task('가\n‸')).toBe('가\n- [ ] ‸');
  expect(task('가‸나\n\n다')).toBe('가나\n- [ ] ‸\n\n다');
  expect(task('- ‸')).toBe('- [ ] ‸');
  expect(task('- [ ] 가‸\n- [ ] 나')).toBe('- [ ] 가\n- [ ] ‸\n- [ ] 나');
  expect(task('- [ ] ‸')).toBe('- [ ] ‸');
});

test('아래의 보통 글이 할 일에 붙지 않고, 딸린 항목은 제 항목에 남는다', () => {
  expect(task('# 제‸목\n본문')).toBe('# 제목\n- [ ] ‸\n\n본문');
  expect(task('- 가‸\n  - 나\n- 다')).toBe('- 가\n  - 나\n- [ ] ‸\n- 다');
  expect(task('- 가\n  - 나‸\n- 다')).toBe('- 가\n  - 나\n  - [ ] ‸\n- 다');
});

test('표, 코드, 속성은 깨지 않고 그 아래에 넣고, 콜아웃 안에서는 콜아웃에 넣는다', () => {
  expect(task('| 가 |\n| --- |\n| 나‸ |\n\n끝')).toBe('| 가 |\n| --- |\n| 나 |\n\n- [ ] ‸\n\n끝');
  expect(task('```\n가‸\n```\n끝')).toBe('```\n가\n```\n- [ ] ‸\n\n끝');
  expect(task('---\n태그: 가‸\n---\n\n끝')).toBe('---\n태그: 가\n---\n- [ ] ‸\n\n끝');
  expect(task('> [!note] 제목\n> 글‸\n> 끝')).toBe('> [!note] 제목\n> 글\n> - [ ] ‸\n>\n> 끝');
});

test('고른 줄들을 할 일로 바꾼다', () => {
  const state = open('‸우유\n\n- 빵\n- [x] 물\n2. 쌀\n‸끝');
  expect(state.update(addTask(state, state.selection.main.head)).state.doc.toString()).toBe('- [ ] 우유\n\n- [ ] 빵\n- [x] 물\n2. [ ] 쌀\n끝');
});

const files = new FileIndex(['회사/홈.md', '회사/인사/채용.md', '회사/인사/채용 절차.md', '회사/인사/2026 채용 계획.md', '회사/총무/채용.md', '회사/총무/비품.md', '회사/그림/채용 표.png', '회사/나쁜#이름.md']);
const names = (query: string, embed = false, source = '회사/인사/온보딩.md') =>
  suggest(query, embed, { source, files, top: '회사/' }).map(({ link, isNew }) => (isNew ? `+${link}` : link));

test('이름이 맞는 문서와 같은 폴더의 문서를 먼저 보여 준다', () => {
  expect(names('채용')).toEqual(['채용', '회사/총무/채용', '채용 절차', '2026 채용 계획']);
  expect(names('채용', false, '회사/총무/비품.md').slice(0, 2)).toEqual(['채용', '회사/인사/채용']);
  expect(names('계획 채용')).toEqual(['2026 채용 계획', '+계획 채용']);
  expect(names('총무 비')).toEqual(['비품', '+총무 비']);
  expect(names('')).toHaveLength(6);
  expect(names('채용 표', true)).toEqual(['채용 표.png']);
});

test('없는 이름이면 새 문서로 잇게 하고, 문서 이름이 될 수 없으면 권하지 않는다', () => {
  expect(names('휴가')).toEqual(['+휴가']);
  expect(names('휴가?')).toEqual([]);
  expect(names('밖/휴가')).toEqual([]);
});

test('한글을 조합하는 동안에도 찾던 문서가 남는다', () => {
  for (const typing of ['ㅊ', '채', '챙', '채요', '채용']) expect(names(typing)).toContain('채용');
  expect(keystrokes('하교').startsWith(keystrokes('학'))).toBe(true);
  expect(keystrokes('과일').startsWith(keystrokes('고'))).toBe(true);
  expect(keystrokes('회의'.normalize('NFD'))).toBe(keystrokes('회의'));
});

test('고르면 링크를 닫고 뒤에 커서를 두며, 있던 링크의 별명은 남긴다', () => {
  const pick = (marked: string) => {
    const state = open(marked);
    const pos = state.selection.main.head;
    return show(state, completeLink(state, marked.lastIndexOf('[[', pos) + 2, pos, '새 문서'));
  };
  expect(pick('[[채‸]] 뒤')).toBe('[[새 문서]]‸ 뒤');
  expect(pick('[[채‸ 뒤 [[다른]]')).toBe('[[새 문서]]‸ 뒤 [[다른]]');
  expect(pick('[[채‸용|별명]] 뒤')).toBe('[[새 문서|별명]]‸ 뒤');
  expect(pick('[[‸]')).toBe('[[새 문서]]‸');
});
