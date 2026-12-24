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
  });
});

test('빠지거나 위험한 설정이면 배포하지 않는다', () => {
  const problems = (text: string) => (readSettings(text) as { problems: string[] }).problems.join('\n');
  expect(problems('')).toMatch(/GITHUB_TOKEN[^]*GITHUB_REPO[^]*GOOGLE_CLIENT_ID[^]*들어올 사람[^]*SESSION_SECRET/);
  expect(problems(`${good}ACCESS_KEY=0123456789abcdef`)).toContain('ACCESS_KEY를 지우세요');
  expect(problems(`${good}VAULT_FODLER=회사`)).toContain('VAULT_FODLER');
});
