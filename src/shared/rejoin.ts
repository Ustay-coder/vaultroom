import * as Y from 'yjs';
import { hunksBetween, mergeRemote, type Clash } from './merge.ts';
import { findRange, rangeAt, type TextRange } from './range.ts';

const KEY = 'md';

/**
 * 끊긴 동안 양쪽에서 따로 고친 문서를 다시 맞춘다. server는 서버의 문서 전체다.
 * Yjs만으로 합치면 같은 낱말을 고친 글자가 붙으므로, 저장소의 변경을 합칠 때와 같은 방법으로 줄을 나눈다.
 * 겹친 자리의 web은 그사이 다른 사람이 쓴 글, outside는 이 화면에서 끊긴 채 쓴 글이다.
 */
export function rejoin(doc: Y.Doc, server: Uint8Array, origin: unknown): Clash[] {
  const theirs = docOf(server);
  const mine = docOf(Y.encodeStateAsUpdate(doc));
  const text = doc.getText(KEY);
  // 받은 글을 넣는 것과 고치는 것을 한 트랜잭션에 묶으면 Yjs가 위치를 잘못 찾는다. 이어서 하면 화면에는 한 번에 바뀐다.
  Y.applyUpdate(doc, server, origin);
  const base = commonText(text, mine, theirs);
  const merged = theirs.getText(KEY);
  const clashes = mergeRemote(merged, base, mine.getText(KEY).toString());
  doc.transact(() => {
    for (const hunk of hunksBetween(text.toString(), merged.toString()).toReversed()) {
      text.delete(hunk.start, hunk.end - hunk.start);
      text.insert(hunk.start, hunk.insert);
    }
  }, origin);
  const move = (range: TextRange | null) => {
    const at = range && findRange(theirs, range);
    return at && rangeAt(text, at.from, at.to);
  };
  return clashes.map(({ web, outside }) => ({ web: move(web), outside: move(outside) }));
}

function docOf(update: Uint8Array) {
  const doc = new Y.Doc();
  doc.getText(KEY);
  Y.applyUpdate(doc, update);
  return doc;
}

/**
 * 끊기기 전에 양쪽이 함께 가지고 있던 글. 보낸 글이 서버에 닿았는지 몰라도 두 문서만으로 알 수 있다.
 * all은 두 문서를 합친 것이라 양쪽의 글자가 지운 것까지 순서대로 들어 있다.
 */
function commonText(all: Y.Text, a: Y.Doc, b: Y.Doc): string {
  let out = '';
  for (let item = all._start; item; item = item.right) {
    const { client, clock } = item.id;
    // 한쪽만 아는 글자는 끊긴 뒤에 쓴 것이다.
    const known = Math.min(item.length, Y.getState(a.store, client) - clock, Y.getState(b.store, client) - clock);
    for (let at = 0; at < known; ) {
      const parts = [a, b].map(({ store }) => {
        const part = Y.getItem(store, Y.createID(client, clock + at));
        const from = clock + at - part.id.clock;
        return { left: part.length - from, text: part instanceof Y.Item && part.content instanceof Y.ContentString ? part.content.str.slice(from) : null };
      });
      const length = Math.min(known - at, ...parts.map(({ left }) => left));
      // 한쪽에서만 지웠으면 끊긴 뒤에 지운 것이다.
      out += parts.find((part) => part.text !== null)?.text?.slice(0, length) ?? '';
      at += length;
    }
  }
  return out;
}
