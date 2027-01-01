import { afterEach, expect, test, vi } from 'vitest';
import { ago } from '../src/shared/time.ts';
import { GitHubDoc } from '../src/worker/github.ts';

afterEach(() => vi.restoreAllMocks());

const commit = (sha: string, message: string, name: string, date: string) => ({
  sha,
  parents: [{ sha: `${sha}^` }],
  commit: { message, author: { name, date } },
});

/** 경로와 시작 커밋마다 돌려줄 기록을 정한다. */
function historyOf(path: string, pages: Record<string, object[]>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const { searchParams } = new URL(String(url));
    return Response.json(pages[`${searchParams.get('sha')}:${searchParams.get('path')}`] ?? []);
  });
  return new GitHubDoc({ api: 'https://api.test', git: '', token: 't', repo: 'o/r', branch: 'main' }, path).lastEdit();
}

test('웹에서 저장한 커밋은 편집한 사람을, 밖에서 올린 커밋은 작성자를 보여 준다', async () => {
  const at = Date.parse('2026-12-24T01:00:00Z');
  const web = commit('a', '글.md 수정\n\n편집: 지안, 정리봇 (지안의 에이전트)\n\nVaultroom-Save: 1', '토큰 주인', '2026-12-24T01:00:00Z');
  expect(await historyOf('글.md', { 'main:글.md': [web] })).toEqual({ names: ['지안', '정리봇 (지안의 에이전트)'], at });
  const outside = commit('b', 'vault backup\n\n편집: 아무나', '민수', '2026-12-24T01:00:00Z');
  expect(await historyOf('글.md', { 'main:글.md': [outside, web] })).toEqual({ names: ['민수'], at });
});

test('이름을 바꾼 커밋과 따라온 링크 수정은 건너뛰고 옛 경로의 기록을 찾는다', async () => {
  const move = (sha: string, what: string) => commit(sha, `${what}로 변경\n\n링크를 고친 문서: 1개\n편집: 하늘`, '토큰 주인', '2026-12-25T01:00:00Z');
  const edit = commit('d', '팀/글.md 수정\n\n편집: 지안\n\nVaultroom-Save: 1', '토큰 주인', '2026-12-20T01:00:00Z');
  const pages = {
    'main:조직/새 글.md': [move('a', '다른 글.md 이름을 딴 글.md'), move('b', '조직/글.md 이름을 조직/새 글.md')],
    'b^:조직/글.md': [move('c', '팀 폴더 이름을 조직')],
    'c^:팀/글.md': [edit],
  };
  expect(await historyOf('조직/새 글.md', pages)).toEqual({ names: ['지안'], at: Date.parse('2026-12-20T01:00:00Z') });
  // 옛 기록이 없으면 이름을 바꾼 사람이라도 보여 준다.
  expect(await historyOf('조직/새 글.md', { ...pages, 'c^:팀/글.md': [] })).toMatchObject({ names: ['하늘'] });
  expect(await historyOf('없는 글.md', {})).toBeNull();
});

test('되살린 문서는 지우기 전에 고친 사람을 보여 준다', async () => {
  const by = (sha: string, what: string) => commit(sha, `글.md ${what}\n\n편집: 하늘`, '토큰 주인', '2026-12-25T01:00:00Z');
  const edit = commit('c', '글.md 수정\n\n편집: 지안\n\nVaultroom-Save: 1', '토큰 주인', '2026-12-20T01:00:00Z');
  expect(await historyOf('글.md', { 'main:글.md': [by('a', '되살림'), by('b', '삭제'), edit] })).toEqual({ names: ['지안'], at: Date.parse('2026-12-20T01:00:00Z') });
});

test('시각은 가까우면 지난 시간으로, 멀면 날짜로 적는다', () => {
  const now = new Date(2026, 11, 27, 15, 0).getTime();
  const text = (...date: [number, number, number, number, number]) => ago(new Date(...date).getTime(), now);
  expect(ago(now + 5000, now)).toBe('방금');
  expect(text(2026, 11, 27, 14, 48)).toBe('12분 전');
  expect(text(2026, 11, 27, 9, 5)).toBe('오늘 오전 9:05');
  expect(text(2026, 11, 26, 23, 59)).toBe('12월 26일 오후 11:59');
  expect(text(2025, 11, 26, 23, 59)).toBe('2025년 12월 26일 오후 11:59');
});
