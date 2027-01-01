import { afterEach, expect, test, vi } from 'vitest';
import { githubRequest } from '../src/worker/github.ts';

const config = { api: 'https://api.test', git: '', token: 'secret-token', repo: 'o/r', branch: 'main' };
afterEach(() => vi.restoreAllMocks());

test('읽기는 연결이 끊기면 한 번 더 하고, 쓰기는 되풀이하지 않는다', async () => {
  const lost = new Error('Network connection lost.');
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(lost).mockResolvedValueOnce(new Response('ok'));
  expect((await githubRequest(config, '/x')).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(2);

  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  fetch.mockReset().mockRejectedValue(lost);
  await expect(githubRequest(config, '/x', { method: 'PUT' })).rejects.toThrow('연결하지 못했습니다 (Network connection lost.)');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls)).not.toContain('secret-token');
});
