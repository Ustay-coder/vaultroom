import 'basecoat-css/basecoat';
import 'basecoat-css/dropdown-menu';

declare global {
  interface Window {
    basecoat: { init(name: string): void; stop(): void };
  }
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 화면 위에 붙어 있는 줄. 그 아래 붙는 것들이 자리를 맞추도록 높이를 알리고, 더보기 메뉴를 잇는다. */
export function setupHeader() {
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty('--header', `${entry!.borderBoxSize[0]!.blockSize}px`);
  }).observe($('#app > header'));

  window.basecoat.init('dropdown-menu');
  window.basecoat.stop(); // 나중에 생기는 메뉴가 없으니, 글을 쓸 때마다 화면 전체의 변화를 살피지 않게 한다.
  // 고른 일이 창을 열기 전에 메뉴를 닫아, 그 창이 닫히면 초점이 더보기로 돌아오게 한다.
  const menu = $<HTMLElement & { close(): void }>('#more-menu');
  for (const item of menu.querySelectorAll('[role=menuitem]')) item.addEventListener('click', () => menu.close(), { capture: true });
  $('#save-item').onclick = () => $('#save').click();
}

/** 자리가 모자라면 폴더부터 줄여 문서 이름을 남긴다. */
export function showTitle(path: string) {
  const at = path.lastIndexOf('/') + 1;
  const part = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });
  $('#title').title = path;
  $('#title').replaceChildren(part('folder', path.slice(0, at)), part('name', path.slice(at)));
}

/** 좁은 화면에는 이름 대신 몇 명인지만 보이므로 더보기에 모두의 이름을 적는다. */
export function showPeople(people: { name: string; color: string }[]) {
  $('#people').replaceChildren(
    ...people.map(({ name, color }) => {
      const item = document.createElement('li');
      item.textContent = name;
      item.style.setProperty('--color', color);
      return item;
    }),
  );
  $('#count').textContent = people.length > 1 ? `${people.length}명 접속` : '';
  $('#more-people').textContent = people.length ? `접속 중: ${people.map(({ name }) => name).join(', ')}` : '';
}
