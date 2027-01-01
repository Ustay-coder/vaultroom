import { EditorSelection } from '@codemirror/state';
import { runScopeHandlers, WidgetType, type EditorView } from '@codemirror/view';
import { addColumn, addRow, cellText, parseTable, removeColumn, removeRow, setCell, type Change, type Table } from '../shared/table.ts';
import { renderInline, setFocused, type LinkActions } from './inline.ts';
import { smallButton } from './button.ts';

/** 화면의 표가 지금 어떤 원문을 그린 것인지 기억한다. */
const shown = new WeakMap<HTMLElement, TableWidget>();

type CellBox = HTMLElement & { raw?: string };

/** 원문 표를 그려 보여 주고, 칸을 누르면 그 자리에서 고치게 한다. */
export class TableWidget extends WidgetType {
  readonly table: Table;
  constructor(
    text: string,
    readonly version: number,
    readonly actions: LinkActions,
  ) {
    super();
    this.table = parseTable(text);
  }
  override eq(other: TableWidget) {
    return other.table.text === this.table.text && other.version === this.version;
  }
  override get estimatedHeight() {
    return this.table.rows.length * 42 + 48;
  }
  override ignoreEvent() {
    return true;
  }

  toDOM(view: EditorView) {
    const root = document.createElement('div');
    root.className = 'vr-table';
    const scroll = document.createElement('div');
    scroll.className = 'vr-table-scroll';
    const table = document.createElement('table');
    table.append(document.createElement('thead'), document.createElement('tbody'));
    scroll.append(table);
    const tools = document.createElement('div');
    tools.className = 'vr-table-tools';
    root.append(scroll, tools);
    shown.set(root, this);
    this.render(root, view);
    listen(root, view);
    return root;
  }

  override updateDOM(root: HTMLElement, view: EditorView, before: TableWidget) {
    if (!shown.has(root)) return false;
    shown.set(root, this);
    // 열 수가 달라지면 고치던 칸이 어디로 갔는지 알 수 없어 새로 그린다.
    if (before.table.align.length !== this.table.align.length) root.querySelectorAll('tr').forEach((row) => row.remove());
    else alignRows(root, before.table, this.table);
    this.render(root, view, before.version !== this.version);
    view.requestMeasure();
    return true;
  }

  private render(root: HTMLElement, view: EditorView, all = false) {
    const { table } = this;
    const [head, body] = [root.querySelector('thead')!, root.querySelector('tbody')!];
    for (let r = head.rows.length + body.rows.length; r < table.rows.length; r++) (r ? body : head).append(newRow(r === 0, table.align.length));
    while (body.rows.length > table.rows.length - 1) body.rows[body.rows.length - 1]!.remove();
    table.rows.forEach((row, r) => {
      for (let c = 0; c < table.align.length; c++) {
        const box = boxAt(root, r, c)!;
        const cell = row.cells[c];
        const raw = cell ? table.text.slice(cell.from, cell.to) : '';
        box.parentElement!.style.textAlign = table.align[c] ?? '';
        const input = box.querySelector('textarea');
        if (input) {
          input.setAttribute('aria-label', labelOf(table, r, c));
          sync(input, cellText(table, r, c));
        } else if (all || box.raw !== raw) {
          box.replaceChildren(renderInline(raw.replaceAll('\\|', '|'), view, this.actions));
          box.setAttribute('aria-label', `${labelOf(table, r, c)}: ${box.textContent || '빈 칸'}`);
        }
        box.raw = raw;
      }
    });
    renderTools(root, view);
  }
}

function newRow(head: boolean, columns: number) {
  const row = document.createElement('tr');
  for (let c = 0; c < columns; c++) {
    const cell = row.appendChild(document.createElement(head ? 'th' : 'td'));
    const box = cell.appendChild(document.createElement('div'));
    box.className = 'vr-cell';
    box.tabIndex = 0;
  }
  return row;
}

/** 다른 사람이 줄을 넣거나 빼도 고치던 칸이 제 줄을 따라가게, 달라진 곳의 줄만 넣고 뺀다. */
function alignRows(root: HTMLElement, before: Table, after: Table) {
  const lines = ({ text, rows }: Table) => rows.map(({ from, to }) => text.slice(from, to));
  const [old, next] = [lines(before), lines(after)];
  const extra = next.length - old.length;
  if (!extra) return;
  let same = 1; // 제목 줄은 늘 그 자리에 있다.
  while (same < Math.min(old.length, next.length) && old[same] === next[same]) same++;
  const body = root.querySelector('tbody')!;
  for (let i = 0; i < extra; i++) body.insertBefore(newRow(false, after.align.length), body.rows[same - 1] ?? null);
  for (let i = 0; i < -extra; i++) body.rows[same - 1]?.remove();
}

const rowsOf = (root: HTMLElement) => [...root.querySelectorAll('tr')];
const boxAt = (root: HTMLElement, row: number, column: number) => rowsOf(root)[row]?.cells[column]?.firstElementChild as CellBox | null | undefined;

function placeOf(root: HTMLElement, node: Element | null) {
  const cell = node?.closest('td, th') as HTMLTableCellElement | null | undefined;
  if (!cell || !root.contains(cell)) return null;
  return { row: rowsOf(root).indexOf(cell.parentElement as HTMLTableRowElement), column: cell.cellIndex };
}

function labelOf(table: Table, row: number, column: number) {
  const name = cellText(table, 0, column) || `${column + 1}번째 칸`;
  return row ? `${name}, ${row}번째 줄` : `${name}, 제목`;
}

/** 칸의 크기는 뒤에 숨긴 같은 글이 정한다. */
const fit = (input: HTMLTextAreaElement) => (input.parentElement!.dataset['value'] = `${input.value}\u200b`);

/** 고치는 칸을 문서에 맞춘다. 방금 쓴 글이면 건드리지 않아 한글 조합과 커서가 그대로 남는다. */
function sync(input: HTMLTextAreaElement, text: string) {
  if (input.value.trim() !== text) {
    const old = input.value;
    const { selectionStart: start, selectionEnd: end } = input;
    let same = 0;
    while (same < old.length && old[same] === text[same]) same++;
    const shift = text.length - old.length;
    const move = (at: number) => (at <= same ? at : Math.max(same, at + shift));
    input.value = text;
    input.setSelectionRange(move(start), move(end));
  }
  fit(input);
}

function dispatch(view: EditorView, root: HTMLElement, changes: Change | Change[] | null, userEvent: string) {
  const base = view.posAtDOM(root);
  const all = changes ? [changes].flat() : [];
  if (!all.length) return false;
  view.dispatch({ changes: all.map(({ from, to, insert }) => ({ from: base + from, to: base + to, insert })), userEvent });
  return true;
}

/** 칸의 글이 끝나는 문서 위치. */
function endOf(root: HTMLElement, view: EditorView, row: number, column: number) {
  const line = shown.get(root)!.table.rows[row]!;
  return view.posAtDOM(root) + (line.cells[column]?.to ?? line.to);
}

/** node가 표의 칸 안이면 그 칸의 글이 끝나는 문서 위치. */
export function cellEnd(view: EditorView, node: EventTarget | null): number | null {
  const root = node instanceof Element ? node.closest<HTMLElement>('.vr-table') : null;
  const place = root && placeOf(root, node as Element);
  return place ? endOf(root, view, place.row, place.column) : null;
}

/** 편집기의 커서도 고치는 칸에 둔다. 단추로 그림을 넣을 때 이 자리를 쓴다. 초점이 옮겨 간 것을 함께 알려야 원문이 펼쳐지지 않는다. */
const follow = (root: HTMLElement, view: EditorView, row: number, column: number) =>
  view.dispatch({ selection: EditorSelection.cursor(endOf(root, view, row, column)), effects: setFocused.of(false) });

function edit(root: HTMLElement, view: EditorView, row: number, column: number, caret: number | 'all' = 'all') {
  const box = boxAt(root, row, column);
  const widget = shown.get(root);
  if (!box || !widget) return false;
  let input = box.querySelector('textarea');
  if (!input) {
    input = document.createElement('textarea');
    input.rows = 1;
    input.setAttribute('aria-label', labelOf(widget.table, row, column));
    input.value = cellText(widget.table, row, column);
    box.removeAttribute('tabindex');
    box.removeAttribute('aria-label');
    box.replaceChildren(input);
    fit(input);
  }
  input.focus();
  if (caret === 'all') input.select();
  else input.setSelectionRange(caret, caret);
  follow(root, view, row, column);
  box.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  renderTools(root, view);
  return true;
}

function stop(root: HTMLElement, view: EditorView, input: HTMLTextAreaElement) {
  const box = input.parentElement as CellBox | null;
  const widget = shown.get(root);
  const place = placeOf(root, input);
  if (!box || !widget || !place) return;
  box.replaceChildren(renderInline((box.raw ?? '').replaceAll('\\|', '|'), view, widget.actions));
  delete box.dataset['value'];
  box.tabIndex = 0;
  box.setAttribute('aria-label', `${labelOf(widget.table, place.row, place.column)}: ${box.textContent || '빈 칸'}`);
  renderTools(root, view);
  view.requestMeasure();
}

/** 표를 떠나 위아래 본문으로 간다. */
function leave(root: HTMLElement, view: EditorView, down: boolean) {
  const from = view.posAtDOM(root);
  const to = from + shown.get(root)!.table.text.length;
  if (!down && from === 0) return;
  // 표가 문서의 끝이면 이어 쓸 줄을 만든다.
  const insert = down && to === view.state.doc.length ? '\n' : '';
  view.dispatch({
    changes: { from: to, insert },
    selection: EditorSelection.cursor(down ? to + 1 : from - 1),
    effects: setFocused.of(true),
    scrollIntoView: true,
    userEvent: 'select',
  });
  view.focus();
}

function insertRow(root: HTMLElement, view: EditorView, after: number, column: number) {
  dispatch(view, root, addRow(shown.get(root)!.table, after), 'input');
  edit(root, view, after + 1, column);
}

function listen(root: HTMLElement, view: EditorView) {
  root.addEventListener('mousedown', (event) => {
    // 초점은 누르기가 끝난 뒤 직접 옮긴다. 고치는 중인 칸 안에서는 브라우저에 맡긴다.
    if (event.target instanceof Element && !event.target.closest('textarea')) event.preventDefault();
  });
  root.addEventListener('click', (event) => {
    const target = event.target as Element;
    const place = placeOf(root, target);
    if (!place || target.closest('textarea')) return;
    const box = boxAt(root, place.row, place.column)!;
    edit(root, view, place.row, place.column, caretAt(box, event) ?? cellText(shown.get(root)!.table, place.row, place.column).length);
  });
  root.addEventListener('focusin', (event) => {
    const place = event.target instanceof Element && event.target.matches('.vr-cell') ? placeOf(root, event.target) : null;
    if (place) edit(root, view, place.row, place.column);
  });
  root.addEventListener('focusout', (event) => {
    // 다른 창으로 갔을 뿐이면 돌아왔을 때 이어 쓸 수 있게 둔다.
    if (event.target instanceof HTMLTextAreaElement && document.hasFocus()) stop(root, view, event.target);
  });
  root.addEventListener('input', (event) => {
    const input = event.target as HTMLTextAreaElement;
    const place = placeOf(root, input);
    if (!place) return;
    fit(input);
    if (dispatch(view, root, setCell(shown.get(root)!.table, place.row, place.column, input.value), 'input.type')) follow(root, view, place.row, place.column);
    else view.requestMeasure();
  });
  root.addEventListener('keydown', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLTextAreaElement)) return;
    // 한글을 조합하는 중의 Enter와 화살표는 조합을 끝내는 키다.
    if (event.isComposing || event.keyCode === 229) return;
    const { row, column } = placeOf(root, input)!;
    const { table } = shown.get(root)!;
    const [rows, columns] = [table.rows.length, table.align.length];
    const { value, selectionStart: start, selectionEnd: end } = input;
    const plain = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    const go = (action: () => unknown) => {
      event.preventDefault();
      action();
    };
    if ((event.ctrlKey || event.metaKey) && !event.altKey && /^Key[ZY]$/.test(event.code)) {
      // 칸마다 따로 되돌리지 않고 문서의 되돌리기를 쓴다.
      go(() => runScopeHandlers(view, event, 'editor'));
    } else if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const next = row * columns + column + (event.shiftKey ? -1 : 1);
      if (next < 0) go(() => leave(root, view, false));
      else if (next < rows * columns) go(() => edit(root, view, Math.floor(next / columns), next % columns));
      else go(() => insertRow(root, view, row, 0));
    } else if (event.key === 'Enter' && plain) {
      go(() => (row + 1 < rows ? edit(root, view, row + 1, column) : insertRow(root, view, row, column)));
    } else if (event.key === 'Escape') {
      go(() => leave(root, view, true));
    } else if (event.key === 'ArrowDown' && plain && !value.slice(end).includes('\n') && onEdge(input, true)) {
      go(() => (row + 1 < rows ? edit(root, view, row + 1, column) : leave(root, view, true)));
    } else if (event.key === 'ArrowUp' && plain && !value.slice(0, start).includes('\n') && onEdge(input, false)) {
      go(() => (row > 0 ? edit(root, view, row - 1, column) : leave(root, view, false)));
    }
  });
}

/** 칸 안에서 여러 줄로 접힌 글이면, 커서가 끝에 닿았을 때만 다른 칸으로 간다. */
function onEdge(input: HTMLTextAreaElement, down: boolean) {
  const oneLine = input.clientHeight < parseFloat(getComputedStyle(input).lineHeight) * 1.9;
  return oneLine || (down ? input.selectionEnd === input.value.length : input.selectionStart === 0);
}

/** 서식이 없는 칸이면 누른 글자 자리에 커서를 둔다. */
function caretAt(box: HTMLElement, { clientX, clientY }: MouseEvent): number | null {
  if (box.childNodes.length !== 1 || box.firstChild!.nodeType !== Node.TEXT_NODE) return null;
  const at = document.caretPositionFromPoint?.(clientX, clientY);
  if (at) return at.offsetNode === box.firstChild ? at.offset : null;
  const range = document.caretRangeFromPoint?.(clientX, clientY);
  return range?.startContainer === box.firstChild ? range!.startOffset : null;
}

/** 줄 추가는 늘 보이고, 나머지는 칸을 고치는 동안에만 보인다. */
function renderTools(root: HTMLElement, view: EditorView) {
  const place = placeOf(root, root.querySelector('textarea'));
  const { table } = shown.get(root)!;
  const tools = root.querySelector('.vr-table-tools')!;
  const state = JSON.stringify([place, table.rows.length, table.align.length]);
  if ((tools as HTMLElement).dataset['state'] === state) return;
  (tools as HTMLElement).dataset['state'] = state;
  const button = (label: string, run: () => void, enabled = true) => {
    const element = smallButton(label);
    element.disabled = !enabled;
    element.onclick = run;
    return element;
  };
  const now = () => shown.get(root)!.table;
  const last = table.rows.length - 1;
  if (!place) return tools.replaceChildren(button('줄 추가', () => insertRow(root, view, last, 0)));
  const { row, column } = place;
  tools.replaceChildren(
    button('줄 추가', () => insertRow(root, view, row, column)),
    button('열 추가', () => {
      dispatch(view, root, addColumn(now(), column), 'input');
      edit(root, view, 0, column + 1);
    }),
    button(
      '이 줄 삭제',
      () => {
        dispatch(view, root, removeRow(now(), row), 'delete');
        edit(root, view, Math.min(row, now().rows.length - 1), column);
      },
      row > 0,
    ),
    button(
      '이 열 삭제',
      () => {
        dispatch(view, root, removeColumn(now(), column), 'delete');
        edit(root, view, row, Math.max(0, column - 1));
      },
      table.align.length > 1,
    ),
  );
}

/** 편집기에서 화살표로 들어온다. */
export function focusTable(view: EditorView, from: number, down: boolean) {
  const root = [...view.contentDOM.querySelectorAll<HTMLElement>('.vr-table')].find((each) => view.posAtDOM(each) === from);
  return !!root && edit(root, view, down ? 0 : shown.get(root)!.table.rows.length - 1, 0);
}
