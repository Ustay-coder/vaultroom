import { startCompletion } from '@codemirror/autocomplete';
import { EditorView, tooltips } from '@codemirror/view';
import { addTask } from './tasks.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 본문에서 넣을 자리. 본문을 누른 적이 없으면 커서는 맨 앞에 있을 뿐, 자리를 고른 것이 아니라서 문서 끝을 준다. */
export function trackPlace(view: EditorView): () => number {
  let placed = view.hasFocus;
  view.contentDOM.addEventListener('focusin', () => (placed = true), { once: true });
  return () => (placed ? view.state.selection.main.head : view.state.doc.length);
}

const EDGE = 8;
const barHeight = () => $('header').offsetHeight + $('#insert').offsetHeight;

/** 커서와 문서 후보가 위에 붙어 있는 단추 줄이나 휴대폰의 화면 자판에 가리지 않게 한다. */
export const belowToolbar = [
  EditorView.scrollMargins.of(() => ({ top: barHeight() })),
  tooltips({
    tooltipSpace: () => {
      const { offsetTop, height } = window.visualViewport ?? { offsetTop: 0, height: window.innerHeight };
      return { top: Math.max(offsetTop, barHeight()), bottom: offsetTop + height, left: EDGE, right: document.documentElement.clientWidth - EDGE };
    },
  }),
];

/** 본문 위에서 할 일과 링크를 넣는 단추. */
export function setupInsert(view: EditorView, place: () => number) {
  const bar = $('#insert');
  bar.hidden = false;
  // 누르는 동안 본문의 초점과 휴대폰의 화면 자판이 사라지지 않게 한다.
  bar.addEventListener('mousedown', (event) => event.preventDefault());
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty('--header', `${entry!.borderBoxSize[0]!.blockSize}px`);
  }).observe($('header'));

  $('#add-task').onclick = () => {
    view.dispatch(addTask(view.state, place()));
    view.focus();
  };
  $('#add-link').onclick = () => {
    const { state } = view;
    const at = place();
    const { main } = state.selection;
    const picked = at === main.head ? state.sliceDoc(main.from, main.to) : '';
    // 고른 글은 찾을 이름으로 쓴다. 여러 줄이나 이미 링크인 글은 이름이 될 수 없다.
    const name = /[[\]|#^\n]/.test(picked) ? '' : picked;
    const from = name ? main.from : at;
    view.dispatch({
      changes: { from, to: from + name.length, insert: `[[${name}]]` },
      selection: { anchor: from + 2 + name.length },
      scrollIntoView: true,
      userEvent: 'input',
    });
    view.focus();
    startCompletion(view);
  };
}
