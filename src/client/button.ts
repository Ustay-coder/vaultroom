/** 목록이나 안내 안에 놓는 작은 단추. */
export function smallButton(text: string): HTMLButtonElement {
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: text });
  Object.assign(button.dataset, { variant: 'outline', size: 'sm' });
  return button;
}
