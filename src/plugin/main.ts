import { Modal, Notice, Plugin, requestUrl, TFile, type App } from 'obsidian';
import type { Step } from '../shared/importing.ts';
import { choose, connect, githubRepo, migrate, readLink, Stopped, type Choice, type Done, type Link, type Progress, type Send } from './migrate.ts';

interface Saved {
  /** 이 볼트의 이름표. 다시 옮길 때 지난번과 견주는 데 쓴다. */
  vault: string;
  /** 마지막으로 옮긴 곳. */
  origin: string | null;
}

export default class VaultroomPlugin extends Plugin {
  private modal: MoveModal | null = null;

  override async onload() {
    this.registerObsidianProtocolHandler('vaultroom', (params) => {
      const link = readLink(params);
      if (link) void this.open(link);
      else new Notice('Vaultroom 연결 링크가 올바르지 않습니다. Vaultroom에서 다시 눌러 주세요.');
    });
    this.addCommand({ id: 'move', name: '볼트 옮기기', callback: () => void this.reopen() });
  }

  async saved(): Promise<Saved> {
    const data = (await this.loadData()) as Partial<Saved> | null;
    if (data?.vault) return { vault: data.vault, origin: data.origin ?? null };
    const fresh = { vault: crypto.randomUUID(), origin: null };
    await this.saveData(fresh);
    return fresh;
  }

  /** 옮길 권한은 사이트에서 받으므로 사이트를 연다. */
  private async reopen() {
    const { origin } = await this.saved();
    if (origin) window.open(`${origin}/?import`);
    else new Notice('Vaultroom에 들어가 "옵시디언에서 가져오기"를 눌러 주세요.');
  }

  private async open(link: Link) {
    const [saved, gitRepo] = [await this.saved(), await this.gitRepo()];
    if (this.modal?.isMoving) return void new Notice('이미 옮기고 있습니다. 끝난 뒤에 다시 눌러 주세요.');
    this.modal?.close();
    this.modal = new MoveModal(this.app, this, link, saved, gitRepo);
    this.modal.open();
    this.modal.moveTo(this.app.workspace.rootSplit);
  }

  /** 볼트를 이미 GitHub와 동기화하고 있으면 그 저장소. */
  private async gitRepo(): Promise<string | null> {
    return this.app.vault.adapter.read('.git/config').then(githubRepo, () => null);
  }
}

const count = (n: number) => n.toLocaleString('ko-KR');
const megabytes = (bytes: number) => (bytes < 1e6 ? '1MB 미만' : `${count(Math.round(bytes / 1e6))}MB`);

class MoveModal extends Modal {
  isMoving = false;
  private readonly running = new AbortController();
  private readonly closed = new AbortController();
  private readonly choice: Choice;
  private token: string | null = null;

  constructor(
    app: App,
    private readonly plugin: VaultroomPlugin,
    private readonly link: Link,
    private readonly saved: Saved,
    private readonly gitRepo: string | null,
  ) {
    super(app);
    this.choice = choose(
      app.vault.getFiles().map((file) => ({
        path: file.path,
        size: file.stat.size,
        read: async () => (app.vault.getAbstractFileByPath(file.path) instanceof TFile ? app.vault.readBinary(file) : null),
      })),
    );
  }

  override onOpen() {
    this.modalEl.addClass('vaultroom');
    if (this.gitRepo && this.gitRepo.toLowerCase() === this.link.repo.toLowerCase()) {
      this.setTitle('옮길 것이 없습니다');
      this.contentEl.createEl('p', { text: '이 볼트는 Vaultroom이 쓰는 GitHub 저장소와 이미 동기화하고 있습니다. 평소처럼 push하면 웹에 나옵니다.' });
      return;
    }
    this.showStart();
  }

  /** 창은 마지막에 쓴 창에 뜬다. 설정 창이 따로 열려 있었으면 볼트 창으로 옮긴다. */
  moveTo({ doc, win }: { doc: Document; win: Window }) {
    if (this.containerEl.ownerDocument === doc) return;
    doc.body.append(this.containerEl);
    win.focus();
    this.contentEl.querySelector('button')?.focus();
    // 옵시디언은 처음 뜬 창에서만 Esc를 받는다.
    doc.addEventListener('keydown', (event) => event.key === 'Escape' && this.close(), { signal: this.closed.signal });
  }

  override onClose() {
    this.closed.abort();
    this.isMoving = false;
    this.running.abort(new Stopped('멈췄습니다.'));
    this.contentEl.empty();
  }

  private showStart(problem?: string) {
    const { files, docs, bytes, tooBig, longDocs } = this.choice;
    this.contentEl.empty();
    this.setTitle('Vaultroom으로 옮기기');
    this.contentEl.createEl('p', { text: '볼트를 복사합니다. 이 기기의 파일은 바뀌지 않습니다.' });
    const rows = this.contentEl.createEl('dl');
    const row = (name: string, value: string) => {
      rows.createEl('dt', { text: name });
      rows.createEl('dd', { text: value });
    };
    row('볼트', this.app.vault.getName());
    row('보낼 곳', new URL(this.link.origin).host);
    row('옮길 파일', `문서 ${count(docs)}개, 첨부 ${count(files.length - docs)}개 (${megabytes(bytes)})`);
    this.list('옮기지 못하는 파일 (90MB 초과)', tooBig);
    this.list('옮기지만 웹에서 열 수 없는 문서 (1MB 초과)', longDocs);
    if (this.saved.origin !== this.link.origin) this.warn('처음 보내는 곳입니다. 내가 쓰는 Vaultroom 주소가 맞는지 확인하세요.');
    if (this.gitRepo) this.warn(`이 볼트는 GitHub(${this.gitRepo})와 동기화하고 있습니다. 옮기면 원본이 둘이 됩니다.`);
    if (problem) this.contentEl.createEl('p', { text: problem, cls: 'vaultroom-warning', attr: { role: 'alert' } });
    this.button(problem ? '이어서 옮기기' : '옮기기', () => void this.run()).focus();
  }

  private async run() {
    this.contentEl.empty();
    this.setTitle('옮기는 중');
    const bar = this.contentEl.createEl('progress');
    const text = this.contentEl.createEl('p', { attr: { role: 'status' } });
    this.contentEl.createEl('p', { text: '창을 닫으면 멈춥니다. 보낸 데까지는 남고, 다시 옮기면 이어서 보냅니다.', cls: 'vaultroom-help' });
    const show = (progress: Progress) => {
      if (progress.stage === 'finishing') {
        bar.removeAttribute('value');
        text.setText('마무리하고 있습니다.');
        return;
      }
      bar.max = progress.total || 1;
      bar.value = progress.done;
      if (progress.stage === 'reading') text.setText(`파일을 읽고 있습니다. ${count(progress.total)}개 가운데 ${count(progress.done)}개`);
      else text.setText(`보내고 있습니다. ${megabytes(progress.total)} 가운데 ${megabytes(progress.done)}`);
    };
    const { signal } = this.running;
    this.isMoving = true;
    try {
      this.token ??= await connect(this.send, this.link.code);
      const done = await migrate(this.send, this.token, this.saved.vault, this.choice.files, show, signal);
      await this.plugin.saveData({ ...this.saved, origin: this.link.origin } satisfies Saved);
      if (signal.aborted) new Notice('Vaultroom으로 옮겼습니다.');
      else this.showDone(done);
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof Stopped)) console.error('vaultroom move failed', error);
      this.showStart(error instanceof Stopped ? error.message : '옮기지 못했습니다. 다시 눌러 주세요.');
    } finally {
      this.isMoving = false;
    }
  }

  private showDone({ steps, unreadable }: Done) {
    const of = (kind: Step['kind']) => [...steps.values()].filter((step) => step.kind === kind).map(({ path }) => path);
    const moved = of('add').length + of('update').length + of('copy').length;
    this.contentEl.empty();
    this.setTitle('다 옮겼습니다');
    this.contentEl.createEl('p', { text: moved ? `파일 ${count(moved)}개를 옮겼습니다.` : '새로 옮길 파일이 없었습니다.' });
    this.contentEl.createEl('p', { text: '이제 Vaultroom에서 쓰세요. 옵시디언에서 더 쓴 글은 저절로 가지 않습니다.' });
    this.list('웹에 다른 내용이 있어 새 이름으로 넣은 파일', of('copy'));
    this.list('웹에서 지웠거나 이름을 바꿔 넣지 않은 파일', of('removed'));
    this.list('이름 때문에 넣지 못한 파일', of('refused'));
    this.list('옮기지 못한 파일 (90MB 초과)', this.choice.tooBig);
    this.list('UTF-8이 아니라 웹에서 열 수 없는 문서', unreadable);
    const active = this.app.workspace.getActiveFile();
    const step = active?.extension === 'md' ? steps.get(active.path) : undefined;
    const doc = step && step.kind !== 'removed' && step.kind !== 'refused' ? `?doc=${encodeURIComponent(step.path)}` : '';
    this.button('Vaultroom에서 열기', () => {
      window.open(`${this.link.origin}/${doc}`);
      this.close();
    }).focus();
  }

  private readonly send: Send = async (path, body, token) => {
    const { status, text } = await requestUrl({
      url: `${this.link.origin}/api/import/${path}`,
      method: 'POST',
      contentType: typeof body === 'string' ? 'text/plain' : 'application/octet-stream',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body,
      throw: false,
    });
    return { status, text };
  };

  private list(title: string, paths: string[]) {
    if (!paths.length) return;
    const details = this.contentEl.createEl('details');
    details.createEl('summary', { text: `${title}: ${count(paths.length)}개` });
    const list = details.createEl('ul');
    for (const path of paths) list.createEl('li', { text: path });
  }

  private warn(text: string) {
    this.contentEl.createEl('p', { text, cls: 'vaultroom-warning' });
  }

  private button(text: string, run: () => void): HTMLButtonElement {
    const button = this.contentEl.createDiv({ cls: 'modal-button-container' }).createEl('button', { text, cls: 'mod-cta' });
    button.addEventListener('click', run);
    return button;
  }
}
