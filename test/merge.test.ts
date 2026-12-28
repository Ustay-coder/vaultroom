import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { mergeRemote } from '../src/shared/merge.ts';
import { isDocPath } from '../src/shared/path.ts';
import { findRange, type TextRange } from '../src/shared/range.ts';

function merge(base: string, web: string, remote: string) {
  const text = new Y.Doc().getText('md');
  text.insert(0, web);
  const read = (range: TextRange | null) => {
    if (!range) return null;
    const { from, to } = findRange(text.doc!, range)!;
    return text.toString().slice(from, to);
  };
  const clashes = mergeRemote(text, base, remote).map((clash) => ({ web: read(clash.web), outside: read(clash.outside) }));
  return { result: text.toString(), clashes };
}

test('서로 다른 줄의 수정은 모두 남고 충돌로 보지 않는다', () => {
  const base = '# 회의록\n\n[[채용 계획|계획]] 참고\n\n- 하나\n- 둘\n';
  const { result, clashes } = merge(base, base.replace('하나', '하나 (웹)'), base.replace('참고', '참고 바람'));
  expect(result).toBe('# 회의록\n\n[[채용 계획|계획]] 참고 바람\n\n- 하나 (웹)\n- 둘\n');
  expect(clashes).toEqual([]);
});

test('같은 단어를 다르게 고치면 글을 붙이지 않고 두 줄로 남기고, 겹친 자리마다 알린다', () => {
  const base = '# 계획\n\n- 출시일: 3월 10일\n- 책임자: 박서연\n\n끝은 월요일';
  const web = base.replace('10일', '24일').replace('월요일', '화요일');
  const { result, clashes } = merge(base, web, base.replace('10일', '17일').replace('박서연', '이도윤').replace('월요일', '수요일'));
  expect(result).toBe('# 계획\n\n- 출시일: 3월 24일\n- 출시일: 3월 17일\n- 책임자: 이도윤\n\n끝은 화요일\n끝은 수요일');
  expect(clashes).toEqual([
    { web: '- 출시일: 3월 24일', outside: '- 출시일: 3월 17일' },
    { web: '끝은 화요일', outside: '끝은 수요일' },
  ]);
});

test('같은 줄이라도 다른 낱말을 고쳤으면 한 줄로 합친다', () => {
  expect(merge('김민수 1월 5일 예정', '김민수 1월 8일 예정', '이도윤 1월 5일 예정')).toEqual({ result: '이도윤 1월 8일 예정', clashes: [] });
});

test('고치던 줄의 앞뒤나 빈자리에 줄을 넣은 것은 겹친 것이 아니다', () => {
  expect(merge('- 하나\n- 둘\n', '- 하나 지안\n- 둘\n', '- 앞\n- 하나\n- 뒤\n- 둘\n')).toEqual({ result: '- 앞\n- 하나 지안\n- 뒤\n- 둘\n', clashes: [] });
  for (const end of ['', '\n']) {
    const { result, clashes } = merge(`가${end}`, `가\n웹${end}`, `가\n밖${end}`);
    expect(result).toBe(`가\n웹\n밖${end}`);
    expect(clashes).toEqual([]);
  }
  expect(merge('', '웹 글', '밖 글')).toEqual({ result: '웹 글\n밖 글', clashes: [] });
});

test('한쪽이 지운 줄을 다른 쪽이 고쳤으면 고친 글을 남기고 알린다', () => {
  expect(merge('앞\n줄\n뒤', '앞\n뒤', '앞\n줄 고침\n뒤')).toEqual({ result: '앞\n줄 고침\n뒤', clashes: [{ web: null, outside: '줄 고침' }] });
  expect(merge('앞\n줄', '앞\n줄 고침', '앞')).toEqual({ result: '앞\n줄 고침', clashes: [{ web: '줄 고침', outside: null }] });
});

test('겹친 줄 바로 뒤부터 끝까지 저장소에서 지워도 두 글이 남는다', () => {
  expect(merge('가\n나\n다\n라', '가\n나 웹\n다 웹\n라', '가\n나 밖').result).toBe('가\n나 웹\n다 웹\n라\n나 밖');
});

test('양쪽이 똑같이 고친 내용은 한 번만 남는다', () => {
  expect(merge('가 나 다', '가 새글 다 웹', '가 새글 다')).toEqual({ result: '가 새글 다 웹', clashes: [] });
});

test('저장소에서 지운 문단 안에 웹에서 쓴 글은 살아남는다', () => {
  const { result, clashes } = merge('앞\n지울 문단\n뒤', '앞\n지울 중요 문단\n뒤', '앞\n뒤');
  expect(result).toBe('앞\n지울 중요 문단\n뒤');
  expect(clashes).toEqual([{ web: '지울 중요 문단', outside: null }]);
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
    const { result: both, clashes } = merge(base, web, remote);
    const detail = JSON.stringify({ base, web, remote, both });
    expect(both.isWellFormed(), detail).toBe(true);
    // 겹친 자리는 양쪽의 줄을 그대로 가리킨다.
    for (const clash of clashes) {
      if (clash.web !== null) expect(`\n${web}\n`, detail).toContain(`\n${clash.web}\n`);
      if (clash.outside !== null) expect(`\n${remote}\n`, detail).toContain(`\n${clash.outside}\n`);
    }
    // 어느 쪽이든 새로 쓴 글자는 결과에 그만큼 있다. 글을 빈칸으로 바꾼 것은 지운 것으로 본다.
    for (const ch of alphabet.filter((each) => each.trim())) {
      const count = (whole: string) => whole.split(ch).length - 1;
      expect(count(both), detail).toBeGreaterThanOrEqual(Math.max(count(web), count(remote)) - count(base));
    }
  }
});

test('큰 문서도 빠르게 합친다', () => {
  const line = (i: number) => `- 항목 ${i} [[문서 ${i}]] 설명${i}\n`;
  const base = Array.from({ length: 12_000 }, (_, i) => line(i)).join('');
  const started = performance.now();
  const { result, clashes } = merge(base, base.replace('설명100\n', '웹\n'), base.replace('설명11000\n', '원격\n'));
  expect(result).toBe(base.replace('설명100\n', '웹\n').replace('설명11000\n', '원격\n'));
  expect(clashes).toEqual([]);
  expect(performance.now() - started).toBeLessThan(3000);
});

test('볼트의 마크다운 문서만 연다', () => {
  expect(['회의록.md', '인사/2026 채용 계획.md'].every(isDocPath)).toBe(true);
  expect(['../a.md', '/a.md', 'a//b.md', '.obsidian/a.md', '.github/a.md', 'a.yml', 'a\\b.md', ''].some(isDocPath)).toBe(false);
});
