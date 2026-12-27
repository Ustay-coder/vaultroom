import type { Edit } from '../shared/protocol.ts';
import { ago } from '../shared/time.ts';

let shown: Edit | null = null;

/** 문서 위에 마지막으로 고친 사람과 시각을 적는다. */
export function showEdit(edit: Edit | null) {
  shown = edit;
  render();
}

function render() {
  const line = document.querySelector<HTMLElement>('#edited')!;
  if (!shown) return line.replaceChildren();
  const { names, at } = shown;
  const who = names.length ? `${names.join(', ')}, ` : '';
  if (at === null) return line.replaceChildren(`마지막 수정: ${who}저장 전`);
  const time = document.createElement('time');
  time.dateTime = new Date(at).toISOString();
  time.title = new Date(at).toLocaleString('ko', { dateStyle: 'long', timeStyle: 'short' });
  time.textContent = ago(at, Date.now());
  line.replaceChildren(`마지막 수정: ${who}`, time);
}

setInterval(render, 60_000);
