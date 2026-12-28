const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 옵시디언 플러그인을 이 사이트에 연결하는 창. 볼트를 옮길 수 있는 사람에게만 보인다. */
export function setupImport(repo: string) {
  const dialog = $<HTMLDialogElement>('#import-dialog');
  const submit = $<HTMLButtonElement>('#import-open');
  const [error, note] = [$('#import-error'), $('#import-note')];
  const show = () => {
    error.textContent = note.textContent = '';
    dialog.showModal();
  };

  for (const id of ['#import', '#first-import']) {
    $(id).hidden = false;
    $(id).onclick = show;
  }
  $('#import-close').onclick = () => dialog.close();
  submit.onclick = async () => {
    error.textContent = note.textContent = '';
    submit.disabled = true;
    const res = await fetch('/api/import-code', { method: 'POST' }).catch(() => null);
    submit.disabled = false;
    if (!res?.ok) return void (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');
    const { code } = (await res.json()) as { code: string };
    location.href = `obsidian://vaultroom?${new URLSearchParams({ url: location.origin, code, repo })}`;
    note.textContent = '옵시디언에서 이어서 하세요. 창이 나오지 않으면 플러그인을 켰는지 확인하고 다시 눌러 주세요.';
  };

  // 플러그인에서 다시 옮기려고 왔다.
  const here = new URL(location.href);
  if (!here.searchParams.has('import')) return;
  here.searchParams.delete('import');
  history.replaceState(null, '', here);
  show();
}
