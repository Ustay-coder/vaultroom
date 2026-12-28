import * as Y from 'yjs';
import { titleOf } from '../shared/path.ts';
import { confirmButton } from './confirm.ts';
import { copyBlock } from './copy.ts';
import { docUrl } from './docs.ts';
import { forget, type Kept } from './kept.ts';

/** 이름이 바뀐 문서도 찾아가도록, 어느 글을 보내러 왔는지 주소에 적는다. */
const PARAM = 'unsent';

/** 안내의 링크로 들어왔으면 보내려는 글. */
export function chosen(left: Kept[]): Kept | undefined {
  const id = new URLSearchParams(location.search).get(PARAM);
  return left.find((kept) => String(kept.id) === id);
}

/** 다른 문서에 쓰고 보내지 못한 글을 알린다. lost는 원래 문서를 찾지 못해 합칠 수 없는 글이다. */
export function showUnsent(left: Kept[], lost?: Kept) {
  const section = document.querySelector<HTMLElement>('#unsent')!;
  section.hidden = !left.length;
  if (!left.length) return;
  section.querySelector('p')!.textContent = '전에 쓰고 보내지 못한 글이 이 기기에 있습니다. 문서를 열면 보냅니다.';
  section.querySelector('ul')!.replaceChildren(
    ...left.map((kept) => {
      const item = document.createElement('li');
      const title = titleOf(kept.path);
      const remove = confirmButton(title, '버리기', '정말 버리기', async () => {
        await forget(kept).catch((error: unknown) => console.error('could not forget unsent text', error));
        showUnsent(left.filter((each) => each !== kept), lost);
      });
      if (kept === lost) {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, kept.state);
        item.append(copyBlock(title, '원래 문서를 찾지 못해 보낼 수 없습니다. 필요한 글을 복사해 두세요.', '글 복사', doc.getText('md').toString()));
      } else {
        const when = new Date(kept.at).toLocaleString('ko', { dateStyle: 'medium', timeStyle: 'short' });
        const link = Object.assign(document.createElement('a'), { href: `${docUrl(kept.path)}&${PARAM}=${kept.id}`, textContent: title });
        item.append(link, Object.assign(document.createElement('small'), { textContent: when }));
      }
      item.append(remove);
      return item;
    }),
  );
}
