import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { EditorState, StateEffect, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { LinkTarget } from '../shared/links.ts';
import { isImage } from '../shared/path.ts';

/*
 * 원문은 한 글자도 바꾸지 않고 화면에서만 서식을 입힌다.
 * 커서가 있는 줄은 기호를 그대로 보여 줘서 바로 고칠 수 있다.
 */

const HIDDEN_MARKS = new Set(['HeaderMark', 'EmphasisMark', 'CodeMark', 'StrikethroughMark']);
const WIKILINK = /!?\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\](?!\((?:\.{0,2}\/|[a-z][a-z\d+.-]*:))/g;

const hide = Decoration.replace({});
/** 링크 글자 뒤에서 숨긴 닫는 기호. */
const hideEnd = Decoration.replace({ closing: true });

export interface Link {
  /** [[위키 링크]]면 true, [글](주소)면 false. */
  wiki: boolean;
  target: string;
}

export interface LinkActions {
  resolve(link: Link): LinkTarget | null;
  follow(link: Link): void;
  fileUrl(path: string): string;
}

/** 파일 목록이 바뀌어 링크와 이미지를 다시 그려야 한다. */
export const refreshPreview = StateEffect.define<null>();

class Picture extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly width: number | null,
  ) {
    super();
  }
  override eq(other: Picture) {
    return other.src === this.src && other.alt === this.alt && other.width === this.width;
  }
  toDOM(view: EditorView) {
    const img = document.createElement('img');
    img.className = 'vr-image';
    img.referrerPolicy = 'no-referrer';
    img.alt = this.alt;
    if (this.width) img.width = this.width;
    // 그림이 뜨면 줄 높이가 달라진다.
    img.onload = img.onerror = () => view.requestMeasure();
    img.src = this.src;
    return img;
  }
  override ignoreEvent() {
    return false;
  }
}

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

function decorate(view: EditorView, actions: LinkActions): DecorationSet {
  const { doc, selection } = view.state;
  const active = new Set<number>();
  if (view.hasFocus) {
    for (const range of selection.ranges) {
      for (let n = doc.lineAt(range.from).number; n <= doc.lineAt(range.to).number; n++) active.add(n);
    }
  }
  const isActive = (pos: number) => active.has(doc.lineAt(pos).number);
  const found: Range<Decoration>[] = [];
  const linkMark = (link: Link) => {
    const target = actions.resolve(link);
    const missing = !target || target.kind === 'new';
    return Decoration.mark({
      class: missing ? 'vr-link vr-missing' : 'vr-link',
      attributes: { 'data-wiki': String(link.wiki), 'data-target': link.target },
    });
  };
  /** 볼트나 웹의 그림이면 보여 줄 주소. */
  const pictureUrl = (link: Link) => {
    const target = actions.resolve(link);
    if (target?.kind === 'external') return /^https:/i.test(target.url) ? target.url : null;
    return target?.kind === 'file' && isImage(target.path) ? actions.fileUrl(target.path) : null;
  };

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
        if (node.name === 'Link' || node.name === 'Image') {
          const url = node.node.getChild('URL');
          const [open, close] = node.node.getChildren('LinkMark');
          if (!url || !open || !close) return; // [[위키 링크]]는 아래에서 다룬다.
          const target = doc.sliceString(url.from, url.to).replace(/^<|>$/g, '');
          const link = { wiki: false, target };
          const src = node.name === 'Image' && !isActive(node.from) ? pictureUrl(link) : null;
          if (src) {
            const [alt, width] = splitSize(doc.sliceString(open.to, close.from));
            found.push(Decoration.replace({ widget: new Picture(src, alt || target, width) }).range(node.from, node.to));
            return false;
          }
          if (open.to < close.from) {
            found.push(linkMark(link).range(open.to, close.from));
            if (!isActive(node.from)) found.push(hide.range(open.from, open.to), hideEnd.range(close.from, node.to));
          }
        }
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
      const link = { wiki: true, target: match[1]!.replace(/\\$/, '') };
      const src = match[0].startsWith('!') && !isActive(start) ? pictureUrl(link) : null;
      if (src) {
        const [alt, width] = splitSize(`|${match[2] ?? ''}`);
        found.push(Decoration.replace({ widget: new Picture(src, alt || link.target, width) }).range(start, end));
        continue;
      }
      const alias = match[2] !== undefined && !match[0].startsWith('!');
      const labelStart = alias ? end - 2 - match[2]!.length : target;
      const labelEnd = alias ? end - 2 : target + link.target.length;
      found.push(linkMark(link).range(labelStart, labelEnd));
      if (!isActive(start)) found.push(hide.range(start, labelStart), hideEnd.range(labelEnd, end));
    }
  }
  return Decoration.set(found, true);
}

/** 옵시디언은 설명 뒤에 |300이나 |300x200으로 크기를 적는다. */
function splitSize(label: string): [string, number | null] {
  const match = /^(.*?)\|?(\d+)(?:x\d+)?$/.exec(label);
  if (!match || !label.includes('|')) return [label.replace(/^\|/, ''), null];
  return [match[1]!.replace(/^\|/, ''), Number(match[2])];
}

/** 커서가 있는 줄은 고치는 중이므로 ⌘나 Ctrl을 눌러야 링크가 열린다. */
function linkAt(event: MouseEvent, view: EditorView): Link | null {
  const element = event.target instanceof Element ? event.target.closest<HTMLElement>('.vr-link') : null;
  if (!element || event.button !== 0 || event.shiftKey) return null;
  const line = view.state.doc.lineAt(view.posAtDOM(element)).number;
  const { head } = view.state.selection.main;
  if (view.hasFocus && view.state.doc.lineAt(head).number === line && !event.metaKey && !event.ctrlKey) return null;
  return { wiki: element.dataset['wiki'] === 'true', target: element.dataset['target'] ?? '' };
}

const heading = (fontSize: string) => ({ fontSize, fontWeight: '700', lineHeight: '1.4' });

/**
 * 숨긴 닫는 기호 바로 앞을 누르면 커서를 기호 뒤에 둔다.
 * 링크로 끝나는 줄의 오른쪽을 누르고 이어 쓴 글이 링크 안으로 들어가지 않게 한다.
 */
const cursorAfterLink = (shown: () => DecorationSet) =>
  EditorState.transactionFilter.of((tr) => {
    if (!tr.selection || tr.docChanged || !tr.isUserEvent('select.pointer')) return tr;
    const { ranges, main } = tr.selection;
    if (ranges.length > 1 || !main.empty) return tr;
    let after = -1;
    shown().between(main.head, main.head, (from, to, { spec }) => {
      if (from === main.head && spec.closing) after = to;
    });
    return after < 0 ? tr : [tr, { selection: { anchor: after }, sequential: true }];
  });

export function livePreview(actions: LinkActions): Extension {
  let shown = Decoration.none;
  return [
    cursorAfterLink(() => shown),
    EditorView.domEventHandlers({
      // 누를 때 커서가 옮겨 가면 기호가 나타나 링크가 밀린다. 그래서 누르는 순간에 연다.
      mousedown(event, view) {
        const link = linkAt(event, view);
        if (!link) return false;
        event.preventDefault();
        actions.follow(link);
        return true;
      },
    }),
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = shown = decorate(view, actions);
        }
        update(update: ViewUpdate) {
          const parsed = syntaxTree(update.startState) !== syntaxTree(update.state);
          const refreshed = update.transactions.some((tr) => tr.effects.some((e) => e.is(refreshPreview)));
          if (refreshed || update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || parsed) {
            this.decorations = shown = decorate(update.view, actions);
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
}
