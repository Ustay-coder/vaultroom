import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const CLIENT = { id: 'client-id', secret: 'client-secret' };

/** 구글의 로그인 화면과 토큰 주소를 흉내 낸다. 계정을 고르는 대신 account를 쓴다. */
export async function startFakeGoogle() {
  const codes = new Map<string, { challenge: string; redirect: string; nonce: string }>();
  let account: Record<string, unknown> = {};
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/auth') {
      const q = url.searchParams;
      const code = `code-${codes.size}`;
      codes.set(code, { challenge: q.get('code_challenge')!, redirect: q.get('redirect_uri')!, nonce: q.get('nonce')! });
      const back = new URL(q.get('redirect_uri')!);
      back.search = new URLSearchParams({ code, state: q.get('state')! }).toString();
      return res.writeHead(302, { location: back.toString() }).end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const form = new URLSearchParams(raw);
    const started = codes.get(form.get('code')!);
    codes.delete(form.get('code')!);
    const valid =
      started &&
      form.get('client_id') === CLIENT.id &&
      form.get('client_secret') === CLIENT.secret &&
      form.get('redirect_uri') === started.redirect &&
      createHash('sha256').update(form.get('code_verifier')!).digest('base64url') === started.challenge;
    if (!valid) return res.writeHead(400).end('{"error":"invalid_grant"}');
    const claims = { iss: 'https://accounts.google.com', aud: CLIENT.id, exp: Date.now() / 1000 + 3600, nonce: started.nonce, email_verified: true, ...account };
    const token = ['{}', JSON.stringify(claims), 'x'].map((part) => Buffer.from(part).toString('base64url')).join('.');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id_token: token }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    signInAs: (claims: Record<string, unknown>) => (account = claims),
    close: () => server.close(),
  };
}
