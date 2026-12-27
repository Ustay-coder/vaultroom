export interface Found {
  path: string;
  /** 처음 찾은 자리의 앞뒤 글. 이름에서만 찾았으면 ''. */
  excerpt: string;
}

export interface SearchResult {
  /** 앞의 것부터 정해진 개수까지만 담는다. */
  found: Found[];
  /** 찾은 문서 전체의 수. */
  total: number;
  /** reading이면 아직 읽지 못한 문서가 있어 결과가 더 나올 수 있다. */
  state: 'ready' | 'reading' | 'failed';
  left: number;
}

const MAX_TERMS = 8;

/** 띄어 쓴 낱말. 모두 들어 있는 문서만 찾는다. */
export const searchTerms = (query: string) => [...new Set(query.normalize('NFC').toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean))].slice(0, MAX_TERMS);

/** 문서 이름에 든 날짜를 비교할 수 있게 'YYYYMMDD'로 바꾼다. 날짜가 없으면 ''. 날을 적지 않은 이름은 그 달의 맨 앞으로 본다. */
export function nameDate(title: string): string {
  const day = (year: string, month: string, date = '00') => (+month >= 1 && +month <= 12 && +date <= 31 ? year + month.padStart(2, '0') + date.padStart(2, '0') : '');
  for (const [, digits] of title.matchAll(/(?<!\d)(\d{8}|\d{6})(?!\d)/g)) {
    const found =
      digits!.length === 8
        ? /^(19|20)/.test(digits!) && day(digits!.slice(0, 4), digits!.slice(4, 6), digits!.slice(6))
        : day(`20${digits!.slice(0, 2)}`, digits!.slice(2, 4), digits!.slice(4)) || (/^(19|20)/.test(digits!) && day(digits!.slice(0, 4), digits!.slice(4)));
    if (found) return found;
  }
  const split = /(?<!\d)((?:19|20)\d\d)(?:[-._]|년 ?)(\d{1,2})(?!\d)(?:(?:[-._]|월 ?)(\d{1,2})(?!\d))?/.exec(title);
  return split ? day(split[1]!, split[2]!, split[3]) : '';
}

/** 미리보기에서 마크다운 기호를 빼고 읽을 글만 남긴다. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/!?\[\[([^[\]|\n]*?)(?:\\?\|([^[\]\n]*))?\]\]/g, (_, target: string, alias?: string) => alias ?? target)
    .replace(/!?\[([^[\]\n]*)\]\([^()\s]*\)/g, '$1')
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*(?:\||$))+[ \t]*$/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[^\]\n]\][ \t]+)?/gm, '')
    .replace(/^[ \t]*\[![^\]\n]*\][-+]?/gm, '')
    .replace(/^[ \t]*\|.*$/gm, (row) => row.replace(/\\?\|/g, ' '))
    .replace(/(\*\*|__|~~|==|`)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]*[^\s*])\*(?![\w*])/g, '$1');
}

/** 찾은 낱말을 굵게 보여 줄 수 있게 글을 나눈다. */
export function splitMatches(text: string, terms: string[]): { text: string; match: boolean }[] {
  if (!terms.length) return [{ text, match: false }];
  const pattern = terms.toSorted((a, b) => b.length - a.length).map((term) => term.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  return text
    .split(new RegExp(`(${pattern})`, 'i'))
    .map((part, n) => ({ text: part, match: n % 2 === 1 }))
    .filter((part) => part.text);
}
