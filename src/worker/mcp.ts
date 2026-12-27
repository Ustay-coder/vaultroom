import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { FileIndex } from '../shared/links.ts';
import { folderPrefix, isDocPath } from '../shared/path.ts';
import type { Env } from './index.ts';
import type { DocRoom } from './room.ts';
import { roomName, vaultName } from './vault.ts';

const LINES = 1000;
const MAX_CHARS = 100_000;
const MAX_LISTED = 2000;

const INSTRUCTIONS = `옵시디언 볼트의 마크다운 문서를 읽고 고칩니다. 문서는 사람들이 웹에서 함께 편집하고 있을 수 있고, 고친 내용은 열려 있는 화면에 바로 보이며 Git에 커밋됩니다.
경로는 볼트 맨 위부터 .md까지 적습니다. 문서를 가리키는 링크는 [[문서 이름]]으로 씁니다.
고치기 전에 read_doc으로 최신 내용을 읽고, edit_doc으로 필요한 부분만 바꾸세요.`;

/** 에이전트용 MCP 서버. 요청마다 새로 만들며 세션을 두지 않는다. */
export async function serveMcp(request: Request, env: Env): Promise<Response> {
  const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const agent = token ? await env.VAULT.getByName(vaultName(env)).findToken(token) : null;
  if (!agent) return new Response('에이전트 접속 토큰이 없거나 맞지 않습니다', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
  return createMcpHandler(() => createServer(env, `${agent.name} (${agent.owner}의 에이전트)`)).fetch(request);
}

const done = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const failed = (text: string) => ({ ...done(text), isError: true });

function createServer(env: Env, editor: string) {
  const vault = env.VAULT.getByName(vaultName(env));
  const server = new McpServer({ name: 'vaultroom', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  /** 정확한 경로가 아니어도 링크처럼 이름만으로 찾는다. */
  const findDoc = async (asked: string): Promise<{ error: string } | { path: string; id: string; room: DurableObjectStub<DocRoom> }> => {
    const list = await vault.list();
    if (!list.ok) return { error: list.message };
    const path = new FileIndex(list.files.filter(isDocPath)).find(asked, '');
    if (!path && list.stale) return { error: `저장소에 연결하지 못해 '${asked}' 문서가 있는지 확인하지 못했습니다. 잠시 뒤 다시 해 주세요` };
    if (!path) return { error: `'${asked}' 문서가 없습니다. list_docs나 search_docs로 경로를 확인하세요` };
    const target = await vault.resolve(path, null);
    return { path: target.path, id: target.room, room: env.DOC_ROOM.getByName(roomName(env, target.room)) };
  };

  server.registerTool(
    'list_docs',
    {
      title: '문서 목록',
      description: '문서 경로를 모두 보여 줍니다. folder를 주면 그 폴더 아래만 봅니다.',
      inputSchema: z.object({ folder: z.string().optional().describe('예: 회사/인사') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ folder }) => {
      const list = await vault.list();
      if (!list.ok) return failed(list.message);
      const docs = list.files.filter((path) => isDocPath(path) && path.normalize('NFC').startsWith(folderPrefix(folder ?? '')));
      const note = list.stale ? '\n\n저장소에 연결하지 못해 마지막으로 읽은 목록입니다. 최신이 아닐 수 있습니다.' : '';
      if (!docs.length) return done(`문서가 없습니다.${note}`);
      const more = docs.length > MAX_LISTED ? `\n\n모두 ${docs.length}개 가운데 ${MAX_LISTED}개입니다. folder로 좁혀 주세요.` : '';
      return done(docs.slice(0, MAX_LISTED).join('\n') + more + note);
    },
  );

  server.registerTool(
    'search_docs',
    {
      title: '문서 검색',
      description: '문서 이름과 내용에서 찾습니다. 띄어 쓴 낱말이 모두 든 문서를 50개까지 줍니다. 이름에 날짜가 있으면 최신 문서가 먼저입니다. 커밋된 내용만 찾습니다.',
      inputSchema: z.object({ query: z.string().min(1) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query }) => {
      const { found, total, state } = await vault.search(query);
      const more = found.length < total ? `\n\n모두 ${total}개 가운데 ${found.length}개입니다. 낱말을 더 넣어 좁혀 주세요.` : '';
      const note = state === 'ready' ? '' : '\n\n아직 읽지 못한 문서가 있어 결과가 빠졌을 수 있습니다. 잠시 뒤 다시 찾아보세요.';
      return done((found.map(({ path, excerpt }) => (excerpt ? `${path}\n  ${excerpt}` : path)).join('\n') || '찾은 문서가 없습니다.') + more + note);
    },
  );

  server.registerTool(
    'read_doc',
    {
      title: '문서 읽기',
      description: `문서의 원문을 읽습니다. 웹에서 쓰고 있는 최신 내용까지 줍니다. 한 번에 ${LINES}줄까지이고, 더 있으면 이어 읽을 줄 번호를 알려 줍니다.`,
      inputSchema: z.object({
        path: z.string().describe('문서 경로나 이름'),
        offset: z.number().int().min(1).optional().describe('읽기 시작할 줄. 기본값 1'),
        limit: z.number().int().min(1).max(LINES).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ path, offset = 1, limit = LINES }) => {
      const doc = await findDoc(path);
      if ('error' in doc) return failed(doc.error);
      const read = await doc.room.readForAgent(doc.id, doc.path);
      if (!read.ok) return failed(read.message);
      const lines = read.text.split('\n');
      const picked: string[] = [];
      let size = 0;
      for (const line of lines.slice(offset - 1, offset - 1 + limit)) {
        if (picked.length && size + line.length > MAX_CHARS) break;
        picked.push(line);
        size += line.length + 1;
      }
      const end = offset - 1 + picked.length;
      // 원문과 안내가 섞이지 않게 따로 준다.
      const about = `${doc.path} (전체 ${lines.length}줄${picked.length < lines.length ? ` 가운데 ${offset}~${end}줄` : ''}${end < lines.length ? `, 이어 읽으려면 offset ${end + 1}` : ''})`;
      return { content: [{ type: 'text' as const, text: about }, { type: 'text' as const, text: picked.join('\n') }] };
    },
  );

  server.registerTool(
    'create_doc',
    {
      title: '새 문서',
      description: '새 문서를 만들고 커밋합니다. 같은 이름의 문서가 있으면 만들지 않습니다.',
      inputSchema: z.object({ path: z.string().describe('예: 회사/회의/주간 회의.md'), content: z.string() }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    async ({ path, content }) => {
      const result = await vault.create(withExtension(path), editor, content.replace(/\r\n?/g, '\n'));
      return result.ok ? done(`${result.path} 문서를 만들고 커밋했습니다`) : failed(result.message);
    },
  );

  server.registerTool(
    'edit_doc',
    {
      title: '문서 고치기',
      description: '문서에서 old_text를 찾아 new_text로 바꾸고 커밋합니다. old_text는 문서에 한 번만 나와야 합니다. old_text를 비우면 new_text를 문서 끝에 붙입니다.',
      inputSchema: z.object({
        path: z.string().describe('문서 경로나 이름'),
        old_text: z.string(),
        new_text: z.string(),
        replace_all: z.boolean().optional().describe('old_text가 나오는 곳을 모두 바꿉니다'),
      }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    async ({ path, old_text, new_text, replace_all = false }) => {
      const doc = await findDoc(path);
      if ('error' in doc) return failed(doc.error);
      const result = await doc.room.editForAgent(doc.id, doc.path, old_text, new_text.replace(/\r\n?/g, '\n'), replace_all, editor);
      return result.ok ? done(`${doc.path}: ${result.message}`) : failed(result.message);
    },
  );

  server.registerTool(
    'rename_doc',
    {
      title: '이름 바꾸기',
      description: '문서의 이름이나 폴더를 바꿉니다. 이 문서를 가리키는 다른 문서의 링크도 같은 커밋에서 고칩니다.',
      inputSchema: z.object({ path: z.string().describe('지금 경로나 이름'), new_path: z.string().describe('바꿀 전체 경로') }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    async ({ path, new_path }) => {
      const doc = await findDoc(path);
      if ('error' in doc) return failed(doc.error);
      const result = await vault.rename(doc.path, withExtension(new_path), editor);
      return result.ok ? done(`${doc.path} 문서를 ${result.path}로 옮겼습니다. 링크를 고친 문서: ${result.relinked}개`) : failed(result.message);
    },
  );

  return server;
}

const withExtension = (path: string) => (/\.md$/i.test(path) ? path : `${path}.md`).normalize('NFC');
