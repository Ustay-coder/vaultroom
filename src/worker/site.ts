import type { Env } from './index.ts';
import { GitHubRepo } from './repo.ts';
import type { Store } from './store.ts';

/** 어느 저장소를 쓸지는 여기서만 정한다. 다른 파일은 GITHUB_ 설정을 읽지 않는다. */
export const openStore = (env: Env): Store =>
  new GitHubRepo({ api: env.GITHUB_API_URL, git: env.GITHUB_GIT_URL, token: env.GITHUB_TOKEN, repo: env.GITHUB_REPO, branch: env.GITHUB_BRANCH });

/** 저장소 설정에서 빠진 것. 없으면 null. */
export const storeProblem = (env: Env): string | null => (env.GITHUB_TOKEN && env.GITHUB_REPO ? null : 'GITHUB_TOKEN과 GITHUB_REPO를 설정하세요');

/** 볼트를 옮기는 사람에게 보여 줄 저장소 이름. */
export const storeLabel = (env: Env) => env.GITHUB_REPO;

/** 편집 상태, 구성원, 토큰을 찾는 이름. 값이 달라지면 빈 사이트로 보이므로 이미 배포한 사이트의 이름을 바꾸지 않는다. */
export const vaultName = (env: Env) => `${env.GITHUB_REPO}@${env.GITHUB_BRANCH}`;
export const roomName = (env: Env, room: string) => `${vaultName(env)}:${room}`;
