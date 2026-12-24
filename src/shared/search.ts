export interface Found {
  path: string;
  /** 처음 찾은 자리의 앞뒤 글. 이름에서만 찾았으면 ''. */
  excerpt: string;
}

export interface SearchResult {
  found: Found[];
  /** reading이면 아직 읽지 못한 문서가 있어 결과가 더 나올 수 있다. */
  state: 'ready' | 'reading' | 'failed';
  left: number;
}

const MAX_TERMS = 8;

/** 띄어 쓴 낱말. 모두 들어 있는 문서만 찾는다. */
export const searchTerms = (query: string) => [...new Set(query.normalize('NFC').toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean))].slice(0, MAX_TERMS);

/** 찾은 낱말을 굵게 보여 줄 수 있게 글을 나눈다. */
export function splitMatches(text: string, terms: string[]): { text: string; match: boolean }[] {
  if (!terms.length) return [{ text, match: false }];
  const pattern = terms.toSorted((a, b) => b.length - a.length).map((term) => term.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  return text
    .split(new RegExp(`(${pattern})`, 'i'))
    .map((part, n) => ({ text: part, match: n % 2 === 1 }))
    .filter((part) => part.text);
}
