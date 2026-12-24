import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brokenLinks, FileIndex } from '../src/shared/links.ts';
import { isDocPath, isFilePath, isNewDocPath, pathKey } from '../src/shared/path.ts';

/*
 * Git으로 동기화하는 옵시디언 볼트를 Vaultroom에 연결하기 전에 점검한다.
 * 파일을 읽기만 한다. 볼트와 저장소를 바꾸지 않고, 네트워크도 쓰지 않는다.
 */

interface Section {
  title: string;
  /** 왜 문제이고 무엇을 하면 되는지. */
  advice: string;
  items: string[];
  /** 이름 없이 볼 수 있는 원인별, 폴더별 개수. */
  breakdown?: string[];
}

export interface Report {
  summary: string[];
  /** 옮기기 전에 해결해야 문서를 잃지 않는 것. */
  blocking: Section[];
  /** 옮길 수 있지만 웹에서 다르게 보이는 것. */
  notes: Section[];
}

const MAX_DOC_BYTES = 1_000_000;

export function checkVault(vault: string): Report {
  // 사용자 설정과 상관없이 읽기만 하게 한다. 상태를 볼 때 인덱스 파일도 고치지 않는다.
  const git = (...args: string[]) =>
    execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', ...args], {
      cwd: vault,
      encoding: 'utf8',
      maxBuffer: 1 << 30,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  const tryGit = (...args: string[]) => {
    try {
      return git(...args).trim();
    } catch {
      return null;
    }
  };
  const list = (...args: string[]) => git('ls-files', '-z', ...args).split('\0').filter(Boolean);

  if (tryGit('rev-parse', '--is-inside-work-tree') !== 'true') throw new Error('Git으로 관리하는 폴더가 아닙니다');
  const files = [...new Set(list())].filter((path) => isFilePath(path) && existsSync(join(vault, path)));
  const docs = files.filter((path) => isDocPath(path) && !lstatSync(join(vault, path)).isSymbolicLink());
  const index = new FileIndex(files);

  const branch = tryGit('symbolic-ref', '--short', 'HEAD');
  const upstream = tryGit('rev-parse', '--abbrev-ref', '@{upstream}');
  // 주소에 토큰이 들어 있을 수 있어 저장소 이름만 꺼낸다.
  const repo = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(tryGit('remote', 'get-url', upstream?.split('/')[0] ?? 'origin') ?? '')?.[1];
  const fetched = join(vault, tryGit('rev-parse', '--git-path', 'FETCH_HEAD') ?? '');
  const fetchedAt = [fetched, tryGit('rev-parse', '--git-path', 'FETCH_HEAD') ?? ''].find((path) => path && existsSync(path));

  const summary = [
    `문서 ${docs.length}개, 첨부 파일 ${files.length - docs.length}개`,
    `GitHub 저장소: ${repo ?? '찾지 못함'} (브랜치 ${branch ?? '없음'})`,
    `원격 저장소를 마지막으로 확인한 때: ${fetchedAt ? statSync(fetchedAt).mtime.toLocaleString('ko-KR') : '기록 없음'}`,
  ];

  const blocking: Section[] = [];
  const notes: Section[] = [];
  const add = (to: Section[], title: string, advice: string, items: string[]) => {
    if (items.length) to.push({ title, advice, items });
  };

  const changed = git('status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--', '.')
    .split('\0')
    .filter(Boolean)
    .map((line) => line.slice(3));
  const lines = (output: string | null) => (output ? output.split('\n') : []);
  if (!repo) add(blocking, 'GitHub에 연결되지 않음', 'Vaultroom은 GitHub 저장소만 읽습니다. 비공개 저장소를 만들어 올려 주세요.', ['origin 주소가 github.com이 아닙니다']);
  add(blocking, '커밋하지 않은 수정', '이 컴퓨터에만 있는 내용입니다. 커밋하고 push해 주세요.', changed);
  add(blocking, 'Git에 추가하지 않은 파일', '웹에서는 보이지 않습니다. 필요한 파일이면 git add 해 주세요.', list('--others', '--exclude-standard').filter(isFilePath));
  if (upstream) {
    add(blocking, 'push하지 않은 커밋', '이 컴퓨터에만 있는 커밋입니다. push해 주세요.', lines(tryGit('log', '--format=%h %s', '@{upstream}..HEAD')));
    add(blocking, '아직 받지 않은 커밋', '다른 컴퓨터에서 올린 내용입니다. pull해 주세요.', lines(tryGit('log', '--format=%h %s', 'HEAD..@{upstream}')));
  } else add(blocking, '원격 브랜치와 연결되지 않음', '이 브랜치를 GitHub에 push해 주세요.', [branch ?? '브랜치가 아닌 커밋을 보고 있습니다']);
  add(
    blocking,
    '다른 브랜치에만 있는 커밋',
    '이 컴퓨터의 다른 브랜치에 있고 GitHub에는 없습니다. 필요한 내용인지 확인해 주세요.',
    lines(tryGit('log', '--format=%h %s', '--branches', '--not', 'HEAD', '--remotes')),
  );
  add(blocking, '임시로 넣어 둔 수정(stash)', '이 컴퓨터에만 있습니다. 필요하면 git stash pop으로 꺼내 커밋해 주세요.', lines(tryGit('stash', 'list')));

  const names = Map.groupBy(files, pathKey);
  add(
    blocking,
    '맥과 윈도우에서 같은 이름이 되는 파일',
    '대소문자나 한글 조합 방식만 다릅니다. 하나만 남기거나 이름을 바꿔 주세요.',
    [...names.values()].filter((same) => same.length > 1).map((same) => same.map((path) => (path === path.normalize('NFC') ? path : `${path} (자모 분리)`)).join(' / ')),
  );

  // 볼트 맨 위가 아니라 그 안의 폴더를 점검하면, 볼트 맨 위부터 적은 링크가 모두 깨져 보인다.
  const prefix = tryGit('rev-parse', '--show-prefix') ?? '';
  const folders = prefix.split('/').filter(Boolean);
  const above = folders.map((_, n) => ({ start: pathKey(`${folders.slice(n).join('/')}/`), up: folders.length - n, count: 0 }));
  /** 위 폴더를 볼트로 보면 이어지는 링크인가. */
  const worksFromAbove = (target: string) => {
    const root = above.find(({ start }) => pathKey(target).startsWith(start) && index.exact(target.normalize('NFC').slice(start.length).replace(/#.*$/, '')));
    if (root) root.count++;
    return root !== undefined;
  };

  const untracked = list('--others', '--exclude-standard').filter(isFilePath);
  const ignored = list('--others', '--ignored', '--exclude-standard').filter(isFilePath);
  const onDisk = new FileIndex([...files, ...untracked, ...ignored]);
  const reasons = new Map<string, number>();
  const sources = new Map<string, number>();
  const count = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  const explain = (target: string, source: string) => {
    const name = target.replace(/#.*$/, '').trim();
    if (/^(?:<?\/(?:Users|home|Volumes|private|tmp)\/|[a-z]:[\\/])/i.test(name)) return '컴퓨터의 절대 경로로 쓴 링크';
    const last = name.slice(name.lastIndexOf('/') + 1);
    if (onDisk.find(name, source)) return '이 컴퓨터에는 있지만 Git에 없는 파일';
    if (name.endsWith('/') || files.some((path) => pathKey(path).startsWith(`${pathKey(name)}/`))) return '파일이 아니라 폴더를 가리킴';
    if (name.includes('/') && onDisk.find(last, source)) return '같은 이름의 파일이 다른 폴더에 있음';
    return /\.[a-z\d]{1,5}$/i.test(last) && !/\.md$/i.test(last) ? '첨부 파일이 없음' : '그런 이름의 문서가 없음';
  };

  const texts = new Map<string, string>();
  const [conflicted, large, encoding, pointers, plugins, broken]: string[][] = [[], [], [], [], [], []];
  for (const path of docs) {
    const bytes = readFileSync(join(vault, path));
    if (bytes.length > MAX_DOC_BYTES) large!.push(`${path} (${(bytes.length / 1e6).toFixed(1)}MB)`);
    try {
      texts.set(path, new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      encoding!.push(path);
    }
  }
  for (const [path, text] of texts) {
    if (/^<{7} /m.test(text) && /^>{7} /m.test(text)) conflicted!.push(path);
    const used = new Set([...text.matchAll(/^ {0,3}(?:`{3,}|~{3,})\s*(dataviewjs|dataview|tasks|templater|button|kanban|excalidraw|query)\b/gm)].map((m) => m[1]!));
    if (used.size) plugins!.push(`${path} (${[...used].join(', ')})`);
    for (const target of brokenLinks(text, path, index)) {
      if (worksFromAbove(target)) continue;
      broken!.push(`${path} → ${target}`);
      count(reasons, explain(target, path));
      count(sources, path.split('/').slice(0, -1).slice(0, 2).join('/') || '맨 위 폴더');
    }
  }
  for (const path of files) {
    if (isDocPath(path)) continue;
    const file = join(vault, path);
    if (statSync(file).size < 1000 && readFileSync(file).toString('latin1').startsWith('version https://git-lfs.github.com/')) pointers!.push(path);
  }
  const lfs = new Set((tryGit('lfs', 'ls-files', '--name-only') ?? '').split('\n').filter((path) => files.includes(path)));
  for (const path of pointers!) lfs.add(path);

  add(blocking, '병합 충돌 표시가 남은 문서', '<<<<<<< 와 >>>>>>> 사이를 정리하고 커밋해 주세요.', conflicted!);
  add(blocking, '1MB가 넘는 문서', '웹에서 열 수 없습니다. 문서를 나눠 주세요.', large!);
  add(blocking, 'UTF-8이 아닌 문서', '웹에서 열 수 없습니다. UTF-8로 다시 저장해 주세요.', encoding!);

  add(notes, '깨진 링크', '가리키는 파일이 저장소에 없습니다. 옵시디언에서도 이미 끊겨 있거나, 파일이 Git에 올라가지 않은 경우입니다.', broken!);
  if (broken!.length) {
    const top = (counts: Map<string, number>, size: number) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, size).map(([key, n]) => `${key}: ${n}`);
    notes.at(-1)!.breakdown = ['원인', ...top(reasons, 7).map((line) => `  ${line}`), '링크가 있는 폴더 (많은 순)', ...top(sources, 8).map((line) => `  ${line}`)];
  }
  add(notes, 'Git이 무시하는 파일', '.gitignore 때문에 다른 컴퓨터와 웹에는 없습니다.', ignored);
  add(notes, 'Git LFS로 올린 파일', '웹에서 그림 대신 빈칸으로 보입니다.', [...lfs]);
  add(notes, '플러그인이 그리는 내용', '웹에서는 결과 대신 코드가 그대로 보입니다.', plugins!);
  add(notes, '캔버스 파일', '웹에서 열 수 없습니다. 파일은 그대로 남습니다.', files.filter((path) => path.endsWith('.canvas')));
  add(notes, '링크나 윈도우에서 문제가 되는 문서 이름', '열고 고칠 수는 있습니다. 이름을 바꾸는 편이 좋습니다.', docs.filter((path) => !isNewDocPath(path.normalize('NFC'))));
  add(notes, '켜 둔 커뮤니티 플러그인', '웹에서는 동작하지 않습니다. 꼭 필요한 것이 있는지 확인해 주세요.', communityPlugins(vault));
  const root = above.sort((a, b) => b.count - a.count)[0];
  if (root?.count) {
    const folder = resolve(vault, ...Array<string>(root.up).fill('..'));
    add(blocking, '볼트의 맨 위 폴더가 아님', `링크 ${root.count}개가 위 폴더부터 적혀 있습니다. 아래 폴더로 다시 점검해 주세요.`, [folder]);
  } else if (prefix) add(notes, '볼트가 저장소의 하위 폴더에 있음', '웹에는 저장소 전체가 보입니다. 볼트만 담은 저장소를 쓰는 편이 좋습니다.', [prefix]);
  return { summary, blocking, notes };
}

function communityPlugins(vault: string): string[] {
  try {
    const names: unknown = JSON.parse(readFileSync(join(vault, '.obsidian/community-plugins.json'), 'utf8'));
    return Array.isArray(names) ? names.map(String) : [];
  } catch {
    return [];
  }
}

/** 문서 이름 없이 항목과 개수만. 다른 사람에게 보낼 때 쓴다. */
export function renderCounts({ summary, blocking, notes }: Report): string {
  const lines = (sections: Section[]) => (sections.length ? sections.flatMap(({ title, items, breakdown = [] }) => [`- ${title}: ${items.length}`, ...breakdown.map((line) => `  ${line}`)]) : ['- 없음']);
  return [summary[0], '', '# 옮기기 전에 정리할 것', ...lines(blocking), '', '# 알아 둘 것', ...lines(notes)].join('\n');
}

export function render({ summary, blocking, notes }: Report, limit: number): string {
  const count = (sections: Section[]) => sections.reduce((sum, section) => sum + section.items.length, 0);
  const section = ({ title, advice, items, breakdown = [] }: Section) => [
    `## ${title} (${items.length})`,
    advice,
    ...breakdown,
    ...items.slice(0, limit).map((item) => `- ${item.replace(/[\u0000-\u001f\u007f]/g, '?')}`),
    ...(items.length > limit ? [`- 외 ${items.length - limit}개. 모두 보려면 끝에 --all을 붙이세요.`] : []),
    '',
  ];
  return [
    ...summary,
    '',
    `# 옮기기 전에 정리할 것: ${count(blocking) || '없음'}`,
    '',
    ...blocking.flatMap(section),
    `# 알아 둘 것: ${count(notes) || '없음'}`,
    '',
    ...notes.flatMap(section),
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const vault = args.find((arg) => !arg.startsWith('--'));
  if (!vault || !existsSync(vault)) {
    console.error('볼트 폴더를 적어 주세요. 예: npm run check-vault -- ~/Documents/볼트');
    process.exit(2);
  }
  try {
    const report = checkVault(resolve(vault));
    console.log(args.includes('--counts') ? renderCounts(report) : render(report, args.includes('--all') ? Infinity : 20));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
