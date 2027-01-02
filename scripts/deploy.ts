import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const FILE = '.prod.vars';
/** 공개돼도 되는 설정. 나머지는 모두 Cloudflare의 비밀값으로 올린다. */
const PLAIN = ['GITHUB_REPO', 'GITHUB_BRANCH', 'STORE', 'VAULT_FOLDER', 'ATTACHMENT_FOLDER', 'DEFAULT_DOC'];
const SECRET = ['GITHUB_TOKEN', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_DOMAIN', 'GOOGLE_EMAILS', 'SESSION_SECRET'];

export function readSettings(text: string): { vars: string[]; secrets: Record<string, string>; storage: string } | { problems: string[] } {
  const values = Object.fromEntries(Object.entries(parseEnv(text)).flatMap(([key, value]) => (value ? [[key, value]] : [])));
  const problems: string[] = [];
  if (!values['GITHUB_TOKEN'] !== !values['GITHUB_REPO']) problems.push('GITHUB_TOKEN과 GITHUB_REPO는 둘 다 채우거나 둘 다 비우세요. 비우면 문서를 Vaultroom에 직접 저장합니다');
  if (values['STORE'] && values['STORE'] !== 'vaultroom') problems.push('STORE는 비우거나 vaultroom으로 적으세요');
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']) if (!values[key]) problems.push(`${key}이(가) 비어 있습니다`);
  if (!values['GOOGLE_DOMAIN'] && !values['GOOGLE_EMAILS']) problems.push('GOOGLE_DOMAIN이나 GOOGLE_EMAILS에 들어올 사람을 정하세요');
  if ((values['SESSION_SECRET']?.length ?? 0) < 32) problems.push('SESSION_SECRET은 32자 이상이어야 합니다 (openssl rand -hex 32)');
  if (values['ACCESS_KEY']) problems.push('인터넷에서는 구글 로그인만 씁니다. ACCESS_KEY를 지우세요');
  for (const key of Object.keys(values)) if (![...PLAIN, ...SECRET, 'ACCESS_KEY'].includes(key)) problems.push(`모르는 설정입니다: ${key}`);
  if (problems.length) return { problems };
  return {
    vars: PLAIN.flatMap((key) => (values[key] ? ['--var', `${key}:${values[key]}`] : [])),
    // 지운 설정이 전에 올린 값으로 남지 않게, 비운 것도 빈 값으로 덮어쓴다.
    secrets: Object.fromEntries(SECRET.map((key) => [key, values[key] ?? ''])),
    storage: values['GITHUB_REPO'] && !values['STORE'] ? `GitHub 저장소 ${values['GITHUB_REPO']}` : 'Vaultroom에 직접 저장 (Cloudflare Durable Object)',
  };
}

function main() {
  if (!existsSync(FILE)) return fail([`${FILE} 파일이 없습니다. .prod.vars.example을 복사해 채우세요`]);
  const settings = readSettings(readFileSync(FILE, 'utf8'));
  if ('problems' in settings) return fail(settings.problems);
  const run = (...args: string[]) => (process.exitCode = spawnSync('npx', args, { stdio: 'inherit' }).status ?? 1) === 0;
  console.log(`문서를 두는 곳: ${settings.storage}`);
  if (!run('vite', 'build')) return;
  const folder = mkdtempSync(join(tmpdir(), 'vaultroom-deploy-'));
  try {
    const file = join(folder, 'secrets.json');
    writeFileSync(file, JSON.stringify(settings.secrets), { mode: 0o600 });
    run('wrangler', 'deploy', ...settings.vars, '--secrets-file', file, ...process.argv.slice(2));
  } finally {
    rmSync(folder, { recursive: true });
  }
}

function fail(problems: string[]) {
  console.error(problems.map((problem) => `- ${problem}`).join('\n'));
  process.exitCode = 1;
}

if (import.meta.main) main();
