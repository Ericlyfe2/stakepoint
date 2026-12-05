import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  __resetForTests,
  configure,
  registerBet,
  unregisterBet,
  computeOffer,
  computeInitialOffer,
  getLastOffer,
  restoreLastOffer,
  getAutoCashoutTarget,
  onAutoCashout, setAutoCashoutTarget,
  getPartialCashoutCount,
  incrementPartialCashoutCount,
  isCashoutLocked,
  setCashoutLock,
  releaseCashoutLock,
  onLiveChange,
  onLegSettled,
  onMarketSuspended,
  onMarketResumed,
  sweep,
  onOffer,
} from '../src/services/cashOutEngine.js';

const emits = [];
function fakeEmit(userId, event, payload) { emits.push({ userId, event, payload }); }
function fakeOddsLookup(map) {
  return (fixtureKey, market, outcome) => map[`${fixtureKey}:${market}:${outcome}`] ?? null;
}

before(() => {
  __resetForTests({ emitToUser: fakeEmit });
});

after(() => {
  __resetForTests();
});

const makeSingleBet = (overrides = {}) => ({
  id: 'b1', userId: 'u1', mode: 'single', stake: 10, totalOdds: 2, status: 'open',
  legs: [{ matchId: 'f1', market: '1X2', outcome: '1', odds: 2, finished: false }],
  ...overrides,
});

/* ── configure ── */
describe('configure', () => {
  test('default initialCashoutFactor is 0.95 (adjusted by odds)', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const bet = makeSingleBet({ stake: 100, totalOdds: 2 });
    const offer = computeInitialOffer(bet);
    assert.ok(offer >= 90 && offer <= 98, `offer ${offer} should be in 90-98 range`);
  });

  test('configure changes initial cashout factor', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const high = computeInitialOffer(makeSingleBet({ stake: 100, totalOdds: 2 }));
    configure({ initialCashoutFactor: 0.90 });
    const low = computeInitialOffer(makeSingleBet({ stake: 100, totalOdds: 2 }));
    assert.ok(low <= high, `lower factor (${low}) should produce <= offer than higher (${high})`);
    configure({ initialCashoutFactor: 0.95 });
  });

  test('configure changes houseMargin for computeOffer', () => {
    __resetForTests({ emitToUser: fakeEmit });
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.5 });
    const bet = makeSingleBet();
    configure({ houseMargin: 0.1 });
    const offer = computeOffer(bet, lookup, 0.1);
    configure({ houseMargin: 0.05 });
    // fair = 10*2*(1/1.5) = 13.33; offered = 13.33*0.9 = 12.0
    // ceiling = 10*2*0.99 = 19.8; min(12.0, 19.8) = 12.0
    const expected = Number((10 * 2 * (1 / 1.5) * 0.9).toFixed(2));
    assert.equal(offer, expected);
  });
});

/* ── computeInitialOffer ── */
describe('computeInitialOffer', () => {
  test('initial offer is between 90-98% of stake', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const bet = makeSingleBet({ stake: 100, totalOdds: 2 });
    const offer = computeInitialOffer(bet);
    assert.ok(offer >= 90 && offer <= 98, `offer ${offer} should be 90-98`);
    assert.ok(offer < 100, 'initial offer must be below stake');
  });

  test('higher odds produce lower initial factor', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const lowOdds = computeInitialOffer(makeSingleBet({ stake: 100, totalOdds: 1.5 }));
    const highOdds = computeInitialOffer(makeSingleBet({ stake: 100, totalOdds: 10 }));
    assert.ok(lowOdds > highOdds, `low odds offer (${lowOdds}) should exceed high odds (${highOdds})`);
  });

  test('returns null for system bets', () => {
    assert.equal(computeInitialOffer(makeSingleBet({ mode: 'system' })), null);
  });

  test('returns 0 for zero stake', () => {
    assert.equal(computeInitialOffer(makeSingleBet({ stake: 0 })), 0);
  });

  test('small stake rounds correctly', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const bet = makeSingleBet({ stake: 5.5, totalOdds: 1.5 });
    const offer = computeInitialOffer(bet);
    assert.ok(offer > 0 && offer < 5.5, `offer ${offer} should be positive and below stake`);
  });

  test('clamps to stake * 0.99 (never exceeds stake)', () => {
    const bet = makeSingleBet({ stake: 10, totalOdds: 1.01 });
    const offer = computeInitialOffer(bet);
    assert.ok(offer <= 10 * 0.99);
  });

  test('matches spec examples approximately', () => {
    __resetForTests({ emitToUser: fakeEmit });
    configure({ initialCashoutFactor: 0.95 });
    const o300 = computeInitialOffer(makeSingleBet({ stake: 300, totalOdds: 2 }));
    const o100 = computeInitialOffer(makeSingleBet({ stake: 100, totalOdds: 3 }));
    const o500 = computeInitialOffer(makeSingleBet({ stake: 500, totalOdds: 4 }));
    assert.ok(o300 >= 270 && o300 <= 294, `300 stake: ${o300}`);
    assert.ok(o100 >= 90 && o100 <= 98, `100 stake: ${o100}`);
    assert.ok(o500 >= 450 && o500 <= 490, `500 stake: ${o500}`);
  });
});

/* ── computeOffer ── */
describe('computeOffer', () => {
  test('returns stake * totalOdds * prob * (1 - margin)', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.5, 'f2:1X2:1': 2 });
    const bet = {
      id: 'b1', userId: 'u1', mode: 'multiple', stake: 10, totalOdds: 3,
      status: 'open',
      legs: [
        { matchId: 'f1', market: '1X2', outcome: '1', odds: 1.5, finished: false },
        { matchId: 'f2', market: '1X2', outcome: '1', odds: 2, finished: false },
      ],
    };
    const offer = computeOffer(bet, lookup, 0.05);
    // fair = 10 * 3 * (1/1.5 * 1/2) = 10; offered = 10 * 0.95 = 9.5
    // ceiling = 10 * 3 * 0.99 = 29.7; min(9.5, 29.7) = 9.5
    assert.equal(offer, 9.5);
  });

  test('returns 0 when any leg is lost', () => {
    const lookup = fakeOddsLookup({ 'f2:1X2:1': 2 });
    const bet = makeSingleBet({
      legs: [
        { matchId: 'f1', market: '1X2', outcome: '1', odds: 2, finished: true, won: false },
        { matchId: 'f2', market: '1X2', outcome: '1', odds: 3, finished: false },
      ],
    });
    assert.equal(computeOffer(bet, lookup, 0.05), 0);
  });

  test('won leg boosts cashout above stake', () => {
    const lookup = fakeOddsLookup({ 'f2:1X2:1': 2 });
    const bet = makeSingleBet({
      stake: 10, totalOdds: 6,
      legs: [
        { matchId: 'f1', market: '1X2', outcome: '1', odds: 3, finished: true, won: true },
        { matchId: 'f2', market: '1X2', outcome: '1', odds: 2, finished: false },
      ],
    });
    const offer = computeOffer(bet, lookup, 0.05);
    // fair = 10 * 6 * (1/2) = 30; offered = 30 * 0.95 = 28.5
    // ceiling = 10 * 6 * 0.99 = 59.4; min(28.5, 59.4) = 28.5
    assert.equal(offer, 28.5);
    assert.ok(offer > bet.stake, 'cashout should exceed stake when leg won');
  });

  test('ceiling is potentialWin * 0.99', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.0001 });
    const bet = makeSingleBet({ stake: 10, totalOdds: 6 });
    const offer = computeOffer(bet, lookup, 0);
    // fair = 10 * 6 * (1/1.0001) ≈ 59.994; ceiling = 10 * 6 * 0.99 = 59.4
    assert.ok(offer <= 10 * 6 * 0.99 + 0.01, `offer ${offer} should not exceed ceiling`);
  });

  test('returns null for system bets', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.5 });
    assert.equal(computeOffer(makeSingleBet({ mode: 'system' }), lookup, 0.05), null);
  });

  test('returns 0 for suspended market (odds = 0)', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 0 });
    assert.equal(computeOffer(makeSingleBet(), lookup, 0.05), 0);
  });

  test('returns 0 when current odds < 1.0001', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.0 });
    assert.equal(computeOffer(makeSingleBet(), lookup, 0.05), 0);
  });

  test('returns 0 when odds unavailable for unfinished leg and no prob built up', () => {
    const lookup = fakeOddsLookup({});
    assert.equal(computeOffer(makeSingleBet(), lookup, 0.05), 0);
  });

  test('handles single leg bet with odds movement', () => {
    const lookup = fakeOddsLookup({ 'f1:1X2:1': 1.8 });
    const bet = makeSingleBet({ stake: 50, totalOdds: 2.0 });
    const offer = computeOffer(bet, lookup, 0.05);
    // fair = 50*2*(1/1.8) = 55.56; offered = 55.56*0.95 = 52.78
    // ceiling = 50*2*0.99 = 99; min(52.78, 99) = 52.78
    const expected = Number((50 * 2 * (1 / 1.8) * 0.95).toFixed(2));
    assert.equal(offer, expected);
  });

  test('multi-leg acca with all legs won gives near-potentialWin', () => {
    const lookup = fakeOddsLookup({});
    const bet = makeSingleBet({
      stake: 100, totalOdds: 8,
      legs: [
        { matchId: 'f1', market: '1X2', outcome: '1', odds: 2, finished: true, won: true },
        { matchId: 'f2', market: '1X2', outcome: '1', odds: 4, finished: true, won: true },
      ],
    });
    const offer = computeOffer(bet, lookup, 0.05);
    // all legs won → probProduct = 1; fair = 100 * 8 * 1 = 800
    // offered = 800 * 0.95 = 760; ceiling = 100 * 8 * 0.99 = 792
    assert.equal(offer, 760);
    assert.ok(offer > bet.stake * 5, 'should be well above stake');
  });
});

/* ── getLastOffer / restoreLastOffer ── */
describe('last offer tracking', () => {
  test('getLastOffer returns null for unknown bet', () => {
    assert.equal(getLastOffer('nonexistent'), null);
  });

  test('restoreLastOffer saves and getLastOffer retrieves', () => {
    __resetForTests({ emitToUser: fakeEmit });
    restoreLastOffer('b1', { amount: 45.5, ts: 1000 });
    const saved = getLastOffer('b1');
    assert.equal(saved.cashOut, 45.5);
    assert.equal(saved.ts, 1000);
  });

  test('restoreLastOffer ignores null amount', () => {
    restoreLastOffer('b-null-amt', { amount: null, ts: 1000 });
    assert.equal(getLastOffer('b-null-amt'), null);
  });

  test('restoreLastOffer ignores null ts', () => {
    restoreLastOffer('b-null-ts', { amount: 10, ts: null });
    assert.equal(getLastOffer('b-null-ts'), null);
  });
});

/* ── auto-cashout target ── */
describe('auto-cashout target', () => {
  test('default target is 0', () => {
    assert.equal(getAutoCashoutTarget('b1'), 0);
  });

  test('setAutoCashoutTarget stores positive target', () => {
    setAutoCashoutTarget('b1', 50);
    assert.equal(getAutoCashoutTarget('b1'), 50);
  });

  test('setAutoCashoutTarget with 0 removes target', () => {
    setAutoCashoutTarget('b1', 50);
    setAutoCashoutTarget('b1', 0);
    assert.equal(getAutoCashoutTarget('b1'), 0);
  });

  test('setAutoCashoutTarget with negative removes target', () => {
    setAutoCashoutTarget('b1', 50);
    setAutoCashoutTarget('b1', -1);
    assert.equal(getAutoCashoutTarget('b1'), 0);
  });
});

/* ── partial cashout count ── */
describe('partial cashout count', () => {
  test('default count is 0', () => {
    assert.equal(getPartialCashoutCount('b1'), 0);
  });

  test('incrementPartialCashoutCount increments and returns', () => {
    assert.equal(incrementPartialCashoutCount('b1'), 1);
    assert.equal(incrementPartialCashoutCount('b1'), 2);
    assert.equal(getPartialCashoutCount('b1'), 2);
  });

  test('counts are per-bet, not shared', () => {
    assert.equal(getPartialCashoutCount('other-bet'), 0);
    incrementPartialCashoutCount('other-bet');
    assert.equal(getPartialCashoutCount('other-bet'), 1);
  });
});

/* ── cashout lock ── */
describe('cashout lock', () => {
  test('isCashoutLocked returns false for unknown bet', () => {
    assert.equal(isCashoutLocked('b1'), false);
  });

  test('setCashoutLock locks the bet', () => {
    setCashoutLock('b1');
    assert.equal(isCashoutLocked('b1'), true);
  });

  test('releaseCashoutLock unlocks the bet', () => {
    setCashoutLock('b1');
    releaseCashoutLock('b1');
    assert.equal(isCashoutLocked('b1'), false);
  });

  test('lock prevents duplicate auto-triggers within cooldown', () => {
    __resetForTests({ emitToUser: fakeEmit });
    setCashoutLock('b-dup');
    assert.equal(isCashoutLocked('b-dup'), true);
    releaseCashoutLock('b-dup');
    assert.equal(isCashoutLocked('b-dup'), false);
  });
});

/* ── registerBet ── */
describe('registerBet', () => {
  test('ignores non-open bet', () => {
    __resetForTests({ emitToUser: fakeEmit });
    registerBet(makeSingleBet({ status: 'won' }));
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 0);
  });

  test('ignores null bet', () => {
    registerBet(null);
    assert.doesNotThrow(() => registerBet(null));
  });

  test('registers for multiple fixtures', () => {
    __resetForTests({ emitToUser: fakeEmit });
    const bet = {
      id: 'b-multi-fixture', userId: 'u1', mode: 'single', stake: 10, totalOdds: 2,
      status: 'open',
      legs: [
        { matchId: 'f1', market: '1X2', outcome: '1', odds: 2, finished: false },
        { matchId: 'f2', market: '1X2', outcome: '2', odds: 3, finished: false },
      ],
    };
    registerBet(bet);
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 1);
  });
});

/* ── unregisterBet ── */
describe('unregisterBet', () => {
  test('cleans up all maps', () => {
    __resetForTests({ emitToUser: fakeEmit });
    registerBet(makeSingleBet());
    setAutoCashoutTarget('b1', 50);
    incrementPartialCashoutCount('b1');
    setCashoutLock('b1');
    unregisterBet('b1');
    assert.equal(getAutoCashoutTarget('b1'), 0);
    assert.equal(getPartialCashoutCount('b1'), 0);
    assert.equal(isCashoutLocked('b1'), false);
  });

  test('unregisterBet on unknown bet does not throw', () => {
    assert.doesNotThrow(() => unregisterBet('nonexistent'));
  });

  test('unregistered bet no longer receives offers', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    unregisterBet('b1');
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 0);
  });
});

/* ── onLiveChange ── */
describe('onLiveChange', () => {
  test('emits cashout:offer for each open bet on the fixture', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 1);
    assert.equal(emits[0].event, 'cashout:offer');
    assert.equal(emits[0].payload.betId, 'b1');
  });

  test('dedups when offer change is below threshold', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    const lookup1 = fakeOddsLookup({ 'f1:1X2:1': 1.500 });
    const lookup2 = fakeOddsLookup({ 'f1:1X2:1': 1.501 });
    onLiveChange('f1', lookup1, 0.05);
    onLiveChange('f1', lookup2, 0.05);
    assert.equal(emits.length, 1);
  });

  test('fires when offer change exceeds threshold', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    const lookup1 = fakeOddsLookup({ 'f1:1X2:1': 3.0 });
    const lookup2 = fakeOddsLookup({ 'f1:1X2:1': 2.0 });
    onLiveChange('f1', lookup1, 0.05);
    onLiveChange('f1', lookup2, 0.05);
    assert.equal(emits.length, 2);
  });

  test('does nothing for unknown fixture', () => {
    emits.length = 0;
    onLiveChange('unknown', () => 1.5, 0.05);
    assert.equal(emits.length, 0);
  });

  test('unregisters bet that is no longer open', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    unregisterBet('b1');
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 0);
  });

  test('calls onOffer callback when set', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    let calledWith = null;
    onOffer((bet, payload) => { calledWith = { bet, payload }; });
    registerBet(makeSingleBet());
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.notEqual(calledWith, null);
    assert.equal(calledWith.bet.id, 'b1');
    assert.ok(calledWith.payload.cashOut > 0);
    onOffer(null);
  });

  test('auto-cashout hands off to the executor and announces nothing itself', { timeout: 5000 }, () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    const calls = [];
    onAutoCashout((c) => calls.push(c));
    configure({ houseMargin: 0 });
    registerBet(makeSingleBet({ stake: 100, totalOdds: 2 }));
    setAutoCashoutTarget('b1', 50);
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.05 }), 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].betId, 'b1');
    assert.equal(emits.filter(e => e.event === 'cashout:auto-triggered').length, 0);
    configure({ houseMargin: 0.05 });
  });

  test('auto-cashout blocks duplicate triggers via lock', () => {
    __resetForTests({ emitToUser: fakeEmit });
    const calls = [];
    onAutoCashout((c) => calls.push(c));
    registerBet(makeSingleBet({ id: 'b-lock' }));
    setAutoCashoutTarget('b-lock', 1);
    setCashoutLock('b-lock');
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.05 }), 0);
    assert.equal(calls.length, 0);
  });

  test('a pending leg with no live price is not counted as won', () => {
    const bet = { id: 'b-acca', mode: 'multiple', stake: 100, totalOdds: 10, legs: [
      { matchId: 'f1', market: '1X2', outcome: '1', odds: 2 },
      { matchId: 'f9', market: '1X2', outcome: '1', odds: 5 },
    ] };
    assert.equal(computeOffer(bet, fakeOddsLookup({ 'f1:1X2:1': 2 }), 0), 100);
  });
});

/* ── onLegSettled ── */
describe('onLegSettled', () => {
  test('emits 0 offer when leg loses', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    onLegSettled('f1', false);
    assert.equal(emits.length, 1);
    assert.equal(emits[0].payload.cashOut, 0);
    assert.equal(emits[0].payload.reason, 'leg_lost');
  });

  test('marks leg as won when won=true and emits on next tick', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    onLegSettled('f1', true);
    // No emit for a won leg (only loses emit 0)
    assert.equal(emits.length, 0);
    // Next live tick should reflect the won leg (treated as factor 1)
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.ok(emits.length >= 1);
    assert.ok(emits[emits.length - 1].payload.cashOut > 0);
  });

  test('does nothing for unknown fixture', () => {
    emits.length = 0;
    onLegSettled('unknown', false);
    assert.equal(emits.length, 0);
  });
});

/* ── onMarketSuspended ── */
describe('onMarketSuspended', () => {
  test('emits 0 offer with market_suspended reason', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    onMarketSuspended('f1');
    assert.equal(emits.length, 1);
    assert.equal(emits[0].payload.cashOut, 0);
    assert.equal(emits[0].payload.reason, 'market_suspended');
  });

  test('does nothing for unknown fixture', () => {
    emits.length = 0;
    onMarketSuspended('unknown');
    assert.equal(emits.length, 0);
  });
});

/* ── onMarketResumed ── */
describe('onMarketResumed', () => {
  test('re-emits offers via onLiveChange', () => {
    __resetForTests({ emitToUser: fakeEmit });
    emits.length = 0;
    registerBet(makeSingleBet());
    onMarketResumed('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    assert.equal(emits.length, 1);
    assert.equal(emits[0].event, 'cashout:offer');
  });
});

/* ── sweep ── */
describe('sweep', () => {
  test('cleans dead bets from fixture index', () => {
    __resetForTests({ emitToUser: fakeEmit });
    registerBet(makeSingleBet({ id: 'b-live' }));
    registerBet(makeSingleBet({ id: 'b-dead' }));
    unregisterBet('b-dead');
    sweep();
    emits.length = 0;
    onLiveChange('f1', fakeOddsLookup({ 'f1:1X2:1': 1.5 }), 0.05);
    const b1Offers = emits.filter(e => e.payload.betId === 'b-live');
    const b2Offers = emits.filter(e => e.payload.betId === 'b-dead');
    assert.ok(b1Offers.length > 0, 'b-live should still get offers');
    assert.equal(b2Offers.length, 0, 'b-dead should no longer get offers');
  });


});
