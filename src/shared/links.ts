import { folderOf, isImage, newDocPath, pathKey } from './path.ts';

/** 볼트의 파일 목록에서 링크가 가리키는 파일을 찾는다. */
export class FileIndex {
  #byPath = new Map<string, string>();
  #byName = new Map<string, string[]>();

  constructor(paths: Iterable<string>) {
    for (const path of paths) {
      const key = pathKey(path);
      this.#byPath.set(key, path);
      const name = key.slice(key.lastIndexOf('/') + 1);
      this.#byName.set(name, [...(this.#byName.get(name) ?? []), path]);
    }
  }

  /** 볼트에 있는 모든 파일. */
  paths(): string[] {
    return [...this.#byPath.values()];
  }

  exact(path: string): string | null {
    return this.#byPath.get(pathKey(path)) ?? this.#byPath.get(pathKey(`${path}.md`)) ?? null;
  }

  /** 옵시디언처럼 전체 경로를 먼저 보고, 없으면 끝부분이 같은 파일 가운데 가까운 것을 고른다. */
  find(target: string, source: string): string | null {
    // 옵시디언은 ../를 푼 자리에 파일이 없으면 그 경로로 끝나는 파일을 찾는다.
    const path = /^\.\.?\//.test(target) ? unfold(target, source) : target.replace(/^\//, '');
    if (path === null) return null;
    const exact = this.exact(path);
    if (exact) return exact;
    for (const key of [pathKey(path), pathKey(`${path}.md`)]) {
      const found = (this.#byName.get(key.slice(key.lastIndexOf('/') + 1)) ?? []).filter((p) => pathKey(p).endsWith(`/${key}`));
      if (found.length) {
        const near = (p: string) => (folderOf(p) === folderOf(source) ? 0 : 1);
        return found.sort((a, b) => near(a) - near(b) || a.length - b.length || (a < b ? -1 : 1))[0]!;
      }
    }
    return null;
  }

  relative(target: string, source: string): string | null {
    const path = unfold(target, source);
    return path === null ? null : this.exact(path);
  }
}

/** 상대 경로를 볼트 맨 위부터의 경로로 푼다. 볼트 밖으로 나가면 null. */
function unfold(target: string, source: string): string | null {
  const parts = folderOf(source).split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else if (part !== '.') parts.push(part);
  }
  return parts.join('/');
}

// [[글자]](주소)는 글자가 대괄호로 싸인 마크다운 링크다. [[문서]](설명)과는 괄호 안이 주소 꼴인지로 가른다.
const WIKILINK = /(\[\[)([^\[\]\n|#^]+?)(?=\\?\||[#^]|\]\])(?=[^\[\]\n]*\]\](?!\((?:\.{0,2}\/|[a-z][a-z\d+.-]*:)))/g;
const MARKDOWN_LINK = /(\]\()(<[^<>\n]+>|[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)(?=\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\))/g;

/** 이름을 바꾸거나 옮기는 일. folder면 그 아래의 모든 파일이 함께 간다. */
export interface Move {
  from: string;
  to: string;
  folder?: boolean;
}

/** 옮긴 뒤의 경로. 옮기지 않는 파일은 그대로다. */
export function movedPath(path: string, { from, to, folder }: Move): string {
  if (folder) return path.startsWith(`${from}/`) ? to + path.slice(from.length) : path;
  return path === from ? to : path;
}

/**
 * 문서나 폴더의 이름이 바뀐 뒤에도 모든 링크가 전과 같은 파일을 가리키게 고친다.
 * 가리키는 곳이 달라진 링크만 바꾸고 나머지 글자는 건드리지 않는다.
 */
export function rewriteLinks(
  text: string,
  source: string,
  move: Move,
  before: FileIndex,
  after: FileIndex,
): string {
  const moved = (path: string) => movedPath(path, move);
  const newSource = moved(source);
  const code = codeRanges(text);
  const inCode = (at: number) => code.some(([from, to]) => from <= at && at < to);

  return text
    .replace(WIKILINK, (whole, open: string, target: string, at: number) => {
      if (inCode(at)) return whole;
      const name = target.trim();
      const old = before.find(name, source);
      if (!old || after.find(name, newSource) === moved(old)) return whole;
      return open + target.replace(name, () => wikiTarget(name, moved(old), newSource, after));
    })
    // 위에서 위키 링크의 길이가 달라졌을 수 있어 코드 범위를 다시 구한다.
    .replace(MARKDOWN_LINK, (whole, open: string, raw: string, at: number, all: string) => {
      const bracket = raw.startsWith('<');
      const [, path, suffix] = /^([^#?]*)(.*)$/.exec(bracket ? raw.slice(1, -1) : raw)!;
      if (!path || /^[a-z][a-z\d+.-]*:/i.test(path) || path.startsWith('//')) return whole;
      const name = decode(path);
      const relative = name.startsWith('/') ? null : before.relative(name, source);
      const old = relative ?? before.find(name, source);
      // 상대 경로로 쓴 링크는 GitHub와 에이전트도 따라가므로 상대 경로로 계속 맞아야 한다.
      const now = relative ? after.relative(name, newSource) : after.find(name, newSource);
      if (!old || now === moved(old)) return whole;
      if (codeRanges(all).some(([from, to]) => from <= at && at < to)) return whole;
      const next = keepExtension(name, relative ? relativePath(newSource, moved(old), name.startsWith('./')) : (name.startsWith('/') ? '/' : '') + moved(old));
      return open + (bracket ? `<${next}${suffix}>` : encode(next) + suffix);
    });
}

/** source 문서에서 path를 가리키는 가장 짧은 위키 링크의 이름. 링크로 쓸 수 없는 이름이면 null. */
export function linkName(path: string, source: string, files: FileIndex): string | null {
  const name = wikiTarget('', path, source, files);
  return /[[\]|#^]/.test(name) ? null : name;
}

function wikiTarget(name: string, path: string, source: string, after: FileIndex): string {
  if (/^\.\.?\//.test(name)) return keepExtension(name, relativePath(source, path, true));
  const short = keepExtension(name, path.slice(path.lastIndexOf('/') + 1));
  if (!name.includes('/') && after.find(short, source) === path) return short;
  return keepExtension(name, path);
}

const keepExtension = (written: string, path: string) => (/\.md$/i.test(written) ? path : path.replace(/\.md$/, ''));

function relativePath(source: string, path: string, dotted: boolean): string {
  const from = folderOf(source).split('/').slice(0, -1);
  const to = path.split('/');
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  const up = '../'.repeat(from.length - same);
  return (up || (dotted ? './' : '')) + to.slice(same).join('/');
}

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

const encode = (path: string) => path.replace(/[%\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/** 코드 안의 [[글자]]는 링크가 아니다. */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?^ {0,3}\1[`~]*[ \t]*\r?$|[\s\S]*)|(?<!`)(`+)(?!`)[^\n]*?[^`\n]\2(?!`)/gm)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

export type LinkTarget =
  | { kind: 'external'; url: string }
  | { kind: 'file'; path: string; hash: string }
  /** 아직 없는 문서. 열어서 글을 쓰면 만들어진다. */
  | { kind: 'new'; path: string; hash: string };

/** 문서 안의 링크가 여는 곳. 열 수 없는 링크는 null이다. */
export function linkTarget(link: { wiki: boolean; target: string }, source: string, files: FileIndex): LinkTarget | null {
  const target = link.target.trim();
  if (!link.wiki && /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) {
    return /^(?:https?|mailto):/i.test(target) ? { kind: 'external', url: target } : null;
  }
  const at = target.indexOf('#');
  const clean = (part: string) => (link.wiki ? part : decode(part)).trim();
  const name = clean(at < 0 ? target : target.slice(0, at));
  const hash = at < 0 ? '' : clean(target.slice(at + 1));
  if (!name) return hash ? { kind: 'file', path: source, hash } : null;

  const relative = link.wiki || name.startsWith('/') ? null : files.relative(name, source);
  const path = relative ?? files.find(name, source);
  if (path) return { kind: 'file', path, hash };
  if (!link.wiki || isImage(name)) return null;
  const made = newDocPath(name.includes('/') ? folderOf(name) : folderOf(source), name.slice(name.lastIndexOf('/') + 1));
  return 'path' in made ? { kind: 'new', path: made.path, hash } : null;
}

/** 링크의 # 뒤가 가리키는 줄 번호(0부터). 제목이나 ^블록 이름을 찾는다. */
export function findHash(lines: string[], hash: string): number {
  const last = hash.slice(hash.lastIndexOf('#') + 1).trim();
  if (last.startsWith('^')) return lines.findIndex((line) => line.trimEnd().endsWith(last));
  // GitHub는 띄어쓰기를 -로 바꾸고 문장 부호를 뺀 이름을 쓴다.
  const key = (text: string) => text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return lines.findIndex((line) => /^#{1,6}\s/.test(line) && key(line) === key(last));
}

/** 가리키는 파일이 없는 링크. 웹 주소는 보지 않는다. */
export function brokenLinks(text: string, source: string, files: FileIndex): string[] {
  const code = codeRanges(text);
  const found: string[] = [];
  for (const [pattern, wiki] of [[WIKILINK, true], [MARKDOWN_LINK, false]] as const) {
    for (const match of text.matchAll(pattern)) {
      if (code.some(([from, to]) => from <= match.index && match.index < to)) continue;
      const target = match[2]!.replace(/^<|>$/g, '');
      if (!wiki && /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(target)) continue;
      if (linkTarget({ wiki, target }, source, files)?.kind !== 'file') found.push(target);
    }
  }
  return found;
}
