import { folderPrefix, pathKey } from './path.ts';

export interface NewFolder {
  /** 이미 있는 데까지의 폴더. 맨 위면 ''. */
  inside: string;
  /** 새로 생기는 나머지. */
  made: string;
  /** 잘못 적은 것이라면 원래 적으려 했을 만한 폴더. */
  similar: string[];
}

/**
 * 사람이 적은 폴더가 이미 있으면 목록에 있는 이름으로, 없으면 무엇이 새로 생기는지 돌려준다.
 * known은 '회의/정기' 꼴의 폴더 전부. top은 웹에 보여 주는 맨 위 폴더로, known에는 들어 있지 않다.
 */
export function findFolder(typed: string, known: string[], top = ''): { folder: string } | NewFolder {
  const byKey = new Map(known.map((folder) => [pathKey(folder), folder.normalize('NFC')]));
  const parts = folderPrefix(typed).split('/').slice(0, -1);
  let depth = parts.length;
  while (depth && !byKey.has(pathKey(parts.slice(0, depth).join('/')))) depth--;
  const inside = byKey.get(pathKey(parts.slice(0, depth).join('/'))) ?? '';
  if (depth === parts.length) return { folder: inside };

  const folder = parts.join('/');
  const similar = closest(folder, parts.slice(depth).join('/'), byKey);
  // '회으/새 폴더'처럼 앞쪽만 틀리고 그 아래는 정말 새 폴더일 수 있다.
  const rest = parts.slice(depth + 1).join('/');
  if (rest) similar.push(...closest(parts.slice(0, depth + 1).join('/'), parts[depth]!, byKey).map((start) => `${start}/${rest}`));
  // 웹에는 안 보이는 맨 위 폴더까지 적었다.
  if (top && pathKey(`${folder}/`).startsWith(pathKey(top))) similar.unshift(...[byKey.get(pathKey(folder).slice(pathKey(top).length))].filter((f) => f !== undefined));
  return { inside, made: parts.slice(depth).join('/'), similar: [...new Set(similar)].slice(0, 3) };
}

/** 한글은 자모로 풀어 '회으'와 '회의'를 한 글자가 아니라 한 획 차이로 본다. */
const letters = (text: string) => text.toLowerCase().normalize('NFD').replace(/[^\p{L}\p{M}\p{N}/]+/gu, '');

/** missing은 typed에서 없는 부분. 맞게 적은 위쪽 폴더가 길다고 틀린 이름을 더 봐주지 않는다. */
function closest(typed: string, missing: string, known: Map<string, string>): string[] {
  const depth = typed.split('/').length;
  const want = letters(typed);
  const size = letters(missing).replaceAll('/', '').length;
  if (!size) return [];
  const found: { folder: string; far: number }[] = [];
  for (const folder of known.values()) {
    // 위쪽 폴더를 빼고 적었을 수 있으니 끝에서부터 같은 단계만 견준다.
    const have = letters(folder.split('/').slice(-depth).join('/'));
    const far = distance(want, have);
    if (far <= Math.max(1, Math.round(size * 0.3))) found.push({ folder, far });
    else if ([...typed].length > 1 && have.includes(want)) found.push({ folder, far: want.length });
  }
  return found.sort((a, b) => a.far - b.far || a.folder.length - b.folder.length).map(({ folder }) => folder);
}

/** 한 글자 넣기, 빼기, 바꾸기를 몇 번 해야 같아지는가. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, n) => n);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}
