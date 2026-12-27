import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Prec, StateField, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { hasBar } from '../shared/table.ts';
import { refreshPreview, setFocused, type LinkActions } from './inline.ts';
import { PropertiesBar, setOpen } from './properties.ts';
import { TableWidget, focusTable } from './table.ts';

/*
 * 표와 속성은 여러 줄을 한 덩어리로 바꿔 그린다. 편집기는 그런 장식을 상태에서만 받는다.
 * 커서가 그 안에 있으면 다른 줄처럼 원문을 그대로 보여 준다.
 */

interface Block {
  from: number;
  to: number;
}

interface Blocks {
  focused: boolean;
  /** 속성을 펼쳐 놓았는지. */
  open: boolean;
  /** 파일 목록이 바뀐 횟수. 달라지면 링크를 다시 그린다. */
  version: number;
  properties: Block | null;
  tables: Block[];
  /** 접어서 그린 속성과 그려 놓은 표. */
  drawnProperties: Block | null;
  drawnTables: Block[];
  decorations: DecorationSet;
}

function find(state: EditorState): Pick<Blocks, 'properties' | 'tables'> {
  const { doc } = state;
  let properties: Block | null = null;
  const tables: Block[] = [];
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Frontmatter') {
        const last = doc.lineAt(node.to > node.from && doc.sliceString(node.to - 1, node.to) === '\n' ? node.to - 1 : node.to);
        // 닫는 ---를 아직 쓰지 않았으면 접지 않는다.
        if (last.number > 1 && last.text.trimEnd() === '---') properties = { from: 0, to: last.to };
        return false;
      }
      if (node.name === 'Table') {
        const first = doc.lineAt(node.from);
        // 표 바로 아래에 쓴 보통 글도 문법으로는 표의 줄이다. 칸에 가둬 놀라게 하지 않고 글로 남긴다.
        let last = doc.line(first.number + 1);
        for (let n = last.number + 1; n <= doc.lineAt(node.to).number && hasBar(doc.line(n).text); n++) last = doc.line(n);
        tables.push({ from: first.from, to: last.to });
        return false;
      }
      return node.name === 'Document' || node.name === 'Body' || node.type.isTop;
    },
  });
  return { properties, tables };
}

function draw(state: EditorState, value: Omit<Blocks, 'drawnProperties' | 'drawnTables' | 'decorations'>, actions: LinkActions): Blocks {
  const { main } = state.selection;
  const editing = ({ from, to }: Block) => value.focused && main.empty && main.head >= from && main.head <= to;
  const { properties } = value;
  const drawnTables = value.tables.filter((table) => !editing(table));
  const drawnProperties = properties && !value.open && !editing(properties) ? properties : null;
  const found: Range<Decoration>[] = drawnTables.map(({ from, to }) =>
    Decoration.replace({ widget: new TableWidget(state.sliceDoc(from, to), value.version, actions), block: true }).range(from, to),
  );
  if (properties) {
    const bar = new PropertiesBar(state.sliceDoc(properties.from, properties.to), !drawnProperties);
    if (drawnProperties) found.push(Decoration.replace({ widget: bar, block: true }).range(properties.from, properties.to));
    else {
      if (value.open) found.push(Decoration.widget({ widget: bar, block: true, side: -1 }).range(0));
      for (let at = 0; at <= properties.to; at = state.doc.lineAt(at).to + 1) found.push(Decoration.line({ class: 'vr-yaml' }).range(at));
    }
  }
  return { ...value, drawnTables, drawnProperties, decorations: Decoration.set(found, true) };
}

export function blocks(actions: LinkActions): Extension {
  const field = StateField.define<Blocks>({
    create: (state) => draw(state, { focused: false, open: false, version: 0, ...find(state) }, actions),
    update(value, tr) {
      let { focused, open, version } = value;
      for (const effect of tr.effects) {
        if (effect.is(setFocused)) focused = effect.value;
        if (effect.is(setOpen)) open = effect.value;
        if (effect.is(refreshPreview)) version++;
      }
      const parsed = tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state);
      if (!parsed && !tr.selection && focused === value.focused && open === value.open && version === value.version) return value;
      const { properties, tables } = parsed ? find(tr.state) : value;
      return draw(tr.state, { focused, open: open && properties !== null, version, properties, tables }, actions);
    },
    provide: (self) => EditorView.decorations.from(self, (value) => value.decorations),
  });

  /** 접은 속성 앞이나 안에 글을 쓰면 속성이 깨진다. 커서는 본문에 두고, 본문 첫머리에서 앞을 지우지 못하게 한다. */
  const guard = EditorState.transactionFilter.of((tr) => {
    const folded = tr.startState.field(field).drawnProperties;
    if (!folded || folded.to >= tr.startState.doc.length) return tr;
    if (!tr.docChanged) {
      const main = tr.selection?.main;
      if (!main?.empty || main.head > folded.to || tr.effects.some((effect) => effect.is(setOpen))) return tr;
      return [tr, { selection: EditorSelection.cursor(folded.to + 1), sequential: true }];
    }
    if (!tr.isUserEvent('delete') || !tr.startState.selection.main.empty) return tr;
    let touched = false;
    tr.changes.iterChangedRanges((from) => (touched ||= from <= folded.to));
    return touched ? [] : tr;
  });

  /** 표 바로 아랫줄에 쓴 글은 옵시디언에서 표의 줄이 된다. 빈 줄을 하나 두어 보통 글로 남긴다. */
  let composed = false;
  const apart = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || !tr.isUserEvent('input')) return tr;
    const { doc, selection } = tr.startState;
    const line = doc.lineAt(selection.main.head);
    if (!selection.main.empty || line.text || !tr.startState.field(field).tables.some(({ to }) => to + 1 === line.from)) return tr;
    let typed = '';
    tr.changes.iterChanges((from, to, _, __, inserted) => (typed = from === line.from && to === from ? inserted.toString() : ''));
    if (!typed.trim() || /^[\n|]/.test(typed)) return tr;
    // 한글을 조합하는 중에 앞을 고치면 글자가 끊긴다. 조합이 끝난 뒤에 띄운다.
    if (tr.isUserEvent('input.type.compose')) {
      composed = true;
      return tr;
    }
    return [tr, { changes: { from: line.from, insert: '\n' }, sequential: true }];
  });

  const apartLater = EditorView.domEventHandlers({
    compositionend(_, view) {
      setTimeout(() => {
        if (!composed || view.compositionStarted) return;
        composed = false;
        const line = view.state.doc.lineAt(view.state.selection.main.head);
        if (line.text.trim() && view.state.field(field).tables.some(({ to }) => to + 1 === line.from)) {
          view.dispatch({ changes: { from: line.from, insert: '\n' }, userEvent: 'input' });
        }
      }, 100);
    },
  });

  /** 화살표로 표에 다가가면 기호를 펼치는 대신 칸으로 들어간다. */
  const enter = (down: boolean) => (view: EditorView) => {
    const { main } = view.state.selection;
    if (!main.empty) return false;
    const line = view.state.doc.lineAt(main.head);
    const table = view.state.field(field).drawnTables.find(({ from, to }) => (down ? line.to + 1 === from : to + 1 === line.from));
    if (!table) return false;
    const { head } = view.moveVertically(main, down);
    // 길어서 접힌 줄 안에서 움직이는 중이면 그대로 둔다.
    if (head !== main.head && head > line.from && head < line.to) return false;
    return focusTable(view, table.from, down);
  };

  return [
    field,
    guard,
    apart,
    apartLater,
    EditorView.focusChangeEffect.of((_, focusing) => setFocused.of(focusing)),
    Prec.high(
      keymap.of([
        { key: 'ArrowDown', run: enter(true) },
        { key: 'ArrowUp', run: enter(false) },
      ]),
    ),
  ];
}
