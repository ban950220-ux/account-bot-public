import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeD1 } from './cloud_js_fake_d1.mjs';
import { importAccount } from '../deploy/cloudflare-js/storage.mjs';
import { SyntheticCloudGateway } from '../deploy/cloudflare-js/cloud-gateway.mjs';
import { createOperatingWorker } from '../deploy/cloudflare-js/operating-worker.mjs';

const account = `fixture_${'f'.repeat(64)}`;
const now = () => '2026-12-17T01:00:00Z';
const env = db => ({ DB: db, TELEGRAM_BOT_TOKEN: `123456:${'a'.repeat(36)}`,
  TELEGRAM_WEBHOOK_SECRET: 'synthetic-secret', TELEGRAM_ALLOWED_USER_IDS: '42',
  TELEGRAM_CHAT_ID: '42', REPORT_TIMEZONE: 'Asia/Seoul', DAILY_REPORT_TIME: '08:00',
  WEEKLY_REPORT_TIME: '09:00', WEEKLY_REPORT_WEEKDAY: '5',
  GITHUB_DISPATCH_TOKEN: `github_pat_${'C3'.repeat(20)}`, PRECOMPUTE_REPOSITORY: 'owner/repo' });
const request = (id, text) => new Request('https://fixture.invalid/telegram/webhook', { method: 'POST',
  headers: { 'X-Telegram-Bot-Api-Secret-Token': 'synthetic-secret' },
  body: JSON.stringify({ update_id: id, message: { from: { id: 42 }, chat: { id: 42, type: 'private' }, text } }) });

async function setup() {
  const db = new FakeD1();
  await importAccount(db, { fingerprint: account, broker: 'synthetic', baseCurrency: 'KRW' });
  const sent = [];
  const dispatches = [];
  const worker = createOperatingWorker({ now, gatewayFactory: async e => new SyntheticCloudGateway({
    db: e.DB, providers: [{ name: 'kiwoom_main' }], scopeAccountFingerprint: account,
    externalRecurringPlans: async () => [], now }),
  fetcher: async (url, options) => {
    if (String(url).startsWith('https://api.github.com/')) { dispatches.push(url); return { status: 204 }; }
    sent.push(JSON.parse(options.body).text);
    return { ok: true, json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  } });
  const send = async (id, text) => {
    sent.length = 0;
    assert.equal((await worker.fetch(request(id, text), env(db))).status, 200);
    return sent.join('');
  };
  const plans = () => db.sqlite.prepare(`SELECT market, ticker, amount_currency, daily_amount,
    target_weight FROM cloud_plans ORDER BY ticker`).all().map(row => ({ ...row }));
  return { db, send, plans, dispatches };
}

test('the target weight is optional and a bare amount is in won', async () => {
  const { send, plans } = await setup();
  const reply = await send(1, '/모으기추가 tsta 1000');
  assert.match(reply, /US:TSTA<\/b> 로컬 적립 계획을 저장했습니다/);
  assert.doesNotMatch(reply, /목표/);
  assert.match(await send(2, '/recurring_add AMD 20USD 5%'), /목표 5%/);
  assert.match(await send(3, '/모으기추가 QQQ 3,000원'), /US:QQQ/);
  assert.deepEqual(plans().map(row => [row.market, row.ticker, row.amount_currency, row.daily_amount,
    row.target_weight === null ? null : Number(row.target_weight)]), [
    ['US', 'AMD', 'USD', '20', 0.05], ['US', 'QQQ', 'KRW', '3000', null], ['US', 'TSTA', 'KRW', '1000', null]]);
  assert.match(await send(4, '/모으기추가 TSTA'), /사용법/);
  assert.match(await send(5, '/모으기추가 TSTA 0'), /0보다 커야/);
  assert.match(await send(6, '/모으기추가 TSTA 1000 101%'), /0~100%/);
  assert.equal(plans().length, 3);
});

test('several lines add the good ones, report the bad ones and replay safely', async () => {
  const { db, send, plans, dispatches } = await setup();
  await send(10, '/모으기추가 TSTA 1000');
  const dispatchedBefore = dispatches.length;
  const text = '/모으기추가 tsta 1500\nTstb 1000\n/모으기추가 Tstc 2000\nKOSPI:005930 5USD\nX\nTSTC 0';
  const reply = await send(11, text);
  assert.match(reply, /모으기 3종목 저장<\/b> · 실패 3줄/);
  assert.match(reply, /US:TSTA<\/b> 매일 1,500원 \(기존 계획 변경\)/);
  assert.match(reply, /US:TSTB<\/b> 매일 1,000원/);
  assert.match(reply, /US:TSTC<\/b> 매일 2,000원/);
  assert.match(reply, /4번째 줄 <code>KOSPI:005930 5USD<\/code>: 한국 종목 적립금은 KRW로/);
  assert.match(reply, /5번째 줄 <code>X<\/code>: 사용법/);
  assert.match(reply, /6번째 줄 <code>TSTC 0<\/code>: 금액은 0보다 커야/);
  assert.deepEqual(plans().map(row => [row.ticker, row.daily_amount]),
    [['TSTA', '1500'], ['TSTB', '1000'], ['TSTC', '2000']]);
  assert.equal(dispatches.length, dispatchedBefore + 1, 'a recompute is requested once');
  const revisions = db.sqlite.prepare('SELECT count(*) AS n FROM cloud_plan_revisions').get().n;
  // The same update again (Telegram retry) sends nothing twice and changes nothing.
  assert.equal(await send(11, text), '');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM cloud_plan_revisions').get().n, revisions);
  // Too many lines change nothing.
  const many = '/모으기추가\n' + Array.from({ length: 31 }, (_, i) => `T${i} 1000`).join('\n');
  assert.match(await send(12, many), /30줄까지/);
  assert.equal(plans().length, 3);
});
