import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { hunksBetween, mergeRemote } from '../src/shared/merge.ts';
import { isDocPath } from '../src/shared/path.ts';

function merge(base: string, web: string, remote: string) {
  const text = new Y.Doc().getText('md');
  text.insert(0, web);
  const conflicted = mergeRemote(text, base, remote);
  return { result: text.toString(), conflicted };
}

test('서로 다른 줄의 수정은 모두 남고 충돌로 보지 않는다', () => {
  const base = '# 회의록\n\n[[채용 계획|계획]] 참고\n\n- 하나\n- 둘\n';
  const { result, conflicted } = merge(base, base.replace('하나', '하나 (웹)'), base.replace('참고', '참고 바람'));
  expect(result).toBe('# 회의록\n\n[[채용 계획|계획]] 참고 바람\n\n- 하나 (웹)\n- 둘\n');
  expect(conflicted).toBe(false);
});

test('같은 단어를 다르게 고치면 둘 다 남기고 충돌을 알린다', () => {
  const { result, conflicted } = merge('회의는 월요일이다', '회의는 화요일이다', '회의는 수요일이다');
  expect(result).toBe('회의는 화요일이다수요일이다');
  expect(conflicted).toBe(true);
});

test('양쪽이 똑같이 고친 내용은 한 번만 남는다', () => {
  expect(merge('가 나 다', '가 새글 다 웹', '가 새글 다')).toEqual({ result: '가 새글 다 웹', conflicted: false });
});

test('저장소에서 지운 문단 안에 웹에서 쓴 글은 살아남는다', () => {
  const { result, conflicted } = merge('앞\n지울 문단\n뒤', '앞\n지울 중요 문단\n뒤', '앞\n뒤');
  expect(result).toContain('중요');
  expect(conflicted).toBe(true);
});

test('무작위 수정에서도 새로 쓴 글자를 잃지 않고, 이모지가 깨지지 않는다', () => {
  let seed = 7;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const alphabet = ['가', '나', 'a', '\n', ' ', '😀', '😁', '👍', '[', ']'];
  const word = (n: number) => Array.from({ length: rand(n) }, () => alphabet[rand(alphabet.length)]).join('');
  const edit = (s: string) => {
    const chars = [...s];
    chars.splice(rand(chars.length + 1), rand(4), ...word(5));
    return chars.join('');
  };
  for (let i = 0; i < 5000; i++) {
    const base = word(30);
    const web = edit(edit(base));
    const remote = edit(edit(base));
    expect(merge(base, base, remote).result).toBe(remote);
    expect(merge(base, web, base).result).toBe(web);
    const both = merge(base, web, remote).result;
    const detail = JSON.stringify({ base, web, remote, both });
    expect(both.isWellFormed(), detail).toBe(true);
    // 저장소에서 새로 쓴 글은 이어진 채로, 웹에서 새로 쓴 글은 순서대로 남는다.
    for (const h of hunksBetween(base, remote)) expect(both, detail).toContain(h.insert);
    for (const h of hunksBetween(base, web)) expect(isSubsequence(h.insert, both), detail).toBe(true);
  }
});

function isSubsequence(part: string, whole: string) {
  let at = 0;
  for (const ch of part) {
    at = whole.indexOf(ch, at) + 1;
    if (at === 0) return false;
  }
  return true;
}

test('큰 문서도 빠르게 합친다', () => {
  const line = (i: number) => `- 항목 ${i} [[문서 ${i}]] 설명${i}\n`;
  const base = Array.from({ length: 12_000 }, (_, i) => line(i)).join('');
  const started = performance.now();
  const { result, conflicted } = merge(base, base.replace('설명100\n', '웹\n'), base.replace('설명11000\n', '원격\n'));
  expect(result).toBe(base.replace('설명100\n', '웹\n').replace('설명11000\n', '원격\n'));
  expect(conflicted).toBe(false);
  expect(performance.now() - started).toBeLessThan(3000);
});

test('볼트의 마크다운 문서만 연다', () => {
  expect(['회의록.md', '인사/2026 채용 계획.md'].every(isDocPath)).toBe(true);
  expect(['../a.md', '/a.md', 'a//b.md', '.obsidian/a.md', '.github/a.md', 'a.yml', 'a\\b.md', ''].some(isDocPath)).toBe(false);
});
