import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { fileURLToPath } from 'url';
import { api, registerUser } from './helpers/testApp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '../data-test-cashout-guards');

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.PATHS = JSON.stringify({ data: DATA_DIR });
process.env.JWT_SECRET = 'test-only-secret-do-not-use-in-prod';

// Drives the real routes: each case is a way cash-out used to hand out money.
describe('cash-out guards', () => {
  let base, server, sports, users;
  let seq = 0;

  before(async () => {
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', (await import('../src/routes/auth.js')).default);
    app.use('/api/bet', (await import('../src/routes/bet.js')).default);
    app.use('/api/cashout', (await import('../src/routes/cashout.js')).default);
    app.use((await import('../src/middleware/error.js')).errorHandler);
    await (await import('../src/db/store.js')).initStores();
    sports = await import('../src/db/sportsAdmin.js');
    users = await import('../src/db/users.js');
    server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}/api`;
  });

  after(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => setTimeout(r, 100));
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });

  function fixture() {
    const id = `adm-guard-${++seq}`;
    const selections = [{ key: '1', label: '1', odds: 5 }];
    sports.addCustomFixture({ id, sport: 'football', home: `H${seq}`, away: `A${seq}`, kickoff: '23:59', day: '2099-01-01', markets: { '1X2': { name: '1X2', selections } } });
    return id;
  }

  async function placed(ids, extra = {}) {
    const player = await registerUser(base);
    await users.updateUser(player.id, { balance: 400 });
    const { body } = await api(base, 'POST', '/bet/place', {
      token: player.token,
      body: { mode: 'single', stake: 400, selections: ids.map((matchId) => ({ matchId, market: '1X2', outcome: '1', odds: 5 })), ...extra },
    });
    assert.ok(body.bet, body.error);
    return { ...player, bet: body.bet, balance: () => users.getUserById(player.id).balance };
  }

  async function execute(p) {
    const { body } = await api(base, 'POST', `/cashout/offer/${p.bet.id}`, { token: p.token });
    const res = await api(base, 'POST', `/cashout/execute/${p.bet.id}`, { token: p.token, body: { acceptedAmount: body.offer ?? 0 } });
    return { offer: body.offer, status: res.status };
  }

  test('before kickoff the opening offer is below the stake and pays once', async () => {
    const p = await placed([fixture()]);
    const r = await execute(p);
    assert.equal(r.status, 200);
    assert.ok(r.offer < 400);
    assert.equal(p.balance(), r.offer);
  });

  test('the old DELETE route no longer exists', async () => {
    const p = await placed([fixture()]);
    const res = await api(base, 'DELETE', `/bet/bets/${p.bet.id}`, { token: p.token });
    assert.equal(res.status, 404);
    assert.equal(p.balance(), 0);
  });

  test('system bets cannot be cashed out', async () => {
    const p = await placed([fixture(), fixture(), fixture()], { mode: 'system', systemType: 'trixie', stake: 100 });
    const r = await execute(p);
    assert.equal(r.offer, null);
    assert.equal(r.status, 409);
    assert.equal(p.balance(), 0);
  });

  test('a ticket with a lost leg cannot be cashed out', async () => {
    const id = fixture();
    const p = await placed([id]);
    sports.setResult(id, 0, 3, 'manual');
    assert.equal((await execute(p)).status, 409);
    assert.equal(p.balance(), 0);
  });

  test('after kickoff the opening offer is withdrawn until there is a live price', async () => {
    const id = fixture();
    const p = await placed([id]);
    sports.patchOverride(id, { day: '2000-01-01' });
    assert.equal((await execute(p)).status, 409);
    assert.equal(p.balance(), 0);
  });
});
