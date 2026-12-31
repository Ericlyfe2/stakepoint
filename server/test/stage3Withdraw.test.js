/**
 * End-to-end coverage of the Stage 3 withdrawal rules, over real HTTP against
 * the real route modules.
 *
 * Stage 3 auto-locks the account on entry; an admin unblock lifts it. Min
 * withdrawal is GHS 40,000. No stage ever asks for another deposit.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildTestApp, api, loginSuperAdmin, uniqueEmail } from './helpers/testApp.js';

let app, adminToken;

before(async () => {
  app = await buildTestApp('stage3');
  adminToken = await loginSuperAdmin(app.base);
});

after(async () => {
  await app.close();
});

async function approveDeposit(userToken, amount) {
  const dep = await api(app.base, 'POST', '/wallet/deposit', { token: userToken, body: { amount, method: 'momo' } });
  assert.equal(dep.status, 200);
  const res = await api(app.base, 'POST', `/admin/deposits/${dep.body.transaction.id}/approve`, { token: adminToken });
  assert.equal(res.status, 200, `deposit ${amount} should be approvable`);
}

/** Money that did not come from a deposit, like a winning bet. */
async function win(userId, amount) {
  const { adjustBalance } = await import('../src/db/users.js');
  await adjustBalance(userId, amount);
}

// POST /auth/register is capped at 10 per hour per IP (a real production
// limit), far fewer than this file needs — so accounts are created directly in
// the store and signed in through the real /auth/login route.
async function registerUser(base) {
  const { createUser } = await import('../src/db/users.js');
  const { hashPassword } = await import('../src/services/password.js');
  const email = uniqueEmail('s3');
  const u = await createUser({ email, displayName: 'Stage3 Tester', passwordHash: await hashPassword('Testpass123!'), country: 'GH', emailVerified: true });
  const login = await api(base, 'POST', '/auth/login', { body: { email, password: 'Testpass123!' } });
  assert.equal(login.status, 200, 'test user should be able to sign in');
  return { token: login.body.accessToken, refreshToken: login.body.refreshToken, id: u.id, email };
}

const setStage = (userId, stage) =>
  api(app.base, 'PATCH', `/admin/users/${userId}/stage`, { token: adminToken, body: { stage } });
const setBlocked = (userId, blocked) =>
  api(app.base, 'PATCH', `/admin/users/${userId}/blocked`, { token: adminToken, body: { blocked } });
const getUser = (userId) =>
  api(app.base, 'GET', `/admin/users/${userId}`, { token: adminToken });
const withdraw = (userToken, amount) =>
  api(app.base, 'POST', '/wallet/withdraw', { token: userToken, body: { amount, method: 'momo' } });

/** A fresh account with `firstDeposit` approved, walked up to Stage 3 (auto-blocked). */
async function stage3User(firstDeposit = 1200) {
  const user = await registerUser(app.base);
  await approveDeposit(user.token, firstDeposit); // >= 1000 -> Stage 0
  for (const s of [1, 2, 3]) assert.equal((await setStage(user.id, s)).status, 200);
  const u = await getUser(user.id);
  assert.equal(u.body.user.stage, 3);
  assert.equal(u.body.user.blocked, true, 'entering Stage 3 auto-blocks');
  return user;
}

describe('withdrawing never asks for a deposit', () => {
  test('winnings far above 10x the deposits can be withdrawn at Stage 2 and Stage 3', async () => {
    const user = await registerUser(app.base);
    await approveDeposit(user.token, 1200);
    for (const s of [1, 2]) assert.equal((await setStage(user.id, s)).status, 200);
    await win(user.id, 90000);
    assert.equal((await withdraw(user.token, 20000)).status, 200);

    assert.equal((await setStage(user.id, 3)).status, 200);
    assert.equal((await setBlocked(user.id, false)).status, 200);
    const res = await withdraw(user.token, 40000);
    assert.equal(res.status, 200);
    assert.equal(res.body.transaction.status, 'pending', 'an admin still has to approve it');
  });

  test('no refusal mentions depositing', async () => {
    const user = await registerUser(app.base);
    const unverified = await withdraw(user.token, 600);
    assert.equal(unverified.body.code, 'STAGE_GATE');
    assert.doesNotMatch(JSON.stringify(unverified.body), /deposit/i);

    const blocked = await withdraw((await stage3User(1200)).token, 40000);
    assert.equal(blocked.body.code, 'ACCOUNT_BLOCKED');
    assert.doesNotMatch(JSON.stringify(blocked.body), /deposit/i);
  });
});

describe('Stage 3 — blocked until an admin unblocks', () => {
  test('full journey: blocked -> unblock -> balance check -> withdrawal', async () => {
    const user = await stage3User(1200);
    let res = await withdraw(user.token, 40000);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'ACCOUNT_BLOCKED');

    assert.equal((await setBlocked(user.id, false)).status, 200);
    res = await withdraw(user.token, 40000);
    assert.equal(res.status, 400);
    assert.match(res.body.message || res.body.error || '', /insufficient balance/i);

    await win(user.id, 50000);
    res = await withdraw(user.token, 40000);
    assert.equal(res.status, 200);
    assert.equal(res.body.transaction.amount, 40000);
  });

  test('input limits still apply while blocked is lifted: below-min and above-max', async () => {
    const user = await stage3User(1200);
    assert.equal((await setBlocked(user.id, false)).status, 200);

    const low = await withdraw(user.token, 30000);
    assert.equal(low.status, 400);
    assert.equal(low.body.code, 'STAGE_MIN_WITHDRAW');
    assert.equal(low.body.stageMinWithdraw, 40000);

    const high = await withdraw(user.token, 95001);
    assert.equal(high.status, 400);
    assert.equal(high.body.code, 'MAX_WITHDRAW');
  });

  test('pesewas are accepted, anything finer is rejected, and the debit is exact', async () => {
    const user = await stage3User(1200);
    await approveDeposit(user.token, 60000); // deposits 61,200, balance 61,200
    assert.equal((await setBlocked(user.id, false)).status, 200);

    const tooFine = await withdraw(user.token, 40000.005);
    assert.equal(tooFine.status, 400, 'a fraction of a pesewa must be rejected');

    const before = (await getUser(user.id)).body.user.balance;
    const ok = await withdraw(user.token, 40000.55);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.transaction.amount, 40000.55, 'recorded amount is exactly what was asked');
    assert.equal(ok.body.account.balance, Number((before - 40000.55).toFixed(2)), 'debit is exact to the pesewa');
  });

  test('failed attempts never create a withdrawal or move money', async () => {
    const user = await stage3User(1200);
    const before = (await getUser(user.id)).body.user.balance;

    await withdraw(user.token, 40000); // ACCOUNT_BLOCKED
    assert.equal((await setBlocked(user.id, false)).status, 200);
    await withdraw(user.token, 40000); // insufficient balance

    assert.equal((await getUser(user.id)).body.user.balance, before);
    const txs = await api(app.base, 'GET', '/wallet/transactions?limit=100', { token: user.token });
    assert.equal(txs.body.transactions.filter((t) => t.kind === 'withdraw').length, 0, 'no withdraw row may exist');
  });

  test('re-blocking an unblocked Stage 3 account puts the lock back', async () => {
    const user = await stage3User(1200);
    assert.equal((await setBlocked(user.id, false)).status, 200);
    assert.equal((await setBlocked(user.id, true)).status, 200);

    const res = await withdraw(user.token, 40000);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'ACCOUNT_BLOCKED');
  });
});

describe('the user stays signed in', () => {
  const refresh = (rt) => api(app.base, 'POST', '/auth/refresh', { body: { refreshToken: rt } });

  test('entering Stage 3 (auto-block) does not sign the user out', async () => {
    const user = await registerUser(app.base);
    await approveDeposit(user.token, 1200);
    for (const s of [1, 2]) assert.equal((await setStage(user.id, s)).status, 200);
    assert.equal((await setStage(user.id, 3)).status, 200);
    assert.equal((await getUser(user.id)).body.user.blocked, true);

    // The refresh token issued at login must still be honoured, and the
    // existing access token must still work.
    assert.equal((await api(app.base, 'GET', '/auth/me', { token: user.token })).status, 200);
    const r = await refresh(user.refreshToken);
    assert.equal(r.status, 200, 'refresh token must survive entering Stage 3');
    assert.ok(r.body.accessToken);
  });

  test('an admin block / unblock does not sign the user out either', async () => {
    const user = await stage3User(1200);
    assert.equal((await setBlocked(user.id, false)).status, 200);
    assert.equal((await setBlocked(user.id, true)).status, 200);
    const r = await refresh(user.refreshToken);
    assert.equal(r.status, 200, 'refresh token must survive a block');
  });

  test('suspending an account still ends its sessions', async () => {
    const user = await registerUser(app.base);
    const res = await api(app.base, 'PATCH', `/admin/users/${user.id}/status`, { token: adminToken, body: { action: 'suspend', reason: 'test' } });
    assert.equal(res.status, 200);
    assert.notEqual((await refresh(user.refreshToken)).status, 200, 'suspension must still revoke sessions');
  });
});

describe('a block applies at every stage', () => {
  test('a manually-blocked Stage 2 account gets ACCOUNT_BLOCKED', async () => {
    const user = await registerUser(app.base);
    await approveDeposit(user.token, 1200);
    for (const s of [1, 2]) assert.equal((await setStage(user.id, s)).status, 200);
    assert.equal((await setBlocked(user.id, true)).status, 200);

    const res = await withdraw(user.token, 20000);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'ACCOUNT_BLOCKED');
  });

  test('a blocked account below Stage 2 is still turned away by the stage gate / lock, never paid', async () => {
    const user = await registerUser(app.base);
    await approveDeposit(user.token, 1200); // Stage 0
    assert.equal((await setBlocked(user.id, true)).status, 200);

    const res = await withdraw(user.token, 600);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'ACCOUNT_BLOCKED');
  });
});

describe('leaving Stage 3', () => {
  test('promoting to Stage 4 clears the lock and applies the Stage 4 minimum', async () => {
    const user = await stage3User(1200);
    await approveDeposit(user.token, 60000); // plenty of balance
    assert.equal((await setStage(user.id, 4)).status, 200);
    assert.equal((await getUser(user.id)).body.user.blocked, false);

    const low = await withdraw(user.token, 40000);
    assert.equal(low.body.code, 'STAGE_MIN_WITHDRAW');
    assert.equal(low.body.stageMinWithdraw, 50000);

    const ok = await withdraw(user.token, 50000);
    assert.equal(ok.status, 200);
  });

  test('demoting to Stage 2 clears the lock, so only the Stage 2 rules apply', async () => {
    const user = await stage3User(1200);
    await approveDeposit(user.token, 20000);
    assert.equal((await setStage(user.id, 2)).status, 200);
    assert.equal((await getUser(user.id)).body.user.blocked, false);

    const ok = await withdraw(user.token, 10000);
    assert.equal(ok.status, 200);
  });
});
