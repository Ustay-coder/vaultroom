import type { Line, Text } from '@codemirror/state';
import { WidgetType } from '@codemirror/view';

type Kind = 'info' | 'tip' | 'warning' | 'danger' | 'note';

/** 옵시디언이 아는 콜아웃 종류. 모르는 종류는 옵시디언처럼 메모로 보여 준다. */
const KINDS: Record<string, [Kind, string]> = {
  note: ['info', '메모'],
  info: ['info', '정보'],
  todo: ['info', '할 일'],
  abstract: ['info', '요약'],
  summary: ['info', '요약'],
  tldr: ['info', '요약'],
  tip: ['tip', '도움말'],
  hint: ['tip', '도움말'],
  important: ['tip', '중요'],
  success: ['tip', '완료'],
  check: ['tip', '완료'],
  done: ['tip', '완료'],
  question: ['warning', '질문'],
  help: ['warning', '질문'],
  faq: ['warning', '질문'],
  warning: ['warning', '주의'],
  caution: ['warning', '주의'],
  attention: ['warning', '주의'],
  failure: ['danger', '실패'],
  fail: ['danger', '실패'],
  missing: ['danger', '실패'],
  danger: ['danger', '위험'],
  error: ['danger', '오류'],
  bug: ['danger', '버그'],
  example: ['note', '예시'],
  quote: ['note', '인용'],
  cite: ['note', '인용'],
};

const ICONS: Record<Kind, string> = {
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 11v5M12 8v.01',
  tip: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12l3 3 5-6',
  warning: 'M12 4 2.5 20h19zM12 10v4M12 17v.01',
  danger: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M9 9l6 6M15 9l-6 6',
  note: 'M5 5h14M5 10h14M5 15h9',
};

const HEAD = /^((?:\s*>)+\s*)(\[!([^\]\n]+)\][+-]?)[ \t]*(.*)$/;

interface QuoteLine {
  line: Line;
  className: string;
  /** [!info] 자리. 제목을 따로 적지 않았으면 label을 보여 준다. */
  title?: { from: number; to: number; kind: Kind; label: string };
}

/** 인용문의 줄마다 입힐 모양. 첫 줄이 [!종류]면 콜아웃이다. */
export function quoteLines(doc: Text, from: number, to: number): QuoteLine[] {
  const [first, last] = [doc.lineAt(from).number, doc.lineAt(to).number];
  const lines: QuoteLine[] = [];
  let box = 'vr-quote';
  for (let n = first; n <= last; n++) {
    const line = doc.line(n);
    const head = HEAD.exec(line.text);
    let title: QuoteLine['title'];
    if (head) {
      // 옵시디언의 [!종류|꾸밈]에서 꾸밈은 보여 주지 않는다.
      const type = head[3]!.split('|')[0]!.trim().toLowerCase();
      const [kind, label] = KINDS[type] ?? ['info', head[3]!];
      const start = line.from + head[1]!.length;
      title = { from: start, to: head[4] ? line.to - head[4].length : line.to, kind, label: head[4] ? '' : label };
      if (n === first) box = `vr-callout vr-callout-${kind}`;
    }
    const edges = `${n === first ? ' vr-box-first' : ''}${n === last ? ' vr-box-last' : ''}${title ? ' vr-callout-title' : ''}`;
    lines.push({ line, className: box + edges, ...(title ? { title } : {}) });
  }
  return lines;
}

const SVG = 'http://www.w3.org/2000/svg';

/** [!info] 대신 보여 주는 그림과 이름. */
export class QuoteTitle extends WidgetType {
  constructor(
    readonly kind: Kind,
    readonly label: string,
  ) {
    super();
  }
  override eq(other: QuoteTitle) {
    return other.kind === this.kind && other.label === this.label;
  }
  toDOM() {
    const title = document.createElement('span');
    const icon = document.createElementNS(SVG, 'svg');
    icon.setAttribute('class', 'vr-callout-icon');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('d', ICONS[this.kind]);
    icon.append(path);
    title.append(icon, this.label);
    return title;
  }
  override ignoreEvent() {
    return false;
  }
}
