const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

const FIRST = 'agents';
const loads = new Map<string, () => void>();

/**
 * 메뉴와 고른 메뉴의 내용을 함께 보여 주는 설정 창.
 * 좁은 화면에는 한 번에 하나만 보이며, 그중 무엇을 보일지는 data-view에 적는다.
 */
export function setupSettings() {
  const dialog = $<HTMLDialogElement>('#settings-dialog');
  $('#settings').onclick = () => openSettings();
  $('#settings-close').onclick = () => dialog.close();
  $('#settings-back').onclick = () => {
    dialog.dataset['view'] = 'menu';
    current().focus();
  };
}

/** 메뉴 단추 #id를 내용 #id-panel에 잇는다. load는 그 내용을 보여 줄 때마다 부른다. */
export function addPanel(id: string, load: () => void) {
  loads.set(id, load);
  $(`#${id}`).hidden = false;
  $(`#${id}`).onclick = () => show(id);
}

/** id를 주면 그 내용을 바로 연다. */
export function openSettings(id?: string) {
  const dialog = $<HTMLDialogElement>('#settings-dialog');
  dialog.showModal();
  show(id ?? FIRST);
  if (id) return;
  dialog.dataset['view'] = 'menu';
  current().focus();
}

const current = () => $('#settings-menu [aria-current]');

function show(id: string) {
  for (const other of loads.keys()) {
    $(`#${other}-panel`).hidden = other !== id;
    $(`#${other}`).toggleAttribute('aria-current', false);
  }
  $(`#${id}`).setAttribute('aria-current', 'true');
  $('#settings-dialog').dataset['view'] = 'panel';
  // 좁은 화면에서는 누른 단추가 사라지므로 초점을 내용의 제목으로 옮긴다.
  (current().getClientRects().length ? current() : $(`#${id}-title`)).focus();
  loads.get(id)!();
}
