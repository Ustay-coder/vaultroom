import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { findRange, type TextRange } from '../src/shared/range.ts';
import { rejoin } from '../src/shared/rejoin.ts';

const copy = (from: Y.Doc) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(from));
  return doc;
};
const textOf = (doc: Y.Doc) => doc.getText('md');
function change(doc: Y.Doc, from: string, to: string) {
  const at = textOf(doc).toString().indexOf(from);
  textOf(doc).delete(at, from.length);
  textOf(doc).insert(at, to);
}

/** 끊긴 화면과 서버를 맞춘 뒤, 화면이 보낸 것을 받은 서버도 같은 글인지 본다. */
function meet(client: Y.Doc, server: Y.Doc) {
  const clashes = rejoin(client, Y.encodeStateAsUpdate(server), null);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)));
  const result = textOf(server).toString();
  expect(textOf(client).toString()).toBe(result);
  const read = (range: TextRange | null) => {
    const at = range && findRange(server, range);
    return at && result.slice(at.from, at.to);
  };
  return { result, clashes: clashes.map(({ web, outside }) => ({ web: read(web), outside: read(outside) })) };
}

function start(text: string) {
  const server = new Y.Doc();
  textOf(server).insert(0, text);
  return { server, client: copy(server) };
}

test('끊긴 동안 양쪽이 같은 낱말을 고쳤으면 두 줄로 남기고 자리를 알려 준다', () => {
  const { server, client } = start('# 회의\n\n회의는 월요일\n끝\n');
  change(client, '월요일', '화요일');
  change(client, '끝', '끝 (화면)');
  change(server, '월요일', '수요일');
  change(server, '# 회의', '# 주간 회의');
  expect(meet(client, server)).toEqual({
    result: '# 주간 회의\n\n회의는 수요일\n회의는 화요일\n끝 (화면)\n',
    clashes: [{ web: '회의는 수요일', outside: '회의는 화요일' }],
  });
});

test('같은 빈자리에 각자 쓴 글은 줄을 나누고 겹친 것으로 보지 않는다', () => {
  const { server, client } = start('제목\n');
  textOf(client).insert(3, '화면 글');
  textOf(server).insert(3, '서버 글');
  expect(meet(client, server)).toEqual({ result: '제목\n서버 글\n화면 글', clashes: [] });
});

test('끊기기 직전에 보낸 글이 일부만 닿았어도 두 번 남지 않는다', () => {
  const { server, client } = start('회의는 \n');
  textOf(client).insert(4, '화');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
  textOf(client).insert(5, '요일');
  textOf(client).delete(0, 1);
  expect(meet(client, server)).toEqual({ result: '의는 화요일\n', clashes: [] });

  // 지운 것이 닿았는지도 구분한다.
  change(client, '화요일', '월');
  Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
  change(client, '월', '금');
  expect(meet(client, server)).toEqual({ result: '의는 금\n', clashes: [] });
});

test('한쪽만 고쳤으면 그대로 따른다', () => {
  const one = start('가 나 다');
  change(one.client, '나', '라');
  expect(meet(one.client, one.server)).toEqual({ result: '가 라 다', clashes: [] });
  const two = start('가 나 다');
  change(two.server, '나', '라');
  expect(meet(two.client, two.server)).toEqual({ result: '가 라 다', clashes: [] });
});

test('무작위로 고쳐도 새로 쓴 글을 잃지 않고, 일부가 먼저 닿아도 그대로다', () => {
  let seed = 11;
  const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pick = (from: string[]) => from[rand(from.length)]!;
  const edit = (doc: Y.Doc, letters: string[]) => {
    const text = textOf(doc);
    const at = rand(text.length + 1);
    text.delete(at, Math.min(rand(4), text.length - at));
    text.insert(at, Array.from({ length: rand(4) }, () => pick(letters)).join(''));
  };
  for (let i = 0; i < 1500; i++) {
    const { server, client } = start(Array.from({ length: rand(20) }, () => pick(['가', '나', ' ', '\n'])).join(''));
    edit(client, ['a', 'b', ' ', '\n']);
    if (rand(2)) Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    edit(client, ['a', 'b', ' ', '\n']);
    if (rand(4)) {
      edit(server, ['x', 'y', ' ', '\n']);
      edit(server, ['x', 'y', ' ', '\n']);
      const [mine, theirs] = [textOf(client).toString(), textOf(server).toString()];
      const count = (whole: string, letter: string) => whole.split(letter).length - 1;
      const { result } = meet(client, server);
      for (const letter of ['x', 'y']) expect(count(result, letter), JSON.stringify({ mine, theirs, result })).toBeGreaterThanOrEqual(count(theirs, letter));
    } else {
      const mine = textOf(client).toString();
      expect(meet(client, server)).toEqual({ result: mine, clashes: [] });
    }
  }
});
