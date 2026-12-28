import { findFolder } from '../shared/folders.ts';
import { FileIndex } from '../shared/links.ts';
import { folderOf, isDocPath, newDocPath, titleOf } from '../shared/path.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const REFRESH_MS = 15_000;
/** 저장소가 응답하지 않을 때 목록을 기다리느라 문서까지 늦게 열지 않는다. */
const LIST_WAIT_MS = 3_000;
const OPEN_KEY = 'vaultroom-open-folders';
const SCROLL_KEY = 'vaultroom-list-scroll';

export const docUrl = (path: string) => `/?doc=${encodeURIComponent(path)}`;

export interface Docs {
  /** 목록을 아직 못 읽었으면 null. */
  has(path: string): boolean | null;
  /** 링크와 이미지를 찾을 파일 목록. */
  files(): FileIndex;
  onChange(run: () => void): void;
  setCurrent(path: string): void;
  refresh(): Promise<void>;
  askRename(path: string): void;
  askDelete(path: string): void;
}

const byName = new Intl.Collator('ko', { numeric: true }).compare;

/** top은 웹에 보여 주는 맨 위 폴더('회사/' 꼴, 전체면 ''). 화면에는 그 아래부터 보인다. */
export async function showDocs(top: string): Promise<Docs> {
  let docs: string[] | null = null;
  let current = '';
  let shown = '';
  let index = new FileIndex([]);
  let changed = () => {};
  // 문서를 열 때마다 화면을 새로 읽으므로 펼친 폴더와 목록의 위치를 탭에 적어 둔다.
  const opened = new Set<string>(JSON.parse(sessionStorage.getItem(OPEN_KEY) ?? '[]') as string[]);
  const keepOpened = () => sessionStorage.setItem(OPEN_KEY, JSON.stringify([...opened]));
  const openTo = (path: string) => {
    for (const folder of foldersAbove(path, top)) opened.add(folder);
    keepOpened();
  };
  const sidebar = $('#sidebar');
  let scrolled = Number(sessionStorage.getItem(SCROLL_KEY));
  let reveal = false;
  sidebar.addEventListener('scroll', () => {
    if (!sidebar.clientHeight) return; // 휴대폰에서 목록을 닫으면 위치가 0이 된다.
    scrolled = sidebar.scrollTop;
    sessionStorage.setItem(SCROLL_KEY, String(scrolled));
  });
  /** 보던 위치로 돌아가고, 문서를 막 열었는데 목록에서 안 보이면 보이는 데까지 옮긴다. */
  const place = () => {
    if (!docs || !sidebar.clientHeight) return;
    sidebar.scrollTop = scrolled;
    if (!reveal) return;
    reveal = false;
    const link = sidebar.querySelector('[aria-current]');
    if (!link || link.closest('details:not([open])')) return;
    const [box, row] = [sidebar.getBoundingClientRect(), link.getBoundingClientRect()];
    // scrollIntoView는 휴대폰에서 본문까지 함께 움직인다.
    if (row.top < box.top || row.bottom > box.bottom) sidebar.scrollTop += row.top - box.top - (box.height - row.height) / 2;
  };

  /** 목록에 보이는 폴더. */
  const allFolders = () => new Set((docs ?? []).flatMap((doc) => foldersAbove(doc, top)));
  /** 폴더 칸에 고를 수 있는 이름. 목록을 아직 못 읽었으면 null. */
  const folderNames = () => docs && [...allFolders()].sort(byName).map((folder) => folder.slice(top.length, -1));

  const render = () => {
    const folders = allFolders();
    $('#folders').replaceChildren(...(folderNames() ?? []).map((value) => Object.assign(document.createElement('option'), { value })));

    const list = (parent: string): HTMLUListElement => {
      const ul = document.createElement('ul');
      for (const folder of [...folders].filter((f) => folderOf(f.slice(0, -1)) === parent).sort(byName)) {
        const details = document.createElement('details');
        details.open = opened.has(folder);
        const summary = document.createElement('summary');
        summary.textContent = folder.slice(parent.length, -1);
        summary.addEventListener('click', () => {
          if (details.open) opened.delete(folder);
          else opened.add(folder);
          keepOpened();
        });
        details.append(summary, list(folder));
        const rename = Object.assign(document.createElement('button'), { type: 'button', textContent: '✎', title: '폴더 이름 바꾸기' });
        rename.className = 'rename-folder';
        rename.setAttribute('aria-label', `${folder.slice(top.length, -1)} 폴더 이름 바꾸기`);
        rename.onclick = () => askRenameFolder(folder.slice(0, -1));
        const item = wrap(details);
        item.append(rename);
        ul.append(item);
      }
      for (const doc of (docs ?? []).filter((d) => folderOf(d) === parent).sort((a, b) => byName(titleOf(a), titleOf(b)))) {
        const a = document.createElement('a');
        a.href = docUrl(doc);
        a.textContent = titleOf(doc);
        if (doc === current) a.setAttribute('aria-current', 'page');
        ul.append(wrap(a));
      }
      return ul;
    };
    $('#tree').replaceChildren(list(top));
    if (reveal) place();
  };

  const note = (text: string, problem = false) => {
    const element = $('#list-note');
    element.classList.toggle('problem', problem);
    // 같은 안내를 다시 넣으면 화면 낭독기가 확인할 때마다 되풀이해 읽는다.
    if (element.textContent !== text) element.textContent = text;
  };
  const staleNote = (where: string) => `${where} 연결하지 못해 마지막으로 읽은 목록을 보여 줍니다. 연결되면 저절로 새로 읽습니다.`;

  const refresh = async () => {
    const res = await fetch('/api/docs').catch(() => null);
    if (!res?.ok) {
      if (res?.status === 401) return note('로그인이 끝났습니다. 새로고침해 다시 들어와 주세요.');
      if (res?.status === 422) return note(await res.text(), true); // 기다려도 풀리지 않는다.
      const where = res?.status === 502 ? '저장소에' : '서버에';
      return note(docs ? staleNote(where) : `${where} 연결하지 못해 목록을 불러오지 못했습니다. 문서는 지워지지 않았고, 연결되면 저절로 나타납니다.`, true);
    }
    const { files, stale } = (await res.json()) as { files: string[]; stale: boolean };
    if (stale) note(staleNote('저장소에'), true);
    else note(files.some(isDocPath) ? '' : '아직 문서가 없습니다.');
    if (JSON.stringify(files) === shown) return;
    shown = JSON.stringify(files);
    docs = files.filter(isDocPath);
    index = new FileIndex(files);
    render();
    changed();
  };

  const askRenameFolder = (path: string) => {
    const help = '안에 있는 문서와 그림이 함께 옮겨지고, 그 문서를 가리키던 링크도 고칩니다. 문서가 많으면 조금 걸립니다.';
    const parent = folderOf(path);
    const text = { title: '폴더 이름 바꾸기', submit: '바꾸기', submitNew: '새 폴더로 옮기기', help, name: path.slice(parent.length), folder: parent.slice(top.length, -1), labels: ['폴더 이름', '상위 폴더'] as const };
    ask(top, folderNames, text, async (doc) => {
      const to = doc.replace(/\.md$/, '');
      const res = await fetch('/api/folders', { method: 'PATCH', body: JSON.stringify({ path, to }) });
      if (!res.ok) return res;
      const { moved, relinked } = (await res.json()) as { moved: number; relinked: number };
      for (const folder of [...opened]) {
        if (!folder.startsWith(`${path}/`)) continue;
        opened.delete(folder);
        opened.add(to + folder.slice(path.length));
      }
      openTo(to);
      await refresh();
      note(`문서 ${moved}개를 옮겼습니다.${relinked ? ` 다른 문서 ${relinked}개의 링크도 고쳤습니다.` : ''}`);
      return res;
    });
  };

  $('#create').onclick = () =>
    ask(top, folderNames, { title: '새 문서', submit: '만들기', submitNew: '새 폴더에 만들기', help: '', name: '', folder: folderOf(current).slice(top.length, -1) }, async (path) => {
      const res = await send('POST', { path });
      if (res.ok) location.href = docUrl(path);
      return res;
    });
  const menu = $('#menu');
  const showList = (open: boolean) => {
    $('#app').classList.toggle('menu-open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (!open) return;
    menu.focus(); // 본문을 쓰던 중이면 화면 자판이 목록을 가리지 않게 내린다.
    place();
  };
  const listOpen = () => $('#app').classList.contains('menu-open');
  menu.onclick = () => showList(!listOpen());
  // 휴대폰에서는 목록이 본문을 덮으므로 목록 밖으로 나가면 닫는다. 목록에서 연 창은 #app 밖에 있어 걸리지 않는다.
  const leave = (event: Event) => {
    if (listOpen() && !(event.target as Element).closest('#sidebar, #menu')) showList(false);
  };
  $('#app').addEventListener('click', leave);
  $('#app').addEventListener('focusin', leave);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !listOpen() || document.querySelector('dialog[open]')) return;
    showList(false);
    menu.focus();
  });
  setInterval(() => document.visibilityState === 'visible' && void refresh(), REFRESH_MS);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void refresh());
  let waiting = 0;
  const slow = new Promise<void>((resolve) => {
    waiting = window.setTimeout(() => {
      note('목록을 불러오는 데 오래 걸리고 있습니다. 준비되면 저절로 나타납니다.', true);
      resolve();
    }, LIST_WAIT_MS);
  });
  await Promise.race([refresh().finally(() => clearTimeout(waiting)), slow]);

  return {
    has: (path) => docs && docs.includes(path),
    files: () => index,
    onChange: (run) => (changed = run),
    setCurrent(path) {
      current = path;
      reveal = true;
      openTo(path);
      render();
    },
    refresh,
    askRename(path) {
      const help = '이 문서를 가리키는 다른 문서의 링크도 함께 고칩니다.';
      ask(top, folderNames, { title: '이름 바꾸기', submit: '바꾸기', submitNew: '새 폴더로 옮기기', help, name: titleOf(path), folder: folderOf(path).slice(top.length, -1) }, async (to) => {
        const res = await send('PATCH', { path, to });
        // 열린 화면의 이름과 주소는 편집 서버가 알려 주는 대로 바뀐다.
        if (res.ok) await refresh();
        return res;
      });
    },
    askDelete(path) {
      const dialog = $<HTMLDialogElement>('#delete-dialog');
      const submit = $<HTMLButtonElement>('#delete-submit');
      const error = $('#delete-error');
      $('#delete-title').textContent = `'${titleOf(path)}' 문서를 삭제할까요?`;
      error.textContent = '';
      submit.disabled = false;
      submit.onclick = async () => {
        error.textContent = '';
        submit.disabled = true;
        const res = await send('DELETE', { path }).catch(() => null);
        submit.disabled = false;
        if (!res?.ok) return void (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');
        // 화면은 그대로 두어 잘못 지웠으면 바로 다시 만들 수 있게 한다.
        dialog.close();
        await refresh();
      };
      dialog.showModal();
    },
  };
}

/** path를 담은 폴더를 안쪽부터 top 바로 아래까지 돌려준다. */
function foldersAbove(path: string, top: string) {
  const folders: string[] = [];
  for (let folder = folderOf(path); folder.length > top.length; folder = folderOf(folder.slice(0, -1))) folders.push(folder);
  return folders;
}

function wrap(child: HTMLElement) {
  const li = document.createElement('li');
  li.append(child);
  return li;
}

const send = (method: string, body: unknown) => fetch('/api/docs', { method, body: JSON.stringify(body) });

function ask(
  top: string,
  folderNames: () => string[] | null,
  text: { title: string; submit: string; submitNew: string; help: string; name: string; folder: string; labels?: readonly [name: string, folder: string] },
  run: (path: string) => Promise<Response>,
) {
  const dialog = $<HTMLDialogElement>('#name-dialog');
  const form = dialog.querySelector('form')!;
  const submit = $<HTMLButtonElement>('#name-submit');
  const error = $('#name-error');
  const input = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
  $('#name-title').textContent = text.title;
  [$('#name-label').textContent, $('#folder-label').textContent] = text.labels ?? ['문서 이름', '폴더'];
  $('#name-help').textContent = text.help;
  submit.disabled = false;
  error.textContent = '';
  input('name').value = text.name;
  input('folder').value = text.folder;
  form.querySelector<HTMLButtonElement>('[value=cancel]')!.onclick = () => dialog.close();
  const note = $('#folder-note');
  /** 새로 만들겠다고 확인을 기다리는 폴더. 폴더 칸을 고치면 처음부터 다시 묻는다. */
  let asked: string | null = null;
  const reset = () => {
    asked = null;
    note.replaceChildren();
    submit.textContent = text.submit;
  };
  reset();
  input('folder').oninput = reset;
  /** 폴더 칸에 적은 폴더. 없던 폴더면 한 번 알리고 null을 돌려준다. */
  const confirmFolder = (): string | null => {
    const typed = input('folder').value;
    if (typed === text.folder || typed === asked) return typed;
    const names = folderNames();
    const found = findFolder(typed, names ?? [], top);
    if ('folder' in found) return found.folder;
    asked = typed;
    submit.textContent = text.submitNew;
    const where = found.inside ? `'${found.inside}' 폴더 안에 ` : '';
    const message = document.createElement('p');
    message.textContent = names
      ? `${where}'${found.made}' 폴더가 없습니다. 이대로 진행하면 새로 만듭니다.`
      : `목록을 아직 불러오지 못해 '${found.made}' 폴더가 있는지 모릅니다. 없으면 새로 만듭니다.`;
    note.replaceChildren(message);
    if (!found.similar.length) return null;
    const choices = document.createElement('div');
    choices.append(
      '혹시 이 폴더인가요?',
      ...found.similar.map((folder) => {
        const choice = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: folder });
        choice.dataset['variant'] = 'outline';
        choice.dataset['size'] = 'sm';
        choice.onclick = () => {
          input('folder').value = folder;
          reset();
          submit.focus();
        };
        return choice;
      }),
    );
    note.append(choices);
    return null;
  };
  // 두 번 누르거나 Enter를 누르고 있어도 안내를 못 본 채 새 폴더가 생기지 않게 한다.
  submit.onclick = (event) => void (event.detail > 1 && event.preventDefault());
  form.onkeydown = (event) => void (event.key === 'Enter' && event.repeat && event.preventDefault());
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.textContent = '';
    const written = newDocPath(top + input('folder').value, input('name').value);
    if ('error' in written) return void (error.textContent = written.error);
    const folder = confirmFolder();
    if (folder === null) return;
    const target = newDocPath(top + folder, input('name').value);
    if ('error' in target) return void (error.textContent = target.error);
    submit.disabled = true;
    const res = await run(target.path).catch(() => null);
    submit.disabled = false;
    if (res?.ok) dialog.close();
    else error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.';
  };
  dialog.showModal();
  input('name').select();
}
