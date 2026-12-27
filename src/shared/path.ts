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

export const MAX_IMAGE_BYTES = 10_000_000;

/**
 * 문서에 넣을 그림의 경로. 폴더는 옵시디언의 첨부 파일 폴더 설정처럼 './'로 시작하면 문서가 있는 폴더부터 센다.
 * 이름만으로 그 그림을 가리킬 수 있게, 볼트에 같은 이름이 있으면 번호를 붙인다. 그림이 아니면 null.
 */
export function newImagePath(doc: string, folder: string, name: string, taken: (name: string) => boolean): string | null {
  const [, written, extension] = /^(.*?)(\.[^.]*)$/.exec(name.normalize('NFC')) ?? [];
  if (written === undefined || !isImage(name)) return null;
  const clean = written.replace(/[\\/:*?"<>|#^[\]\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 80).trim();
  // 화면을 캡처해 붙여 넣으면 브라우저가 모두 image.png라는 이름을 준다.
  const base = !clean || /^image$/i.test(clean) ? titleOf(doc) : clean;
  let file = base + extension!.toLowerCase();
  for (let n = 2; taken(file); n++) file = `${base} ${n}${extension!.toLowerCase()}`;
  return (folder.startsWith('.') ? folderOf(doc) + folderPrefix(folder.replace(/^\.\/?/, '')) : folderPrefix(folder)) + file;
}

/**
 * 사람이 입력한 폴더와 이름으로 새 문서 경로를 만든다.
 * 옵시디언 링크와 윈도우에서 쓸 수 없는 이름은 받지 않는다.
 */
export function newDocPath(folder: string, name: string): { path: string } | { error: string } {
  const parts = folder.split('/').map((part) => part.trim()).filter(Boolean);
  const title = name.trim().replace(/\.md$/i, '').trim();
  if (!title) return { error: '이름을 입력하세요' };
  // '3/4분기' 같은 이름이 말없이 폴더로 나뉘지 않게 한다.
  if (title.includes('/')) return { error: '이름에는 /를 쓸 수 없습니다. 폴더를 정하려면 아래 칸에 적어 주세요.' };
  const path = [...parts, `${title}.md`].join('/').normalize('NFC');
  return isNewDocPath(path) ? { path } : { error: '이름에 / \\ : * ? " < > | # ^ [ ] 를 쓰거나 점으로 시작하고 끝낼 수 없습니다' };
}

export function isNewDocPath(path: string): boolean {
  if (!isDocPath(path) || path !== path.normalize('NFC') || /[:*?"<>|#^[\]]/.test(path)) return false;
  return path.replace(/\.md$/, '').split('/').every((part) => part.trim() === part && !part.endsWith('.'));
}
