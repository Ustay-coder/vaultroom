import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import type { Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';

/*
 * 원문은 한 글자도 바꾸지 않고 화면에서만 서식을 입힌다.
 * 커서가 있는 줄은 기호를 그대로 보여 줘서 바로 고칠 수 있다.
 */

const HIDDEN_MARKS = new Set(['HeaderMark', 'EmphasisMark', 'CodeMark', 'StrikethroughMark']);
const WIKILINK = /!?\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\]/g;

const hide = Decoration.replace({});
const link = Decoration.mark({ class: 'vr-link' });

class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  override eq(other: Checkbox) {
    return other.checked === this.checked;
  }
  toDOM(view: EditorView) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'vr-check';
    box.checked = this.checked;
    box.setAttribute('aria-label', '할 일 완료');
    box.addEventListener('mousedown', (event) => event.preventDefault());
    box.addEventListener('click', () => {
      const from = view.posAtDOM(box);
      view.dispatch({ changes: { from: from + 1, to: from + 2, insert: this.checked ? ' ' : 'x' } });
    });
    return box;
  }
  override ignoreEvent() {
    return true;
  }
}

function decorate(view: EditorView): DecorationSet {
  const { doc, selection } = view.state;
  const active = new Set<number>();
  if (view.hasFocus) {
    for (const range of selection.ranges) {
      for (let n = doc.lineAt(range.from).number; n <= doc.lineAt(range.to).number; n++) active.add(n);
    }
  }
  const isActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const found: Range<Decoration>[] = [];

  for (const { from, to } of view.visibleRanges) {
    const code: [number, number][] = [];
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
          code.push([node.from, node.to]);
          return false;
        }
        if (node.name === 'InlineCode') code.push([node.from, node.to]);
        if (isActive(node.from)) return;
        if (node.name === 'TaskMarker') {
          const checked = doc.sliceString(node.from + 1, node.from + 2) !== ' ';
          found.push(Decoration.replace({ widget: new Checkbox(checked) }).range(node.from, node.to));
        } else if (HIDDEN_MARKS.has(node.name)) {
          const space = node.name === 'HeaderMark' && doc.sliceString(node.to, node.to + 1) === ' ' ? 1 : 0;
          found.push(hide.range(node.from, node.to + space));
        }
      },
    });
    for (const match of doc.sliceString(from, to).matchAll(WIKILINK)) {
      const start = from + match.index;
      const end = start + match[0].length;
      if (code.some(([a, b]) => start < b && a < end)) continue;
      // 첨부 파일 뒤의 |300은 별명이 아니라 크기라서 파일 이름을 보여 준다.
      const target = start + match[0].indexOf('[[') + 2;
      const alias = match[2] !== undefined && !match[0].startsWith('!');
      const labelStart = alias ? end - 2 - match[2]!.length : target;
      const labelEnd = alias ? end - 2 : target + match[1]!.length;
      found.push(link.range(labelStart, labelEnd));
      if (!isActive(start)) found.push(hide.range(start, labelStart), hide.range(labelEnd, end));
    }
  }
  return Decoration.set(found, true);
}

const heading = (fontSize: string) => ({ fontSize, fontWeight: '700', lineHeight: '1.4' });

export const livePreview: Extension = [
  ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = decorate(view);
      }
      update(update: ViewUpdate) {
        const parsed = syntaxTree(update.startState) !== syntaxTree(update.state);
        if (update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || parsed) {
          this.decorations = decorate(update.view);
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  ),
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.heading1, ...heading('1.8em') },
      { tag: tags.heading2, ...heading('1.45em') },
      { tag: tags.heading3, ...heading('1.2em') },
      { tag: tags.heading, fontWeight: '700' },
      { tag: tags.strong, fontWeight: '700' },
      { tag: tags.emphasis, fontStyle: 'italic' },
      { tag: tags.strikethrough, textDecoration: 'line-through' },
      { tag: tags.monospace, fontFamily: 'ui-monospace, monospace', fontSize: '0.92em' },
      { tag: [tags.link, tags.url], color: 'var(--accent)' },
      { tag: [tags.processingInstruction, tags.quote], color: 'var(--quiet)' },
    ]),
  ),
];
