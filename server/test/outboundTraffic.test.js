// Guards the outbound-bandwidth fixes: no polling of a quota-limited or dead
// odds API, and no full-speed live polling while nobody has a match in play.
import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data-test-outbound');
fs.rmSync(DATA_DIR, { recursive: true, force: true });

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.ODDS_API_KEY = 'test-key';
process.env.PATHS = JSON.stringify({ data: DATA_DIR });

const HOUR = 3600_000;
let calls = [];
let reply = () => new Response('{"message":"quota reached"}', { status: 401 });
globalThis.fetch = async (url) => { calls.push(String(url)); return reply(); };

const EVENT = {
  id: 'ev1', home_team: 'Arsenal', away_team: 'Chelsea', commence_time: new Date(Date.now() + HOUR).toISOString(),
  bookmakers: [{ markets: [{ key: 'h2h', outcomes: [
    { name: 'Arsenal', price: 2 }, { name: 'Chelsea', price: 3.5 }, { name: 'Draw', price: 3.2 },
  ] }] }],
};

describe('outbound traffic', () => {
  let odds, matches, adapter, match, store;
  before(async () => {
    odds = await import('../src/services/oddsApi.js');
    matches = await import('../src/matchesData.js');
    ({ TheOddsApiProvider: adapter } = await import('../src/providers/theOddsApi.js'));
    match = await import('../src/services/feedMatching.js');
    store = (await import('../src/db/store.js')).createStore('bets', {});
  });
  beforeEach(() => { calls = []; });

  test('a failing odds API is not called again on every page load', async () => {
    await matches.ensureFreshLeagues('football');
    const firstLoad = calls.length;
    assert.ok(firstLoad > 0);
    for (let i = 0; i < 5; i++) await matches.ensureFreshLeagues('football');
    assert.equal(calls.length, firstLoad);
  });

  test('a failure is retried later, and good data survives a later failure', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + HOUR });
    reply = () => new Response(JSON.stringify([EVENT]));
    assert.equal((await odds.fetchOddsForSportKey('soccer_epl')).length, 1);
    assert.equal(calls.length, 1);

    t.mock.timers.setTime(Date.now() + 5 * HOUR);
    reply = () => new Response('down', { status: 500 });
    assert.equal((await odds.fetchOddsForSportKey('soccer_epl')).length, 1);
    assert.equal((await odds.fetchOddsForSportKey('soccer_epl')).length, 1);
    assert.equal(calls.length, 2, 'one retry, then the stale copy is reused');
  });

  test('The Odds API adapter shares the storefront cache and never polls live', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 20 * HOUR });
    reply = () => new Response(JSON.stringify([EVENT]));
    const p = new adapter('test-key');
    assert.deepEqual(await p.fetchOdds('football', { live: true }), []);
    assert.equal(calls.length, 0);

    const rows = await p.fetchOdds('football');
    assert.deepEqual(rows[0].markets['1X2'].selections.map((s) => [s.key, s.odds]), [['1', 2], ['2', 3.5], ['X', 3.2]]);
    const first = calls.length;
    await p.fetchOdds('football');
    assert.equal(calls.length, first);
    assert.equal(p.health().lastError, null);
  });

  test('live polling runs at full speed only while an open bet is in play', () => {
    const now = Date.now();
    const at = (ms) => new Date(now + ms).toISOString();
    const only = (bet) => { store.set('b', bet); return match.openBetInPlay(now); };
    assert.equal(match.openBetInPlay(now), false);
    assert.equal(only({ status: 'open', legs: [{ kickoffAt: at(-HOUR) }] }), true);
    assert.equal(only({ status: 'open', legs: [{ kickoffAt: at(60_000) }] }), true, 'about to kick off');
    assert.equal(only({ status: 'open', legs: [{ kickoffAt: at(5 * HOUR) }] }), false);
    assert.equal(only({ status: 'open', legs: [{ kickoffAt: at(-9 * HOUR) }] }), false);
    assert.equal(only({ status: 'won', legs: [{ kickoffAt: at(-HOUR) }] }), false);
  });
});
