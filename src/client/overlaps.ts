import { StateEffect, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import type * as Y from 'yjs';
import type { Command, Keep, Overlap, OverlapSide } from '../shared/protocol.ts';
import { findRange } from '../shared/range.ts';

/** 겹친 곳의 한쪽 글. 그 부분을 지운 쪽은 place가 null이다. */
interface Side {
  who: string;
  place: { from: number; to: number } | null;
}

interface Shown {
  id: string;
  web: Side;
  outside: Side;
}

const setShown = StateEffect.define<Shown[]>();
const SIDES = ['web', 'outside'] as const;

const shownField = StateField.define<Shown[]>({
  create: () => [],
  update(shown, tr) {
    for (const effect of tr.effects) if (effect.is(setShown)) return effect.value;
    if (!tr.docChanged || !shown.length) return shown;
    const move = ({ who, place }: Side): Side => ({
      who,
      place: place && { from: tr.changes.mapPos(place.from, 1), to: tr.changes.mapPos(place.to, -1) },
    });
    // 한쪽 글을 다 지웠으면 정리한 것이다. 서버도 똑같이 보고 목록에서 뺀다.
    return shown
      .map(({ id, web, outside }) => ({ id, web: move(web), outside: move(outside) }))
      .filter(({ web, outside }) => [web, outside].every(({ place }) => !place || place.from < place.to));
  },
  provide: (self) =>
    EditorView.decorations.compute([self], (state) => {
      const found: Range<Decoration>[] = [];
      for (const overlap of state.field(self)) {
        for (const side of SIDES) {
          const { who, place } = overlap[side];
          if (!place) continue;
          for (let at = place.from; at <= place.to; at = state.doc.lineAt(at).to + 1) {
            const { from } = state.doc.lineAt(at);
            found.push(Decoration.line({ class: `vr-overlap vr-${side}`, attributes: at === place.from ? { 'data-who': who } : {} }).range(from));
          }
        }
      }
      return Decoration.set(found, true);
    }),
});

/** 서버가 알려 준 겹친 곳을 본문에 표시한다. 문서와 편집기의 내용이 같을 때 불러야 한다. */
export function showOverlaps(view: EditorView, doc: Y.Doc, overlaps: Overlap[]) {
  const sideOf = ({ names, range }: OverlapSide, where: string): Side | null => {
    const place = range && findRange(doc, range);
    return range && !place ? null : { who: names.length ? `${names.join(', ')} (${where})` : where, place };
  };
  const shown = overlaps.flatMap(({ id, web, outside, offline }) => {
    const sides = { web: sideOf(web, offline ? '그사이 고침' : '웹에서 고침'), outside: sideOf(outside, offline ? '연결이 끊긴 동안 고침' : '밖에서 고침') };
    return sides.web && sides.outside ? [{ id, web: sides.web, outside: sides.outside }] : [];
  });
  if (shown.length || view.state.field(shownField).length) view.dispatch({ effects: setShown.of(shown) });
}

/** 겹친 줄을 칠하고, 본문 위에서 어느 글을 남길지 고르게 한다. */
export function overlapMarks(send: (command: Command) => void): Extension {
  return [
    shownField,
    EditorView.updateListener.of((update) => {
      const shown = update.state.field(shownField);
      if (shown !== update.startState.field(shownField)) renderList(update.view, shown, send);
    }),
  ];
}

const items = new Map<string, HTMLElement>();

function renderList(view: EditorView, shown: Shown[], send: (command: Command) => void) {
  const section = document.querySelector<HTMLElement>('#overlaps')!;
  section.hidden = !shown.length;
  const title = shown.length ? `같은 곳을 다르게 고친 글이 ${shown.length}곳 있어 두 글을 모두 남겼습니다. 어느 글을 남길지 골라 주세요.` : '';
  const notice = section.querySelector('p')!;
  if (notice.textContent !== title) notice.textContent = title;

  for (const [id, item] of items) {
    if (shown.some((each) => each.id === id)) continue;
    item.remove();
    items.delete(id);
  }
  for (const overlap of shown) {
    let item = items.get(overlap.id);
    if (!item) {
      item = newItem(view, overlap.id, send);
      items.set(overlap.id, item);
      section.querySelector('ul')!.append(item);
    }
    for (const side of SIDES) fill(item.querySelector<HTMLElement>(`.vr-${side}`)!, overlap[side], view.state);
  }
}

function newItem(view: EditorView, id: string, send: (command: Command) => void) {
  const item = document.createElement('li');
  const button = (label: string, run: () => void) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.onclick = run;
    return element;
  };
  const settle = (keep: Keep) => () => send(`settle:${keep}:${id}`);
  for (const side of SIDES) {
    const box = document.createElement('div');
    box.className = `side vr-${side}`;
    box.append(document.createElement('small'), document.createElement('pre'), button('', settle(side)));
    item.append(box);
  }
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(
    button('본문에서 보기', () => {
      const overlap = view.state.field(shownField).find((each) => each.id === id);
      const place = overlap?.web.place ?? overlap?.outside.place;
      if (place) view.dispatch({ effects: EditorView.scrollIntoView(place.from, { y: 'center' }) });
    }),
    button('둘 다 남기기', settle('both')),
  );
  item.append(actions);
  return item;
}

function fill(box: HTMLElement, { who, place }: Side, state: EditorState) {
  const texts = [who, place ? state.sliceDoc(place.from, place.to) : '이 부분을 지웠습니다.', place ? '이 글만 남기기' : '지우기'];
  [...box.children].forEach((element, i) => {
    if (element.textContent !== texts[i]) element.textContent = texts[i]!;
  });
  box.classList.toggle('gone', !place);
}
