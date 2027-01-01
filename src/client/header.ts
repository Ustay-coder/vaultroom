import 'basecoat-css/basecoat';
import 'basecoat-css/dropdown-menu';
import 'basecoat-css/popover';

declare global {
  interface Window {
    basecoat: { init(name: string): void; stop(): void };
  }
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 화면 위에 붙어 있는 줄. 그 아래 붙는 것들이 자리를 맞추도록 높이를 알리고, 더보기 메뉴와 접속한 사람 목록을 잇는다. */
export function setupHeader() {
  new ResizeObserver(([entry]) => {
    document.documentElement.style.setProperty('--header', `${entry!.borderBoxSize[0]!.blockSize}px`);
  }).observe($('#app > header'));

  window.basecoat.init('dropdown-menu');
  window.basecoat.init('popover');
  window.basecoat.stop(); // 나중에 생기는 메뉴가 없으니, 글을 쓸 때마다 화면 전체의 변화를 살피지 않게 한다.
  // 고른 일이 창을 열기 전에 메뉴를 닫아, 그 창이 닫히면 초점이 더보기로 돌아오게 한다.
  const menu = $<HTMLElement & { close(): void }>('#more-menu');
  for (const item of menu.querySelectorAll('[role=menuitem]')) item.addEventListener('click', () => menu.close(), { capture: true });
}

/** 자리가 모자라면 폴더부터 줄여 문서 이름을 남긴다. */
export function showTitle(path: string) {
  const at = path.lastIndexOf('/') + 1;
  const part = (className: string, text: string) => Object.assign(document.createElement('span'), { className, textContent: text });
  $('#title').title = path;
  $('#title').replaceChildren(part('folder', path.slice(0, at)), part('name', path.slice(at)));
}

/** 이보다 많으면 나머지를 +N 하나로 줄여, 몇 명이 들어와도 너비가 늘지 않게 한다. */
const MAX_AVATARS = 4;

type Person = { name: string; color: string };

/** 겹친 동그라미로 보여 주고, 누르면 모두의 이름을 편다. 좁은 화면에는 동그라미 대신 몇 명인지만 보인다. */
export function showPeople(people: Person[]) {
  const shown = people.length > MAX_AVATARS ? people.slice(0, MAX_AVATARS - 1) : people;
  const rest = people.length - shown.length;
  $('#avatars').replaceChildren(...shown.map(avatar), ...(rest ? [Object.assign(document.createElement('span'), { className: 'face rest', textContent: `+${rest}` })] : []));
  $('#people').replaceChildren(
    ...people.map((person) => {
      const item = document.createElement('li');
      const mark = avatar(person);
      mark.ariaHidden = 'true';
      item.append(mark, Object.assign(document.createElement('span'), { className: 'name', textContent: person.name }));
      return item;
    }),
  );
  $('#count').textContent = String(people.length);
  $('#people-button').ariaLabel = `접속 중인 사람 ${people.length}명`;
  $('#people-button').dataset['tooltip'] = people.map(({ name }) => name).join(', ');
  $('#people-menu').hidden = !people.length;
  $('#people-menu').classList.toggle('alone', people.length === 1);
}

function avatar({ name, color }: Person) {
  const mark = Object.assign(document.createElement('span'), { className: 'face', textContent: initials(name) });
  mark.style.setProperty('--color', color);
  return mark;
}

/** 띄어 쓴 이름은 첫 낱말과 끝 낱말의 첫 글자(developer olim은 DO). 한글 세 글자 이름은 성이 겹치기 쉬워 뒤의 두 글자. */
function initials(name: string) {
  const words = name.trim().split(/\s+/);
  if (words.length === 1 && /^[가-힣]{3}$/.test(words[0]!)) return words[0]!.slice(1);
  const first = (word: string) => [...new Intl.Segmenter().segment(word)][0]?.segment ?? '';
  return (words.length > 1 ? first(words[0]!) + first(words.at(-1)!) : first(words[0]!)).toUpperCase();
}

/** 저장 아이콘에 겹쳐 그리는 표시. 모양만으로 구별된다. */
export type SaveMark = 'none' | 'saved' | 'dirty' | 'saving' | 'problem';

/** 평소의 저장 상태는 아이콘으로만 알리고 글은 화면 낭독기와 도움말에 남긴다. wordy면 아이콘으로 모자란 말이라 글도 보인다. */
export function showSave(mark: SaveMark, text: string, shortcut: string, wordy: boolean) {
  $('#save').dataset['state'] = mark;
  $('#save').dataset['tooltip'] = `${text} (${shortcut})`;
  $('#status').textContent = text;
  $('#status').classList.toggle('wordy', wordy);
}
