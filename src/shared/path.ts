/** 볼트 안의 마크다운 문서만 연다. 숨김 폴더(.obsidian, .git, .github)와 상위 폴더 접근을 막는다. */
export function isDocPath(path: string): boolean {
  return path.endsWith('.md') && isFilePath(path);
}

/** 숨김 폴더를 뺀 볼트의 모든 파일. */
export const isFilePath = (path: string) =>
  path.length <= 500 && !/[\\\u0000-\u001f\u007f]/.test(path) && path.split('/').every((part) => part !== '' && !part.startsWith('.'));

/** 웹에 보여 줄 폴더 안의 경로인가. 폴더가 비어 있으면 볼트 전체다. */
export const isInside = (path: string, folder: string) => path.normalize('NFC').startsWith(folderPrefix(folder));

/** '회사/팀/' 꼴로 맞춘다. 볼트 전체면 ''. */
export const folderPrefix = (folder: string) => folder.normalize('NFC').split('/').map((part) => part.trim()).filter(Boolean).map((part) => `${part}/`).join('');

export const isImage = (path: string) => /\.(?:png|jpe?g|gif|webp|avif|svg|bmp)$/i.test(path);

/** 맥과 윈도우는 대소문자와 한글 조합 방식만 다른 이름을 같은 파일로 본다. */
export const pathKey = (path: string) => path.normalize('NFC').toLowerCase();

export const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);
export const titleOf = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');

/**
 * 사람이 입력한 폴더와 이름으로 새 문서 경로를 만든다.
 * 옵시디언 링크와 윈도우에서 쓸 수 없는 이름은 받지 않는다.
 */
export function newDocPath(folder: string, name: string): { path: string } | { error: string } {
  const parts = folder.split('/').map((part) => part.trim()).filter(Boolean);
  const title = name.trim().replace(/\.md$/i, '').trim();
  if (!title) return { error: '이름을 입력하세요' };
  const path = [...parts, `${title}.md`].join('/').normalize('NFC');
  return isNewDocPath(path) ? { path } : { error: '이름에 / \\ : * ? " < > | # ^ [ ] 를 쓰거나 점으로 시작하고 끝낼 수 없습니다' };
}

export function isNewDocPath(path: string): boolean {
  if (!isDocPath(path) || path !== path.normalize('NFC') || /[:*?"<>|#^[\]]/.test(path)) return false;
  return path.replace(/\.md$/, '').split('/').every((part) => part.trim() === part && !part.endsWith('.'));
}
