import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dueJobs, precomputeDue } from '../deploy/cloudflare-js/boundary.mjs';

const plan = JSON.parse(readFileSync(new URL('../deploy/cloudflare-js/cron.production.json', import.meta.url)));
const vars = JSON.parse(readFileSync(new URL('../deploy/cloudflare-js/wrangler.production.json', import.meta.url))).vars;
// Triggers on the Worker before this plan (the widened Free-plan trigger).
const BEFORE = ['0,45 22-23 * * SUN-FRI', '0 0 * * SAT'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

// The subset of cron syntax these triggers use: numbers, lists, ranges, '*', day names.
function field(text, min, max, names = []) {
  if (text === '*') return null;
  const value = part => names.includes(part) ? names.indexOf(part) : Number(part);
  const out = new Set();
  for (const item of text.split(',')) {
    const [a, b = a] = item.split('-').map(value);
    assert.ok(Number.isInteger(a) && Number.isInteger(b) && a >= min && b <= max && a <= b, text);
    for (let v = a; v <= b; v += 1) out.add(v);
  }
  return out;
}
function fires(expression, at) {
  const [m, h, dom, mon, dow] = expression.split(' ');
  assert.equal(dom, '*'); assert.equal(mon, '*');
  const sets = [field(m, 0, 59), field(h, 0, 23), field(dow, 0, 6, DAYS)];
  return [at.getUTCMinutes(), at.getUTCHours(), at.getUTCDay()].every((v, i) => !sets[i] || sets[i].has(v));
}
const anyFires = (list, at) => list.some(expression => fires(expression, at));

test('every report and precompute minute fires, and no other minute does', () => {
  const config = [vars.REPORT_TIMEZONE, vars.DAILY_REPORT_TIME, vars.WEEKLY_REPORT_TIME, Number(vars.WEEKLY_REPORT_WEEKDAY)];
  let reports = 0;
  let requests = 0;
  let idle = 0;
  // Two full weeks, every minute (UTC).
  for (let t = Date.parse('2026-11-29T00:00:00Z'); t < Date.parse('2026-12-13T00:00:00Z'); t += 60000) {
    const at = new Date(t);
    const iso = at.toISOString();
    const jobs = dueJobs(iso, ...config).filter(job => job !== 'weekly_valuation');
    const request = precomputeDue(iso, ...config);
    const now = anyFires(plan.crons, at);
    if (jobs.length) { assert.ok(now, `report minute fires: ${iso}`); reports += 1; }
    if (request) { assert.ok(now, `precompute request minute fires: ${iso}`); requests += 1; }
    if ((jobs.length || request) && !anyFires(BEFORE, at)) assert.fail(`not covered before either: ${iso}`);
    if (now && !jobs.length && !request) idle += 1;
  }
  // 10 weekday daily reports and 2 weekly reports; one request before each.
  assert.equal(reports, 12);
  assert.equal(requests, 12);
  assert.equal(idle, 0);
});

test('every trigger on the Worker before the change is kept or explicitly replaced', () => {
  for (const expression of BEFORE) {
    const replacements = [plan.replaces?.[expression] ?? []].flat();
    const kept = plan.crons.includes(expression) ||
      (replacements.length > 0 && replacements.every(item => plan.crons.includes(item)));
    assert.ok(kept, expression);
  }
});
