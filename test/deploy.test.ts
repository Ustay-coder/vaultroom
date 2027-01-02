import { expect, test } from 'vitest';
import { readSettings } from '../scripts/deploy.ts';

const good = `GITHUB_TOKEN=t
GITHUB_REPO=o/r
VAULT_FOLDER=회사
GITHUB_BRANCH=
GOOGLE_CLIENT_ID=id
GOOGLE_CLIENT_SECRET=s$HOME
GOOGLE_EMAILS=a@gmail.com
SESSION_SECRET=${'x'.repeat(32)}
`;

test('공개해도 되는 설정과 비밀값을 나눈다', () => {
  expect(readSettings(good)).toEqual({
    vars: ['--var', 'GITHUB_REPO:o/r', '--var', 'VAULT_FOLDER:회사'],
    secrets: { GITHUB_TOKEN: 't', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's$HOME', GOOGLE_DOMAIN: '', GOOGLE_EMAILS: 'a@gmail.com', SESSION_SECRET: 'x'.repeat(32) },
    storage: 'GitHub 저장소 o/r',
  });
});

test('빠지거나 위험한 설정이면 배포하지 않는다', () => {
  const problems = (text: string) => (readSettings(text) as { problems: string[] }).problems.join('\n');
  expect(problems('')).toMatch(/GOOGLE_CLIENT_ID[^]*들어올 사람[^]*SESSION_SECRET/);
  expect(problems(good.replace('GITHUB_TOKEN=t', ''))).toContain('둘 다 채우거나 둘 다 비우세요');
  expect(problems(good.replace('GITHUB_REPO=o/r', ''))).toContain('둘 다 채우거나 둘 다 비우세요');
  expect(problems(`${good}STORE=vaultrom`)).toContain('STORE');
  expect(problems(`${good}ACCESS_KEY=0123456789abcdef`)).toContain('ACCESS_KEY를 지우세요');
  expect(problems(`${good}VAULT_FODLER=회사`)).toContain('VAULT_FODLER');
});

test('GitHub를 비우면 직접 저장하고, 전에 올린 토큰을 지운다', () => {
  const settings = readSettings(good.replace('GITHUB_TOKEN=t', '').replace('GITHUB_REPO=o/r', ''));
  expect(settings).toMatchObject({ storage: expect.stringContaining('Vaultroom에 직접 저장'), vars: ['--var', 'VAULT_FOLDER:회사'], secrets: { GITHUB_TOKEN: '' } });
});

test('GitHub에서 옮겨 온 사이트는 저장소 이름을 남긴 채 직접 저장한다', () => {
  expect(readSettings(`${good}STORE=vaultroom`)).toMatchObject({ storage: expect.stringContaining('Vaultroom에 직접 저장'), vars: expect.arrayContaining(['GITHUB_REPO:o/r', 'STORE:vaultroom']), secrets: { GITHUB_TOKEN: 't' } });
});
