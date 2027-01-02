import type { Env } from './index.ts';
import { OwnRepo } from './own.ts';
import { GitHubRepo } from './repo.ts';
import type { Store } from './store.ts';

/** 어느 저장소를 쓸지는 여기서만 정한다. 다른 파일은 GITHUB_ 설정을 읽지 않는다. */
export const openStore = (env: Env): Store =>
  isOwn(env)
    ? new OwnRepo(() => ownStore(env))
    : new GitHubRepo({ api: env.GITHUB_API_URL, git: env.GITHUB_GIT_URL, token: env.GITHUB_TOKEN!, repo: env.GITHUB_REPO, branch: env.GITHUB_BRANCH });

const hasGitHub = (env: Env) => Boolean(env.GITHUB_TOKEN && env.GITHUB_REPO);

/** GitHub를 설정하지 않았거나, GitHub에 두던 문서를 옮겨 왔으면 문서를 Vaultroom에 직접 둔다. */
export const isOwn = (env: Env) => env.STORE === 'vaultroom' || (!env.GITHUB_TOKEN && !env.GITHUB_REPO);
/** GitHub에 두다가 옮겨 온 사이트. */
export const isMoved = (env: Env) => env.STORE === 'vaultroom' && hasGitHub(env);
export const ownStore = (env: Env) => env.GIT_STORE.getByName(vaultName(env));

/** 저장소 설정에서 빠진 것. 없으면 null. 하나만 적었으면 실수로 빈 사이트를 여는 대신 멈춘다. */
export function storeProblem(env: Env): string | null {
  if (env.STORE && env.STORE !== 'vaultroom') return 'STORE는 비우거나 vaultroom으로 적으세요';
  return !env.GITHUB_TOKEN === !env.GITHUB_REPO ? null : 'GitHub에 저장하려면 GITHUB_TOKEN과 GITHUB_REPO를 모두 설정하세요. Vaultroom에 직접 저장하려면 둘 다 비우세요';
}

/** 볼트를 옮기는 사람에게 보여 줄 저장소 이름. */
export const storeLabel = (env: Env) => (isOwn(env) ? '' : env.GITHUB_REPO);

/**
 * 문서, 편집 상태, 구성원, 토큰을 찾는 이름. 값이 달라지면 빈 사이트로 보이므로 이미 배포한 사이트의 이름을 바꾸지 않는다.
 * 그래서 GitHub에서 옮겨 온 사이트도 전의 이름을 그대로 쓴다. GitHub 저장소 이름에는 /가 있어 둘은 겹치지 않는다.
 */
export const vaultName = (env: Env) => (env.GITHUB_REPO ? `${env.GITHUB_REPO}@${env.GITHUB_BRANCH}` : 'vaultroom');
export const roomName = (env: Env, room: string) => `${vaultName(env)}:${room}`;
