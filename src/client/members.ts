import type { MemberList } from '../shared/protocol.ts';
import { confirmButton } from './confirm.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 들어올 수 있는 사람을 추가하고 빼는 창. 관리자에게만 보인다. */
export function setupMembers() {
  const dialog = $<HTMLDialogElement>('#members-dialog');
  const form = $<HTMLFormElement>('#members-form');
  const input = $<HTMLInputElement>('#member-email');
  const submit = form.querySelector('button')!;
  const error = $('#members-error');
  const note = $('#members-note');
  const send = (method: string, body?: unknown) => fetch('/api/members', body ? { method, body: JSON.stringify(body) } : { method }).catch(() => null);
  const fail = async (res: Response | null) => (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');

  const refresh = async () => {
    const res = await send('GET');
    if (!res?.ok) return void (await fail(res));
    const { admins, domain, members } = (await res.json()) as MemberList;
    $('#members-domain').textContent = domain ? `@${domain} 회사 계정은 추가하지 않아도 모두 들어올 수 있습니다.` : '';
    $('#members-list').replaceChildren(
      ...admins.map((email) => row(email, '관리자')),
      ...members.map(({ email, addedBy, createdAt }) =>
        row(
          email,
          `${addedBy} 추가, ${new Date(createdAt).toLocaleDateString('ko')}`,
          confirmButton(email, '빼기', '정말 빼기', async () => {
            error.textContent = note.textContent = '';
            const gone = await send('DELETE', { email });
            if (!gone?.ok) return void (await fail(gone));
            await refresh();
            note.textContent = `${email} 계정을 뺐습니다. 열어 둔 화면과 에이전트 연결도 끊었습니다.`;
            input.focus();
          }),
        ),
      ),
    );
  };

  $('#members').hidden = false;
  $('#members').onclick = () => {
    error.textContent = note.textContent = '';
    form.reset();
    dialog.showModal();
    void refresh();
  };
  $('#members-close').onclick = () => dialog.close();
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.textContent = note.textContent = '';
    submit.disabled = true;
    const res = await send('POST', { email: input.value });
    submit.disabled = false;
    if (!res?.ok) return void (await fail(res));
    const { email } = (await res.json()) as { email: string };
    note.textContent = `${email} 계정을 추가했습니다. 초대 메일은 가지 않으니 이 주소를 알려 주세요: ${location.origin}`;
    form.reset();
    await refresh();
  };
}

function row(email: string, about: string, button?: HTMLButtonElement) {
  const item = document.createElement('li');
  const label = document.createElement('span');
  label.append(email, Object.assign(document.createElement('small'), { textContent: about }));
  item.append(label, ...(button ? [button] : []));
  return item;
}
