import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data-test-live-settlement');

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.PATHS = JSON.stringify({ data: DATA_DIR });

const KICKOFF = new Date(Date.now() - 2 * 3600_000).toISOString();
const noop = { onResult: () => {} };

describe('live feed settlement and auto cash-out', () => {
  let mods;
  let seq = 0;

  before(async () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    mods = {
      ...(await import('../src/db/store.js')),
      users: await import('../src/db/users.js'),
      sports: await import('../src/db/sportsAdmin.js'),
      aggregator: await import('../src/services/oddsAggregator.js'),
      settlement: await import('../src/services/settlement.js'),
      engine: await import('../src/services/cashOutEngine.js'),
      cashout: await import('../src/routes/cashout.js'),
      base: await import('../src/providers/base.js'),
    };
    await mods.initStores();
  });

  after(async () => {
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });

  /** A custom fixture with one open GHS 100 home-win bet at odds 2. */
  async function scenario(extraBet = {}, legExtra = { kickoffAt: KICKOFF }) {
    const n = ++seq;
    const matchId = `adm-live-${n}`;
    const home = `Home ${n}`;
    const away = `Away ${n}`;
    mods.sports.addCustomFixture({ id: matchId, sport: 'football', home, away, kickoffAt: KICKOFF, markets: {} });
    const user = await mods.users.createUser({ email: `live${n}@example.com`, balance: 0 });
    const bet = {
      id: `bet-${n}`, userId: user.id, mode: 'single', status: 'open', stake: 100, totalOdds: 2, potentialWin: 200,
      placedAt: new Date().toISOString(),
      legs: [{ matchId, market: '1X2', outcome: '1', odds: 2, home, away, ...legExtra }],
      ...extraBet,
    };
    const bets = mods.createStore('bets', {});
    bets.set(bet.id, bet);
    const feed = (status, scoreHome, scoreAway, minute) => ({
      key: mods.base.fixtureKey('football', home, away, KICKOFF),
      sport: 'football', home, away, kickoff: KICKOFF, status, scoreHome, scoreAway, minute,
    });
    return {
      matchId, bet, feed,
      stored: () => bets.get(bet.id),
      balance: () => mods.users.getUserById(user.id).balance,
    };
  }

  test('a feed result reaches the bet ID, locks cash-out at kickoff and pays the win', async () => {
    const s = await scenario();
    await mods.aggregator.applyLiveTick([s.feed('live', 0, 0, "1'")], [], noop);
    assert.equal(mods.sports.adminLookupFixture(s.matchId).match.cashoutLocked, true);

    await mods.aggregator.applyLiveTick([s.feed('finished', 2, 1, "90'")], [], noop);
    assert.equal(mods.sports.getResult(s.matchId).source, 'feed');

    await mods.settlement.settleNow();
    assert.equal(s.stored().status, 'won');
    assert.equal(s.balance(), 200);
  });

  test('a bet with the same teams on another date is left alone', async () => {
    const other = new Date(Date.parse(KICKOFF) + 7 * 86_400_000).toISOString();
    const s = await scenario({}, { kickoffAt: other });
    await mods.aggregator.applyLiveTick([s.feed('finished', 2, 1, "90'")], [], noop);
    assert.equal(mods.sports.getResult(s.matchId), null);
  });

  test('a manual result is never overwritten by the feed', async () => {
    const s = await scenario();
    mods.sports.setResult(s.matchId, 0, 3, 'manual');
    await mods.aggregator.applyLiveTick([s.feed('finished', 2, 1, "90'")], [], noop);
    assert.equal(mods.sports.getResult(s.matchId).scoreAway, 3);
  });

  test('a match that vanishes mid-game is not settled; one that vanishes at full time is', async () => {
    for (const [minute, settled] of [["50'", false], ["90'", true]]) {
      mods.aggregator.__resetLiveStateForTests();
      const s = await scenario();
      const other = await scenario(); // keeps the later polls non-empty
      await mods.aggregator.applyLiveTick([s.feed('live', 1, 0, minute)], [], noop);
      for (let i = 0; i < 3; i++) {
        await mods.aggregator.applyLiveTick([other.feed('live', 0, 0, "10'")], [], noop);
      }
      assert.equal(!!mods.sports.getResult(s.matchId), settled, `vanished at ${minute}`);
    }
  });

  test('auto cash-out pays exactly once and only then reports it', async () => {
    const s = await scenario({ autoCashoutTarget: 120 });
    mods.engine.registerBet(s.stored());
    assert.equal(mods.engine.getAutoCashoutTarget(s.bet.id), 120, 'target restored from the bet');

    const request = { betId: s.bet.id, amount: 150, target: 120 };
    const results = await Promise.all([mods.cashout.executeAutoCashout(request), mods.cashout.executeAutoCashout(request)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(s.stored().status, 'cashed_out');
    assert.equal(s.balance(), 150);
  });

  test('a live price reaching the target triggers the payment', async () => {
    mods.aggregator.__resetLiveStateForTests();
    const s = await scenario({ autoCashoutTarget: 120 });
    mods.engine.onAutoCashout(mods.cashout.executeAutoCashout);
    mods.engine.registerBet(s.stored());
    // Match already live and an admin has re-enabled cash-out.
    await mods.aggregator.applyLiveTick([s.feed('live', 0, 0, "1'")], [], noop);
    mods.sports.patchOverride(s.matchId, { cashoutLocked: false });
    const odds = { key: s.feed('live').key, markets: { '1X2': { selections: [{ key: '1', odds: 1.2 }] } } };
    await mods.aggregator.applyLiveTick([s.feed('live', 1, 0, "20'")], [odds], noop);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.stored().status, 'cashed_out');
    assert.ok(s.balance() >= 120);
  });

  test('auto cash-out respects the cash-out lock', async () => {
    const s = await scenario({ autoCashoutTarget: 120 });
    mods.sports.patchOverride(s.matchId, { cashoutLocked: true });
    assert.equal(await mods.cashout.executeAutoCashout({ betId: s.bet.id, amount: 150, target: 120 }), false);
    assert.equal(s.stored().status, 'open');
    assert.equal(s.balance(), 0);
  });
});
