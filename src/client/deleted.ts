import type { DeletedDoc, DeletedDocs } from '../shared/protocol.ts';
import { folderOf, titleOf } from '../shared/path.ts';
import { ago } from '../shared/time.ts';
import { docUrl } from './docs.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 지운 문서를 보고 되살리는 창. top은 웹에 보여 주는 맨 위 폴더. */
export function setupDeleted(top: string) {
  const dialog = $<HTMLDialogElement>('#deleted-dialog');
  const list = $('#deleted-list');
  const error = $('#deleted-error');
  const note = $('#deleted-note');
  const fail = async (res: Response | null) => (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');

  const restore = async (path: string) => {
    error.textContent = '';
    const buttons = list.querySelectorAll('button');
    for (const button of buttons) button.disabled = true;
    note.textContent = `'${titleOf(path)}' 문서를 되살리는 중입니다.`;
    const res = await fetch('/api/deleted', { method: 'POST', body: JSON.stringify({ path }) }).catch(() => null);
    if (res?.ok) return void (location.href = docUrl(path));
    note.textContent = '';
    for (const button of buttons) button.disabled = false;
    await fail(res);
  };

  const row = ({ path, names, at }: DeletedDoc) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    const folder = folderOf(path).slice(top.length, -1);
    const about = [folder && `${folder} 폴더`, `${names.length ? `${names.join(', ')}, ` : ''}${ago(at, Date.now())} 삭제`].filter(Boolean).join(' · ');
    label.append(titleOf(path), Object.assign(document.createElement('small'), { textContent: about }));
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: '되살리기' });
    button.setAttribute('aria-label', `${path.slice(top.length).replace(/\.md$/, '')} 되살리기`);
    button.onclick = () => restore(path);
    item.append(label, button);
    return item;
  };

  let asked = 0;
  $('#deleted').onclick = async () => {
    const turn = ++asked;
    error.textContent = '';
    note.textContent = '지운 문서를 찾는 중입니다.';
    $('#deleted-more').hidden = true;
    list.replaceChildren();
    dialog.showModal();
    const res = await fetch('/api/deleted').catch(() => null);
    const found = res?.ok ? ((await res.json()) as DeletedDocs) : null;
    if (turn !== asked) return; // 그사이 창을 닫고 다시 열었다.
    note.textContent = '';
    if (!found) return void (await fail(res));
    if (!found.docs.length) note.textContent = found.more ? '최근에 지운 문서가 없습니다.' : '지운 문서가 없습니다.';
    list.replaceChildren(...found.docs.map(row));
    $('#deleted-more').hidden = !found.more;
  };
  $('#deleted-close').onclick = () => dialog.close();
}
