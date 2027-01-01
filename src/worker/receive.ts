import { answerLines, FLUSH, line } from './export.ts';
import { BadPack, BLOB, COMMIT, Input, isFolder, type Objects, PushRefused, type TreeEntry } from './objects.ts';
import { NO_COMMIT } from '../shared/pack.ts';

export const MAIN = 'refs/heads/main';
const SERVICE = 'git-receive-pack';

/** 밖에서 만든 커밋. */
export interface Pushed {
  id: string;
  tree: string;
  parents: string[];
  author: string;
  at: number;
  message: string;
}

/** git push에 답한다. accept는 올린 커밋을 기록에 넣고, 넣을 수 없으면 PushRefused를 던진다. */
export async function serveReceive(request: Request, objects: Objects, head: string, accept: (from: string, to: string) => void): Promise<Response> {
  if (request.method === 'GET') {
    return answerLines(SERVICE, 'advertisement', [line(`# service=${SERVICE}\n`), FLUSH, line(`${head} ${MAIN}\0report-status agent=vaultroom\n`), FLUSH]);
  }
  if (request.method !== 'POST' || !request.body) return new Response('not found\n', { status: 404 });
  const input = new Input(request.headers.get('content-encoding') === 'gzip' ? request.body.pipeThrough(new DecompressionStream('gzip')) : request.body);
  let commands: string[][] = [];
  try {
    commands = await readCommands(input);
    // 큰 묶음을 보내기 전에 접속되는지만 떠보는 요청이다.
    if (!commands.length) return answerLines(SERVICE, 'result', []);
    const [[from, to, ref]] = commands as [[string, string, string]];
    if (commands.length > 1 || ref !== MAIN) throw new PushRefused('main 브랜치 하나만 올릴 수 있습니다');
    if (to === NO_COMMIT) throw new PushRefused('main 브랜치는 지울 수 없습니다');
    await objects.unpack(input);
    accept(from, to);
  } catch (error) {
    if (!(error instanceof BadPack)) throw error;
    console.error('push refused', error.message);
    // 다 받아야 보낸 쪽이 까닭을 읽는다.
    await input.drain();
    const why = error instanceof PushRefused ? error.message : '보낸 내용을 읽지 못했습니다';
    return answerLines(SERVICE, 'result', [line('unpack ok\n'), ...commands.map(([, , ref]) => line(`ng ${ref} ${why}\n`)), FLUSH]);
  }
  return answerLines(SERVICE, 'result', [line('unpack ok\n'), line(`ok ${MAIN}\n`), FLUSH]);
}

async function readCommands(input: Input): Promise<string[][]> {
  const commands: string[][] = [];
  for (;;) {
    const length = parseInt((await input.take(4)).toString('latin1'), 16);
    if (length === 0) break;
    if (!(length > 4) || commands.length > 100) throw new BadPack('bad command');
    const text = (await input.take(length - 4)).toString('utf8');
    if (text.startsWith('shallow ')) throw new PushRefused('일부 기록만 받은 폴더에서는 올릴 수 없습니다. git fetch --unshallow를 먼저 해 주세요');
    commands.push(text.split('\0')[0]!.trim().split(' '));
  }
  // 묶음의 확인값에는 명령이 들어가지 않는다.
  input.restartSum();
  return commands;
}

/** to에서 거슬러 올라가며 아직 모르는 커밋을 모은다. 앞선 커밋이 먼저 온다. */
export function newCommits(objects: Objects, to: string, known: (id: string) => boolean): Pushed[] {
  const found: Pushed[] = [];
  const read = new Map<string, Pushed>();
  const done = new Set<string>();
  const stack = [to];
  while (stack.length) {
    const id = stack.at(-1)!;
    if (done.has(id) || known(id)) {
      stack.pop();
      continue;
    }
    let commit = read.get(id);
    if (!commit) {
      commit = readCommit(objects, id);
      read.set(id, commit);
      stack.push(...commit.parents.toReversed());
      continue;
    }
    stack.pop();
    done.add(id);
    found.push(commit);
  }
  return found;
}

function readCommit(objects: Objects, id: string): Pushed {
  if (objects.find(id)?.type !== COMMIT) throw new PushRefused('앞선 기록이 빠져 있습니다. git fetch를 하고 다시 올려 주세요');
  const text = Buffer.from(objects.read(id)).toString('utf8');
  const end = text.indexOf('\n\n');
  const head = end < 0 ? text : text.slice(0, end);
  const tree = /^tree ([0-9a-f]{40})$/m.exec(head)?.[1];
  const author = /^author (.*?) ?<[^>]*> (\d+)/m.exec(head);
  if (!tree || !author) throw new BadPack('broken commit');
  return {
    id,
    tree,
    parents: [...head.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((match) => match[1]!),
    author: author[1] || '이름 없음',
    at: Number(author[2]),
    message: end < 0 ? '' : text.slice(end + 2).trimEnd(),
  };
}

const MODES = new Set(['40000', '100644', '100755', '120000']);

/** 폴더와 그 안의 모든 것이 제대로 들어왔는지 본다. 이미 본 것은 seen에 있다. */
export function checkTree(objects: Objects, tree: string, seen: Set<string>) {
  if (seen.has(tree)) return;
  seen.add(tree);
  for (const entry of objects.entries(tree)) {
    if (entry.mode === '160000') throw new PushRefused(`서브모듈은 올릴 수 없습니다: ${entry.name}`);
    if (!MODES.has(entry.mode) || ['', '.', '..'].includes(entry.name) || entry.name.includes('/') || entry.name.toLowerCase() === '.git') throw new PushRefused(`쓸 수 없는 파일 이름입니다: ${entry.name}`);
    if (isFolder(entry)) checkTree(objects, entry.id, seen);
    else if (!seen.has(entry.id)) {
      if (objects.find(entry.id)?.type !== BLOB) throw new BadPack(`missing ${entry.id}`);
      seen.add(entry.id);
    }
  }
}

export type Diff = Map<string, { before: string | null; after: string | null }>;

/** 두 폴더에서 내용이 다른 파일. */
export function diffTrees(folder: (tree: string) => TreeEntry[], before: string | null, after: string | null, prefix = '', found: Diff = new Map()): Diff {
  if (before === after) return found;
  const old = new Map(before ? folder(before).map((entry) => [entry.name, entry]) : []);
  const now = new Map(after ? folder(after).map((entry) => [entry.name, entry]) : []);
  for (const name of new Set([...old.keys(), ...now.keys()])) {
    const [a, b] = [old.get(name), now.get(name)];
    if (a && b && a.id === b.id && a.mode === b.mode) continue;
    const [aFolder, bFolder] = [a && isFolder(a) ? a.id : null, b && isFolder(b) ? b.id : null];
    if (aFolder || bFolder) diffTrees(folder, aFolder, bFolder, `${prefix}${name}/`, found);
    const [aFile, bFile] = [a && !aFolder ? a.id : null, b && !bFolder ? b.id : null];
    if (aFile || bFile) found.set(prefix + name, { before: aFile, after: bFile });
  }
  return found;
}

/**
 * 커밋이 바꾼 파일. 합치는 커밋은 어느 쪽과도 다른 파일만 바꾼 것으로 본다. 나머지는 다른 커밋이 이미 바꿨다.
 * 내용 그대로 이름만 바꾼 파일은 지운 것으로 치지 않는다.
 */
export function changesOf(diffs: Diff[]): { path: string; removed: boolean }[] {
  const [first, ...others] = diffs as [Diff, ...Diff[]];
  const changed = [...first].filter(([path]) => others.every((diff) => diff.has(path)));
  const added = new Set(changed.flatMap(([, { before, after }]) => (after && !before ? [after] : [])));
  return changed.map(([path, { before, after }]) => ({ path, removed: after === null && !added.has(before!) }));
}
