/** 제목, 설명, 복사할 글과 복사 버튼을 한 묶음으로 만든다. */
export function copyBlock(title: string, help: string, action: string, text: string): HTMLElement {
  const block = Object.assign(document.createElement('div'), { className: 'copy' });
  const heading = Object.assign(document.createElement('h3'), { textContent: title });
  const note = Object.assign(document.createElement('span'), { role: 'status' });
  const button = Object.assign(document.createElement('button'), { type: 'button', textContent: action });
  const code = Object.assign(document.createElement('pre'), { textContent: text });
  let timer: ReturnType<typeof setTimeout> | undefined;
  button.onclick = async () => {
    clearTimeout(timer);
    note.textContent = '';
    try {
      await navigator.clipboard.writeText(text);
      note.textContent = '복사했습니다';
      timer = setTimeout(() => (note.textContent = ''), 3000);
    } catch {
      // https가 아니거나 브라우저가 막으면, 바로 직접 복사할 수 있게 글을 선택해 둔다.
      getSelection()?.selectAllChildren(code);
      note.textContent = '복사하지 못했습니다. 선택된 글을 직접 복사해 주세요.';
    }
  };
  const head = document.createElement('div');
  head.append(heading, note, button);
  block.append(head);
  if (help) block.append(Object.assign(document.createElement('p'), { textContent: help }));
  block.append(code);
  return block;
}
