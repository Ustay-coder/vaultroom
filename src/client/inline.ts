import { markdownLanguage } from '@codemirror/lang-markdown';
import { StateEffect } from '@codemirror/state';
import { WidgetType, type EditorView } from '@codemirror/view';
import type { LinkTarget } from '../shared/links.ts';
import { isImage } from '../shared/path.ts';

export const WIKILINK = /!?\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]+))?\]\](?!\((?:\.{0,2}\/|[a-z][a-z\d+.-]*:))/g;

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
/** 편집기 본문에 초점이 있는지. 표의 칸을 고치는 동안은 아니다. */
export const setFocused = StateEffect.define<boolean>();

export class Picture extends WidgetType {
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

/** 옵시디언은 설명 뒤에 |300이나 |300x200으로 크기를 적는다. */
export function splitSize(label: string): [string, number | null] {
  const match = /^(.*?)\|?(\d+)(?:x\d+)?$/.exec(label);
  if (!match || !label.includes('|')) return [label.replace(/^\|/, ''), null];
  return [match[1]!.replace(/^\|/, ''), Number(match[2])];
}

export function linkClass(link: Link, actions: LinkActions) {
  const target = actions.resolve(link);
  return !target || target.kind === 'new' ? 'vr-link vr-missing' : 'vr-link';
}

/** 볼트나 웹의 그림이면 보여 줄 주소. */
export function pictureUrl(link: Link, actions: LinkActions) {
  const target = actions.resolve(link);
  if (target?.kind === 'external') return /^https:/i.test(target.url) ? target.url : null;
  return target?.kind === 'file' && isImage(target.path) ? actions.fileUrl(target.path) : null;
}

type SyntaxNode = ReturnType<typeof markdownLanguage.parser.parse>['topNode'];

const ELEMENTS: Record<string, string> = { StrongEmphasis: 'strong', Emphasis: 'em', Strikethrough: 'del', InlineCode: 'code' };
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);
// 글머리로 시작하는 칸이 목록이나 제목으로 읽히지 않게 앞에 붙인다.
const PREFIX = 'x ';

/** 표의 칸처럼 편집기 줄이 아닌 곳에 한 줄짜리 원문을 서식과 함께 그린다. */
export function renderInline(source: string, view: EditorView, actions: LinkActions): DocumentFragment {
  const text = PREFIX + source;
  const tree = markdownLanguage.parser.parse(text);
  const code: [number, number][] = [];
  tree.iterate({ enter: (node) => void (node.name === 'InlineCode' && code.push([node.from, node.to])) });
  const wikis = [...text.matchAll(WIKILINK)]
    .map((match) => ({ match, from: match.index, to: match.index + match[0].length }))
    .filter(({ from, to }) => !code.some(([a, b]) => from < b && a < to));

  const element = (parent: Node, name: string) => parent.appendChild(document.createElement(name));
  const picture = (parent: Node, link: Link, label: string) => {
    const src = pictureUrl(link, actions);
    if (!src) return false;
    const [alt, width] = splitSize(label);
    parent.appendChild(new Picture(src, alt || link.target, width).toDOM(view));
    return true;
  };
  const anchor = (parent: Node, link: Link) => {
    const a = element(parent, 'a');
    a.className = linkClass(link, actions);
    a.tabIndex = 0;
    a.setAttribute('role', 'link');
    a.onclick = (event) => {
      event.stopPropagation();
      actions.follow(link);
    };
    a.onkeydown = (event) => {
      if (event.key === 'Enter') actions.follow(link);
    };
    return a;
  };

  const fill = (parent: Node, from: number, to: number, children: SyntaxNode[]) => {
    let at = from;
    const write = (until: number) => {
      if (at < until) parent.appendChild(document.createTextNode(text.slice(at, until)));
      at = until;
    };
    const inside = wikis.filter((wiki) => wiki.from >= from && wiki.to <= to);
    // [[위키 링크]] 안쪽을 다른 문법으로 읽은 것은 버리고, 링크를 감싼 굵은 글씨 같은 것은 남긴다.
    const covers = (node: SyntaxNode, wiki: { from: number; to: number }) => node.from <= wiki.from && wiki.to <= node.to && node.to - node.from > wiki.to - wiki.from;
    const nodes = children.filter(
      (node) => node.from >= from && node.to <= to && inside.every((wiki) => node.to <= wiki.from || wiki.to <= node.from || covers(node, wiki)),
    );
    for (const item of [...inside, ...nodes].sort((a, b) => a.from - b.from)) {
      if (item.from < at) continue;
      write(item.from);
      at = item.to;
      if ('match' in item) {
        const link = { wiki: true, target: item.match[1]! };
        const embed = item.match[0].startsWith('!');
        if (embed && picture(parent, link, `|${item.match[2] ?? ''}`)) continue;
        anchor(parent, link).textContent = embed ? link.target : (item.match[2] ?? link.target);
      } else if (!node(parent, item)) {
        at = item.from;
        write(item.to);
      }
    }
    write(to);
  };
  const childrenOf = (node: SyntaxNode) => {
    const found: SyntaxNode[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) found.push(child);
    return found;
  };
  /** 아는 문법이면 그리고 true를 돌려준다. */
  const node = (parent: Node, it: SyntaxNode): boolean => {
    const children = childrenOf(it);
    if (ELEMENTS[it.name]) {
      const marks = children.filter((child) => MARKS.has(child.name));
      fill(element(parent, ELEMENTS[it.name]!), marks[0]!.to, marks.at(-1)!.from, children);
      return true;
    }
    if (it.name === 'Escape') {
      parent.appendChild(document.createTextNode(text.slice(it.from + 1, it.to)));
      return true;
    }
    if (it.name === 'HTMLTag' && /^<br\s*\/?>$/i.test(text.slice(it.from, it.to))) {
      element(parent, 'br');
      return true;
    }
    if (it.name === 'URL') {
      const url = text.slice(it.from, it.to);
      anchor(parent, { wiki: false, target: /^www\./i.test(url) ? `https://${url}` : url }).textContent = url;
      return true;
    }
    if (it.name === 'Link' || it.name === 'Image') {
      const url = it.getChild('URL');
      const [open, close] = it.getChildren('LinkMark');
      if (!url || !open || !close) return false;
      const link = { wiki: false, target: text.slice(url.from, url.to).replace(/^<|>$/g, '') };
      if (it.name === 'Image' && picture(parent, link, text.slice(open.to, close.from))) return true;
      fill(anchor(parent, link), open.to, close.from, children);
      return true;
    }
    return false;
  };
  const out = document.createDocumentFragment();
  const paragraph = tree.topNode.firstChild;
  fill(out, PREFIX.length, text.length, paragraph ? childrenOf(paragraph) : []);
  return out;
}
