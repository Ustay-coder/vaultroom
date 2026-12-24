/** 볼트 안의 마크다운 문서만 연다. 숨김 폴더(.obsidian, .git, .github)와 상위 폴더 접근을 막는다. */
export function isDocPath(path: string): boolean {
  if (!path.endsWith('.md') || path.length > 500 || /[\\\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split('/').every((part) => part !== '' && !part.startsWith('.'));
}
