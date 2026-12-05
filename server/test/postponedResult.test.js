import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { fileURLToPath } from 'url';
import { api, registerUser, loginSuperAdmin } from './helpers/testApp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data-test-postponed-result');

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.PATHS = JSON.stringify({ data: DATA_DIR });
process.env.JWT_SECRET = 'test-only-secret-do-not-use-in-prod';

// A fixture postponed by mistake must still be finishable, and finishing it
// must pay the open bets exactly once.
describe('finishing a fixture that was postponed by mistake', () => {
  let base, server, sports, users, admin;
  let seq = 0;

  before(async () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', (await import('../src/routes/auth.js')).default);
    app.use('/api/bet', (await import('../src/routes/bet.js')).default);
    app.use('/api/admin/sports', (await import('../src/routes/admin/sports.js')).default);
    app.use('/api/admin/settlement', (await import('../src/routes/admin/settlement.js')).default);
    app.use((await import('../src/middleware/error.js')).errorHandler);
    await (await import('../src/db/store.js')).initStores();
    users = await import('../src/db/users.js');
    users.rebuildEmailIndex();
    await (await import('../src/db/seedAdmins.js')).seedAdmins();
    sports = await import('../src/db/sportsAdmin.js');
    server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
    admin = await loginSuperAdmin(base);
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });

  const asAdmin = (method, url, body) => api(base, method, `/admin${url}`, { token: admin, body });

  /** A correct-score bet of 300 at 9.47 on 2-1, on a fixture then postponed. */
  async function postponedBet() {
    const id = `adm-postponed-${++seq}`;
    const selections = [{ key: '2-1', label: '2-1', odds: 9.47 }, { key: '1-0', label: '1-0', odds: 6.92 }];
    sports.addCustomFixture({ id, sport: 'football', home: `H${seq}`, away: `A${seq}`, kickoff: '23:59', day: '2099-01-01', markets: { CS: { name: 'Correct Score', selections } } });
    const player = await registerUser(base);
    await users.updateUser(player.id, { balance: 300 });
    const { body } = await api(base, 'POST', '/bet/place', {
      token: player.token,
      body: { mode: 'single', stake: 300, selections: [{ matchId: id, market: 'CS', outcome: '2-1', odds: 9.47 }] },
    });
    assert.ok(body.bet, body.error);
    assert.equal((await asAdmin('POST', `/sports/fixtures/${id}/postpone`, {})).status, 200);
    return { id, balance: () => users.getUserById(player.id).balance };
  }

  function assertFinished(id) {
    const { match } = sports.adminLookupFixture(id);
    assert.equal(match.matchStatus, 'finished');
    assert.equal(match.scoreHome, 2);
    assert.equal(match.scoreAway, 1);
  }

  test('recording a result marks it finished and pays once', async () => {
    const p = await postponedBet();
    const res = await asAdmin('POST', `/sports/fixtures/${p.id}/result`, { scoreHome: 2, scoreAway: 1 });
    assert.equal(res.status, 200);
    assertFinished(p.id);
    const paid = p.balance();
    assert.ok(paid >= 2841, `paid ${paid}`);
    await asAdmin('POST', `/sports/fixtures/${p.id}/result`, { scoreHome: 2, scoreAway: 1 });
    assert.equal(p.balance(), paid);
  });

  test('bulk "Set result" finishes and pays', async () => {
    const p = await postponedBet();
    const res = await asAdmin('POST', '/sports/fixtures/bulk', { action: 'set-result', fixtureIds: [p.id], payload: { scoreHome: 2, scoreAway: 1 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.results[0].status, 'result-recorded');
    assertFinished(p.id);
    assert.ok(p.balance() >= 2841);
  });

  test('bulk "Set result" without a score records nothing', async () => {
    const p = await postponedBet();
    const res = await asAdmin('POST', '/sports/fixtures/bulk', { action: 'set-result', fixtureIds: [p.id] });
    assert.equal(res.body.results?.[0]?.status, 'error');
    assert.equal(sports.getResult(p.id), null);
    assert.equal(p.balance(), 0);
  });

  test('the results queue asks for a score instead of offering an empty settle', async () => {
    const p = await postponedBet();
    const { body } = await asAdmin('GET', '/settlement/queue');
    assert.ok(body.pending.some((f) => f.matchId === p.id));
    assert.ok(!body.awaitingSettle.some((f) => f.matchId === p.id));
    await asAdmin('POST', `/settlement/fixtures/${p.id}/result`, { scoreHome: 2, scoreAway: 1 });
    assertFinished(p.id);
    assert.ok(p.balance() >= 2841);
  });

  // The way out on a server that doesn't have the fix yet.
  test('suspend, then mark upcoming, then record the result also pays', async () => {
    const p = await postponedBet();
    for (const action of ['suspend', 'mark-upcoming']) {
      await asAdmin('POST', '/sports/fixtures/bulk', { action, fixtureIds: [p.id] });
    }
    const { match } = sports.adminLookupFixture(p.id);
    assert.ok(!match.finished);
    assert.equal(match.suspended, true);
    await asAdmin('POST', `/sports/fixtures/${p.id}/result`, { scoreHome: 2, scoreAway: 1 });
    assert.ok(p.balance() >= 2841);
  });
});
