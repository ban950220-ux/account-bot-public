// GitHub Actions entry point: precompute the heavy read-only replies from the
// production D1 database and store them in cloud_precomputed.
// The logs of this repository are public: print kinds, sizes and timings only,
// never reply text, tickers, amounts or SQL.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createD1Rest } from '../../deploy/cloudflare-js/d1-rest.mjs';
import { computeAll, storePrecomputed } from '../../deploy/cloudflare-js/precompute.mjs';
import { createOperatingGateway } from '../../deploy/cloudflare-js/operating-gateway.mjs';

const CONFIG = new URL('../../deploy/cloudflare-js/wrangler.production.json', import.meta.url);
const API = 'https://api.cloudflare.com';
// Worker secrets this job may run without: Telegram delivery and the token the
// Worker uses to request this job. None of them changes a computed reply.
const DELIVERY_SECRETS = new Set(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET',
  'TELEGRAM_ALLOWED_USER_IDS', 'TELEGRAM_CHAT_ID', 'GITHUB_DISPATCH_TOKEN']);
const STORED_KINDS = new Set(['recurring', 'weekly_cmd', 'recommend', 'daily_report', 'weekly_report']);
const SIGNAL_HOST = 'https://query1.finance.yahoo.com/';
const SIGNAL_ROUNDS = 3;
const SIGNAL_BUDGET = 40;

export function unexpectedSecrets(names) {
  return names.filter(name => !DELIVERY_SECRETS.has(name)).sort();
}

export async function main({ env: vars = process.env, fetcher = fetch, publicFetcher = fetch,
  log = console.log, now } = {}) {
  const token = vars.CLOUDFLARE_API_TOKEN;
  const accountId = vars.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !accountId) throw new Error('Cloudflare credentials unavailable');
  const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
  const api = async path => {
    const response = await fetcher(`${API}/client/v4/accounts/${accountId}${path}`,
      { headers: { authorization: `Bearer ${token}` } });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.success !== true) throw new Error(`Cloudflare API HTTP ${response.status}`);
    return payload.result;
  };
  // Any other secret (a broker key, an account fingerprint) would change what the
  // Worker computes; this job cannot reproduce it, so it stops instead of storing
  // replies that differ from the Worker's. Names only, never values.
  const secrets = (await api(`/workers/scripts/${config.name}/secrets`)).map(item => item.name);
  const extra = unexpectedSecrets(secrets);
  if (extra.length) {
    log(`중단: Worker secret ${extra.length}개를 이 작업이 재현할 수 없습니다 (${extra.join(', ')})`);
    return 2;
  }
  const db = createD1Rest({ accountId, databaseId: config.d1_databases[0].database_id, token, fetcher });
  const env = { ...config.vars, DB: db };
  const started = Date.now();
  // Public trend/valuation signals (moved here from the Worker's scheduled run):
  // the stalest first, public Yahoo endpoints only. Failures leave older scores.
  if (env.PUBLIC_SIGNAL_REFRESH_ENABLED === 'true') {
    const yahooOnly = async (url, options) => {
      if (!String(url).startsWith(SIGNAL_HOST)) throw new Error('no external source in precompute');
      return publicFetcher(url, options);
    };
    const gateway = await createOperatingGateway(env, { fetcher: yahooOnly, ...(now ? { now } : {}) });
    const plans = await gateway.listPlans(true);
    let total = { refreshed: 0, failed: 0, remaining: 0, symbols: 0, reasons: new Set() };
    for (let round = 0; round < SIGNAL_ROUNDS; round += 1) {
      const result = await gateway.signals.refresh(plans, SIGNAL_BUDGET);
      total = { refreshed: total.refreshed + result.refreshed, failed: total.failed + result.failed,
        remaining: result.remaining, symbols: result.symbols,
        reasons: new Set([...total.reasons, ...result.reasons]) };
      if (!result.refreshed || !result.remaining) break;
    }
    log(`신호 갱신: ${total.refreshed}개 갱신, 실패 ${total.failed}, 남음 ${total.remaining}/${total.symbols}` +
      (total.reasons.size ? ` (${[...total.reasons].sort().join(', ')})` : ''));
  }
  // No public market provider is enabled in production; refuse any other host.
  const result = await computeAll(env, { ...(now ? { now } : {}), fetcher: async () => {
    throw new Error('no external source in precompute');
  } });
  if (!result.stable) {
    log('입력이 계산 중에 바뀌어 저장하지 않았습니다. 다음 실행에서 다시 계산합니다.');
    return 0;
  }
  const items = result.items.filter(item => STORED_KINDS.has(item.kind));
  await storePrecomputed(db, items);
  for (const item of result.items) {
    log(`${item.kind}: ${item.body.length}자 ${STORED_KINDS.has(item.kind) ? '저장' : '저장 안 함'}`);
  }
  log(`완료: ${items.length}건 저장, D1 조회 ${db.queryCount}회, ${Date.now() - started}ms`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    // Messages from this code carry no data; anything else is reduced to its type.
    console.log(`실패: ${error instanceof Error && /^(D1 REST|Cloudflare|no external|input fingerprint)/.test(error.message)
      ? error.message : error?.name || 'Error'}`);
    process.exitCode = 1;
  });
}
