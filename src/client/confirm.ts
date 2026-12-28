import { smallButton } from './button.ts';

/** 한 번 더 눌러야 실행되는 버튼. 되돌리기 어려운 일을 잘못 누르지 않게 한다. */
export function confirmButton(target: string, text: string, sure: string, run: () => Promise<void>): HTMLButtonElement {
  const button = smallButton(text);
  button.setAttribute('aria-label', `${target} ${text}`);
  button.onclick = async () => {
    if (button.dataset['sure'] === undefined) {
      button.dataset['sure'] = '';
      button.dataset['variant'] = 'destructive';
      button.textContent = sure;
      button.setAttribute('aria-label', `${target} ${sure}`);
      return;
    }
    button.disabled = true;
    await run();
    button.disabled = false;
  };
  return button;
}
