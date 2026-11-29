// Asks GitHub Actions to rerun the precompute workflow. Sent after a plan change
// and after a precomputed command had to be computed here (missing or stale
// result), so the next request finds a fresh stored reply. Best effort: a failure
// never affects the reply that was already sent; the hourly schedule catches up.
const REPOSITORY = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const PRECOMPUTE_WORKFLOW = 'precompute.yml';

export function dispatchConfig(env) {
  const token = env?.GITHUB_DISPATCH_TOKEN;
  const repository = env?.PRECOMPUTE_REPOSITORY;
  if (typeof token !== 'string' || !/^[A-Za-z0-9_]{20,255}$/.test(token) ||
      typeof repository !== 'string' || !REPOSITORY.test(repository)) return null;
  return { token, repository };
}

export async function requestPrecompute(env, fetcher = fetch) {
  const config = dispatchConfig(env);
  if (!config) return false;
  try {
    const response = await fetcher(`https://api.github.com/repos/${config.repository}/actions/workflows/` +
      `${PRECOMPUTE_WORKFLOW}/dispatches`, { method: 'POST', redirect: 'manual',
      headers: { authorization: `Bearer ${config.token}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'user-agent': 'account-bot-worker',
        'content-type': 'application/json' },
      body: JSON.stringify({ ref: 'master' }) });
    return response?.status === 204;
  } catch { return false; }
}
