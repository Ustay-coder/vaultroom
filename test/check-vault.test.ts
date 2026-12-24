import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { checkVault, render, renderCounts } from '../scripts/check-vault.ts';

let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

function vault(files: Record<string, string | Buffer>) {
  root = mkdtempSync(join(tmpdir(), 'check-vault-'));
  const remote = join(root, 'remote.git');
  const local = join(root, '볼트');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: local, stdio: 'pipe' });
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(local, path)), { recursive: true });
    writeFileSync(join(local, path), content);
  };
  mkdirSync(local);
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git('init', '-q', '-b', 'main');
  for (const [path, content] of Object.entries(files)) write(path, content);
  git('add', '-A');
  git('commit', '-qm', '처음');
  git('remote', 'add', 'origin', remote);
  git('push', '-qu', 'origin', 'main');
  // 주소에 들어 있는 토큰이 보고서에 나오면 안 된다.
  git('remote', 'set-url', 'origin', 'https://x:secret-token@github.com/team/notes.git');
  return { local, git, write };
}
const titles = (sections: { title: string; items: string[] }[]) => Object.fromEntries(sections.map((s) => [s.title, s.items]));

test('문제가 없는 볼트는 정리할 것이 없다고 한다', () => {
  const { local } = vault({ '홈.md': '[[채용]] ![[그림.png]] [웹](https://a.b) `[[코드]]`', '인사/채용.md': '글', '그림.png': 'x', '.obsidian/app.json': '{}' });
  const report = checkVault(local);
  expect([report.blocking, report.notes]).toEqual([[], []]);
  expect(render(report, 20)).toContain('문서 2개, 첨부 파일 1개');
  expect(render(report, 20)).toContain('team/notes');
  expect(render(report, 20)).not.toContain('secret-token');
});

test('이 컴퓨터에만 있는 내용을 모두 찾고 볼트는 건드리지 않는다', () => {
  const { local, git, write } = vault({ '가.md': '가', '나.md': '나', '다.md': '다', '.gitignore': '비밀.md\n' });
  write('다.md', '넣어 둔 수정');
  git('stash');
  git('switch', '-qc', '실험');
  write('라.md', '라');
  git('add', '-A');
  git('commit', '-qm', '실험 글');
  git('switch', '-q', 'main');
  write('나.md', '커밋만 함');
  git('commit', '-qam', '나 고침');
  write('가.md', '고치는 중');
  write('새 글.md', '새 글');
  write('비밀.md', '무시됨');

  const before = readFileSync(join(local, '.git/index'));
  const { blocking, notes } = checkVault(local);
  expect(readFileSync(join(local, '.git/index')).equals(before)).toBe(true);
  const found = titles(blocking);
  expect(found['커밋하지 않은 수정']).toEqual(['가.md']);
  expect(found['Git에 추가하지 않은 파일']).toEqual(['새 글.md']);
  expect(found['push하지 않은 커밋']).toEqual([expect.stringContaining('나 고침')]);
  expect(found['다른 브랜치에만 있는 커밋']).toEqual([expect.stringContaining('실험 글')]);
  expect(found['임시로 넣어 둔 수정(stash)']).toHaveLength(1);
  expect(titles(notes)['Git이 무시하는 파일']).toEqual(['비밀.md']);
});

test('웹에서 열 수 없거나 다르게 보일 문서를 찾는다', () => {
  const { local } = vault({
    '링크.md': '[[없음]] [[대상#절]] [글](사라짐.md) ![[없는 그림.png]] [[보드.canvas]]',
    '대상.md': '```dataview\nLIST\n```',
    '충돌.md': '<<<<<<< HEAD\n가\n=======\n나\n>>>>>>> main\n',
    '큰 글.md': 'a'.repeat(1_100_000),
    '옛 글.md': Buffer.from([0xb0, 0xa1]),
    '질문?.md': '글',
    '보드.canvas': '{}',
    '사진.png': 'version https://git-lfs.github.com/spec/v1\noid sha256:0\nsize 1\n',
    '.obsidian/community-plugins.json': '["dataview"]',
  });
  const report = checkVault(local);
  expect(titles(report.blocking)).toEqual({ '병합 충돌 표시가 남은 문서': ['충돌.md'], '1MB가 넘는 문서': ['큰 글.md (1.1MB)'], 'UTF-8이 아닌 문서': ['옛 글.md'] });
  expect(titles(report.notes)).toEqual({
    '깨진 링크': ['링크.md → 없음', '링크.md → 없는 그림.png', '링크.md → 사라짐.md'],
    'Git LFS로 올린 파일': ['사진.png'],
    '플러그인이 그리는 내용': ['대상.md (dataview)'],
    '캔버스 파일': ['보드.canvas'],
    '링크나 윈도우에서 문제가 되는 문서 이름': ['질문?.md'],
    '켜 둔 커뮤니티 플러그인': ['dataview'],
  });
});

test('볼트 안쪽 폴더를 점검하면 링크가 깨졌다고 하지 않고 맨 위 폴더를 알려 준다', () => {
  const { local } = vault({ '회사/팀/가.md': '[[회사/팀/나|나]] ![[회사/팀/그림.png]] [[회사/팀/나#절]] [[회사/팀/없음]]', '회사/팀/나.md': '글', '회사/팀/그림.png': 'x' });
  const inner = checkVault(join(local, '회사/팀'));
  expect(titles(inner.blocking)).toEqual({ '볼트의 맨 위 폴더가 아님': [local] });
  expect(inner.blocking[0]!.advice).toContain('링크 3개');
  expect(titles(inner.notes)).toEqual({ '깨진 링크': ['가.md → 회사/팀/없음'] });

  const top = checkVault(local);
  expect(top.blocking).toEqual([]);
  expect(renderCounts(top)).toBe('문서 2개, 첨부 파일 1개\n\n# 옮기기 전에 정리할 것\n- 없음\n\n# 알아 둘 것\n- 깨진 링크: 1\n  원인\n    그런 이름의 문서가 없음: 1\n  링크가 있는 폴더 (많은 순)\n    회사/팀: 1');
});

test('깨진 링크를 원인별로 센다', () => {
  const { local, write } = vault({ '가.md': '[[안 올림]] [[옛 폴더/나]] [[폴더]] [[폴더/]] [[없음]] ![[없음.png]] [나](/Users/a/나.md) [[id]](/Users/a/[id])', '폴더/나.md': '글' });
  write('안 올림.md', '글');
  const links = checkVault(local).notes.find((section) => section.title === '깨진 링크')!;
  expect(links.breakdown!.slice(1, 7).map((line) => line.trim()).sort()).toEqual(
    ['그런 이름의 문서가 없음: 1', '같은 이름의 파일이 다른 폴더에 있음: 1', '이 컴퓨터에는 있지만 Git에 없는 파일: 1', '첨부 파일이 없음: 1', '파일이 아니라 폴더를 가리킴: 2', '컴퓨터의 절대 경로로 쓴 링크: 2'].sort(),
  );
});
