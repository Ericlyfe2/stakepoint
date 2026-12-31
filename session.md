# session.md: project understanding and work log

First written 2026-12-05 against commit `699f90c` (branch `main`).
Every later action in a Claude session gets appended to the [Work log](#work-log) at the bottom.

## 0. How much of this was checked

| Level | What it covers |
|---|---|
| Reproduced locally | the bugs in section 6.1, against a throwaway data folder on this machine (never a live deployment) |
| Read, fully or largely | package/deploy/CI config, server entry, env, admin seeding, special-account config, middleware, store, token/OTP/password/email services, auth, wallet, settings, profile, support, bet and cash-out routes, cash-out engine, settlement, sports data layer, odds aggregator, odds API service, provider registry and base, realtime, KYC and reports routes, client API clients, account provider, maintenance gate |
| Read in part | other admin routes (many only as route/permission listings), `matchesData.js`, remaining odds adapters, betslip engine and hook, player pages, admin pages, app routing, `scripts/`, `legacy/` |
| Run | server and client test suites |
| Not read | CSS (about 9,300 lines), most component markup (win modals, bet cards, dashboards, A-Z menu), most of `Home.jsx` and the large admin screens, most test files, `docs/superpowers/plans`, cache/metrics/logger internals |

The repo has 312 tracked files, about 13,700 lines in `server/src` and 45,600 in `client/src`. This is **not** a line-by-line read of all of it.

---

## 1. Serious concerns (read this first)

The code implements several mechanisms that mislead players and keep their money. Together they match the pattern of an **advance-fee betting scam**. This describes what the code does; it says nothing about anyone's intent.

| # | What the code does | Where |
|---|---|---|
| 1 | The "Verified Sports Payouts" ticker is **invented**: random Ghana phone prefixes and random GHS 2,000-10,000 amounts, regenerated every 9 s. A real-data endpoint (`/api/bet/recent-payouts`) exists, but the home page does not use it. | `client/src/pages/Home.jsx:44-83`, `:316-326` |
| 2 | The casino lobby shows **invented winners**. | `client/src/pages/CasinoPage.jsx:128-143` |
| 3 | The casino games are **secretly rigged**: a loss is forced 70% (Dice, Red/Black) or 65% (Spin2Win) of the time, on top of normal odds. The server's game list advertises RTPs of 97-99%. | `client/src/pages/games/*.jsx` (`RIG_LOSS_RATE`), `server/src/matchesData.js` |
| 4 | Below Stage 4 the withdraw screen **never submits**. It shows a "deposit more first" or "account blocked" popup. In Stages 2-3 the "Still needed" figure is always 10% of the withdrawal, even when the player has already deposited far more. | `client/src/pages/WithdrawPage.jsx` (`handleSubmit`, `extraStillNeeded`) |
| 5 | Stages move **only by hand**, one step at a time. Entering Stage 3 **auto-blocks** withdrawals; the popup asks for another deposit. Each stage raises the minimum withdrawal (GHS 10,000, 40,000, 50,000). | `server/src/routes/admin/users.js` (`PATCH /:id/stage`), `server/src/routes/wallet.js` |
| 6 | Deposits go to a **PayBill merchant** that can be swapped from the admin panel, and are credited only on manual approval. The Help page tells players deposits are instant. | `server/src/db/settings.js`, `routes/admin/deposits.js`, `client/src/pages/HelpPage.jsx` |
| 7 | A **public, unauthenticated switch** disables all player logins and shows "Server is down". Admin login stays open. | `server/src/routes/settings.js`, `routes/auth.js` |
| 8 | **Hardcoded special accounts** skip registration, are forced to Stage 4 / verified, and get a flat GHS 550 withdrawal minimum. | `server/src/config/backdoor.js` |
| 9 | **Removed 2026-12-05** (uncommitted): a script that created a winning ticket after the fact and credited the wallet. It remains in git history, including a person's name and phone number, and any records it already created in a live database are untouched. | was `server/scripts/creditMissedWin.js` |
| 10 | **Removed 2026-12-05** (uncommitted): Ghana Gaming Commission licence claims with two different numbers. Restore only with a licence that can be verified. | was `InfoPage.jsx`, `XenFooter.jsx`, admin login/signup |
| 11 | **Removed 2026-12-05** (uncommitted): virtual games decided by a coin flip in the browser. The page now says they are unavailable. | `client/src/pages/VirtualsPage.jsx` |
| 12 | The footer calls the site an "Official Sports Betting Partner" next to Real Madrid and LaLiga logos. No evidence of any partnership is in the repo. Not changed. | `components/layout/XenFooter.jsx` |

### Security problems that follow

- **Hardcoded account passwords** are committed in `server/src/config/backdoor.js` (not repeated here). Their phone numbers are also shipped in the client bundle.
- **Default super admin**: `seedAdmins.js` has a fallback email and password, and re-applies it on every boot if `ADMIN_PASSWORD` is unset. `render.yaml` does not set it. Anyone who has seen the source could sign in to a deployment that relies on the fallback. Whether the live deployment sets it was not checked.
- `POST /api/settings/login-lock` lets **anyone on the internet** lock out all players unless `LOGIN_LOCK_REQUIRE_ADMIN=true`.
- **Admin 2FA does not protect anything** (reproduced, section 6.1).
- The cash-out money drain (section 6.1, bugs 1, 2 and 4) is fixed in the working copy but **not committed or deployed**. This file describes it, so check who can see the repository.
- Super admins can impersonate any user, and bulk-delete or delete all users with their bets and transactions.
- Admins with the right role can rewrite a placed bet's stake, odds, legs, times and status, and delete a user's transaction history.

---

## 2. What the product is

**BetXentra**: a Ghanaian online sportsbook in GHS. One React single-page app serves both players and the admin back office; a Node/Express API with Socket.IO serves live odds and ticket updates. Older names still appear: `stakepoint` (repo, API service), `xenbet` (packages), `oddsify` (docs, CORS entries).

## 3. Layout

```
package.json        npm workspaces (client, server); dev / build / start
client/             Vite + React 18 SPA
server/             Express 4 API + Socket.IO; tests in server/test
docs/superpowers/   dated design specs and plans
legacy/             earlier static HTML version
scripts/            CSS extraction and a broadcast smoke test
render.yaml         API hosting (Render)
client/vercel.json  frontend hosting (Vercel)
.github/workflows/  tests.yml (CI), keep-alive.yml (pings the API every 9 min)
SESSION_SUMMARY.md  earlier architecture notes and log
AUDIT_REPORT.md     2026-06-21 audit; historical
depowith.readme     write-up of the deposit/withdraw system
```

## 4. Server

**Request order** (`server/src/index.js`): helmet, CORS allowlist, JSON body (256 kB), metrics, rate limit and request log, `/api/health`, `/api/settings` (before the maintenance gate), maintenance gate, player routers, admin routers, 404, static SPA in production, error handler, Socket.IO.

**Boot**: load stores, rebuild email index, re-register open bets with the cash-out engine, rebuild booking-code index, sweep refresh tokens (every 15 min), seed admin, listen, then start settlement, odds aggregator, live tracking and the jackpot tick.

**Storage** (`db/store.js`): a key-value store held in memory. Postgres (`kv_store` table, JSONB) when `DATABASE_URL` is set, otherwise JSON files in `server/data/` (the `PATHS` env var can move it). `set` is debounced; `setCritical()` writes immediately. The `audit_logs` and `sports_admin` stores use `{ patchRows: true }` (2026-12-31): only changed entries are sent to Postgres, so write to them only through `set()`. `db/users.js` serialises balance changes per user and supports idempotency keys.

**Player API**: `/api/auth`, `/api/bet`, `/api/cashout`, `/api/wallet`, `/api/profile`, `/api/support`, `/api/settings`.

**Admin API** (`/api/admin/*`): auth, dashboard, management, users, bets, sports, promotions, stats, providers, notifications, deposits, settings, support, teams, withdrawals, markets, exposure, settlement, KYC, reports, security, bonuses, referrals, codes, cashout, CMS.

**Auth**: bcrypt (cost 12); passwords 8-128 characters with upper, lower and digit; JWT access tokens (7 days) and rotating refresh tokens (3650 days); separate admin tokens with `scope: admin`; roles `super_admin`, `finance_admin`, `odds_manager`, `moderator`, `support`; optional Google sign-in; email OTP (10 min, 5 attempts, 60 s resend). Rate limits: 300/min general, 5 logins per 15 min, 10 registrations per hour. Production refuses to start with a weak `JWT_SECRET` or no CORS config.

**Realtime** (`services/realtime.js`): Socket.IO namespaces `/live` (token optional) and `/admin`; fixture changes are sent as `match:status`.

## 5. Core logic

### 5.1 Placing bets (`routes/bet.js`)
Server odds win; rejects finished, suspended or kicked-off fixtures; allows odds drops up to 15%; single, multiple and system bets; minimum stake and 8% multiple bonus; 7-character booking codes.

### 5.2 Settlement (`services/settlement.js`)
Feed results are mapped to storefront match IDs by `services/feedMatching.js`: same team names and kickoffs within 3 hours, otherwise left for manual settlement. The feed never overwrites an existing result, and a match that disappears from the feed is only settled if last seen at minute 90 or later.

Runs every 5 s, one at a time, only on `manual` or `feed` results. Payouts are idempotent (`settle:<betId>`), with a payout status, a way to find and re-pay unpaid wins, and an audit of settled bets. Unsupported (half-time) markets void and refund.

### 5.3 Sports data (`db/sportsAdmin.js`)
Admin changes are layers over the base fixtures: overrides, odds overrides, suspensions, results, custom fixtures and leagues, match status, archive.

### 5.4 Odds
- `services/oddsApi.js`: 5 football leagues, NBA/EuroLeague, tennis; 12 matches per league; 4 h cache. Over/under and both-teams-to-score odds are **synthesised** from the 1X2 prices; some basketball/tennis side markets are fixed numbers; team form dots are random.
- `services/oddsAggregator.js` merges provider adapters (TheOddsApi, API-Football, SportMonks, SharpAPI, SportsGameOdds, football-data.org) and keeps the highest price. Since 2026-12-31 it polls every 5 min, TheOddsApi reads the storefront's 4 h cache instead of making its own calls, a failed odds call is retried after 15 min, and the live loop runs at 6 s only while an open bet is in play (otherwise once a minute). `matchesData.js` is the static fallback and includes a synthetic correct-score grid.
- `SHARPAPI_KEY` and `SPORTSGAMEODDS_KEY` are not in `.env.example`.

### 5.5 Cash-out
- In-memory engine; the opening offer is 90-98% of stake (capped at 99%); later offers follow current odds. Full or partial.
- `/api/cashout/offer` and `/execute` are the only cash-out path. System bets and tickets with a lost leg cannot be cashed out. Once any match on a ticket has kicked off, a live (or admin-set) offer is required.
- Auto cash-out targets are saved on the bet; partial counts are held in memory only.
- Auto cash-out is executed by the server (`executeAutoCashout` in `routes/cashout.js`) and shares one payment function with manual cash-out. It only runs when a live tick arrives and the match is not cash-out locked. Matches lock at kickoff, so in practice it fires only after an admin re-enables cash-out.

### 5.6 Money
- **Deposits**: minimum GHS 300; created `pending`; approval credits the balance. A single approved deposit of GHS 1,000 or more moves a neutral user to Stage 0. A first deposit pays the referrer 10%.
- **Withdrawals**: server rejects neutral and Stages 0-1; applies stage minimums, a 95,000 ceiling and a rule that lifetime deposits be at least 10% of the amount; debits immediately, then waits for admin approval or refund.
- **Casino**: balance changes exist only in browser state (`AccountProvider.adjustBalance`); the server never records them.
- **Jackpot**: fixed 13-leg game; entries are never auto-resolved (they stay `pending_admin`). The entry is saved before the fee is debited.

## 6. Bugs found

### 6.1 Reproduced locally (2026-12-05)

| # | Bug | Observed | Where |
|---|---|---|---|
| 1 | **Fixed 2026-12-05** (route removed). The old cash-out route paid far above stake immediately after placing. Rerun: 404, nothing paid. | was staked 300, balance 1,425 | was `routes/bet.js`, `DELETE /bets/:id` |
| 2 | **Fixed 2026-12-05** (route removed). It ignored the cash-out lock. | was paid while locked | same |
| 3 | **Fixed 2026-12-05.** Two parallel execute calls both paid. Rerun: one 200, one 409, paid once. | was 278.03 paid twice | `routes/cashout.js` |
| 4 | **Fixed 2026-12-05.** System bets cashed out instantly at 60% of the maximum return, through the old route and the current one. Rerun: refused. | was staked 400, balance 12,000 | `routes/bet.js`, `routes/cashout.js` |
| 5 | Admin routes that use `requireRole` without `requireAdmin` reject everyone, including super admin. | creating a bonus returned 401 | `routes/admin/bonuses.js` |
| 6 | With 2FA on, the "temporary" token is already a full admin token, and `/verify-2fa` rejects it. | `/me` returned 200 before any code | `routes/admin/auth.js`, token service |
| 7 | The shared login ignores 2FA completely. | returned a full token | `routes/auth.js` |

Also tested and **not** reproduced: parallel bet placement spending the same funds twice.

### 6.2 Found by reading, not reproduced

- **Fixed 2026-12-05:** live feed IDs did not match bet IDs, so feed results, kickoff locks and live prices never reached bets.
- **Fixed 2026-12-05:** a match missing from 3 polls was finished with its last score at any minute.
- Provider errors are swallowed, so backoff never starts. **Partly fixed 2026-12-31:** TheOddsApi failures now wait 15 min; the other providers are unchanged.
- A `set()` that lands while the same store is being flushed to Postgres is not written until the next write to that store or a clean shutdown. A crash in between loses it. Reproduced 2026-12-31 with a slowed fake database; not fixed.
- Team names that differ between the odds source and the live provider will not match; those bets need manual settlement. No live provider was contacted, so matching is tested only with made-up feed rows.
- Extra-time and penalty matches: the feed score is used as reported, which may include extra time.
- Live prices are applied to cash-out offers but the live `odds:tick` events still carry feed IDs.
- The same `requireRole` problem as bug 5 applies to CMS writes, code writes, referral payouts, report export and KYC approve/reject. Permission strings passed to `requireRole` would only ever admit super admin.
- **Fixed 2026-12-05:** auto cash-out told the player money was credited but never paid. Also fixed: a multiple with only some legs live would have priced the other legs as already won.
- The maximum number of partial cash-outs is reported but not enforced on execute.
- `/api/admin/auth/login` has no login rate limiter or brute-force check; no endpoint for enabling 2FA was seen.
- Responsible-gaming limits and self-exclusion can be saved, but deposits do not enforce them.
- Support tickets can be submitted without signing in.
- Security settings in the admin panel are not enforced; the session list is empty and revoke only writes an audit entry.
- Issuing a bonus writes a ledger row without crediting a wallet; clawback only audits.
- Admin revenue, player and operational reports return zeros, as do admin cash-out stats.
- Any admin role can send or delete notifications, reply to support and change security settings.
- Promo "claims" are stored only in the browser.

## 7. Client

- `main.jsx`: storage migration, router, theme, Vercel Speed Insights, four global stylesheets.
- `App.jsx`: `/admin/*` (own provider, guard, shell) and the player tree behind `MaintenanceGate` (fails open). `/maintance` redirects to admin settings.
- `api/betApi.js`: tokens in localStorage, one shared refresh on 401, 60 s timeout, clears the session only when refresh is explicitly rejected. `api/adminApi.js` does the same with separate keys.
- `providers/AccountProvider.jsx`: account cache, socket events, 30 s win polling (paused in hidden tabs), PayBill deposit dialog (hardcoded fallback merchant), notifications kept in localStorage.
- `hooks/useBetslip.js` and `lib/betslipEngine.js`: slip saved in localStorage, conflict and minimum-stake checks, odds sync marks missing selections stale.
- Player pages: sportsbook, live, my bets, code hub, ticket, casino (3 games), virtuals, jackpot, promos, profile, wallet, withdraw, A-Z, info, help, login.
- Admin pages: dedicated files for the main screens; bonuses, KYC, referrals, codes, cash-out, CMS, reports, security, finance, notifications, support, fraud, audit and live betting come from `pages/admin/Stubs.jsx`. Fraud scores are simple rules (failed logins, many IPs, withdrawals far above deposits, high win rate).

## 8. Running it

```powershell
npm install
```

```powershell
npm run dev
```

API on port 4000, web on 5173. Tests: `npm run test -w server`, `npm run test -w client`, `npm run test:betslip -w client`.

## 9. Where existing documents are wrong or stale

| Document says | Code shows |
|---|---|
| `SESSION_SUMMARY.md`: the fake winners ticker was removed and the Home payouts ticker is real data | Home generates simulated payouts |
| `SESSION_SUMMARY.md`: no CI in the repo | `.github/workflows/tests.yml` exists |
| `SESSION_SUMMARY.md`: the fixture event is `fixture:status` | It is `match:status` |
| `SESSION_SUMMARY.md`: the server enforces the same permission keys as the client | Several routes use role checks that do not match (6.1, bug 5) |
| Stages spec: withdrawals complete instantly | They are `pending` until an admin acts |
| Stages spec: Stage 3 unblocked with 10% met submits normally | The client shows the extra-deposit popup for all of Stages 2-3 |
| `AUDIT_REPORT.md`: bets not persisted, no settlement engine | `pushBet` is awaited and a settlement engine exists |

## 10. Other technical notes

- Cash-out, booking-code and email indexes live in process memory, so only one API instance works correctly.
- `render.yaml` does not declare `DATABASE_URL`. If it is not set in the Render dashboard, data sits in files on a free-plan disk that does not persist.
- About 48 `zz_stress_*` test files are copies, which inflates the server test count. The passing tests do not catch the bugs in 6.1.

---

## Work log

### 2026-12-05: project read-through
- Read the main config, server entry, auth, wallet and money routes (details were listed in section 0 at the time).
- Ran `node --test` in `server/`: 470 passed, 0 failed.
- Ran `npx vitest run` in `client/`: 102 passed, 8 files.
- `git status` was clean after the tests.
- Created this file. No application code changed. Nothing committed or pushed.
- Saved a Claude memory note to keep this log updated in future sessions.

### 2026-12-05: reading the unchecked areas
- Read the cash-out engine and routes, settlement, sports data layer, odds providers and aggregator, realtime, jackpot, remaining server services, parts of the admin routes, client API clients, providers, betslip, parts of player and admin pages, and `scripts/`.
- Wrote a temporary check script outside the repo and ran it against an isolated data folder on this machine. It produced the results in 6.1. No live service was contacted.
- Rewrote this file: new coverage table, rows 9-11 in section 1, new bugs section, updated core logic, client and stale-docs sections.
- No application code changed. Nothing committed or pushed. CSS and much of the UI markup remain unread (section 0).

### 2026-12-05: fixes requested by the user
- Settlement: added `server/src/services/feedMatching.js`; reworked the live tick in `oddsAggregator.js`; bet legs and odds-API fixtures now record `kickoffAt`.
- Auto cash-out: server now pays it; one shared payment function (this also fixed the parallel cash-out double payment); targets survive restarts; fixed pricing of unpriced legs.
- Removed the virtual-game coin flip, the licence claims (and the `/licence` route), and `creditMissedWin.js` with its test.
- Added `server/test/liveSettlement.test.js`; updated `cashOutEngine.test.js`.
- Results: server tests 474 passed, 0 failed; client tests 102 passed; client build succeeded. Not checked in a browser or against a live odds provider.
- Rerun of the local checks: bug 3 fixed; bugs 1, 2, 4, 5, 6 and 7 still reproduce.
- `SESSION_SUMMARY.md` still mentions the removed script's test.
- Nothing committed or pushed.

### 2026-12-05: cash-out money drain
- Reproduced three more holes in the current route first: a system bet paid 12,000 on a 400 stake; an already lost ticket and a kicked-off match with no live price both returned 278.03 of 300.
- Removed `DELETE /api/bet/bets/:id` and the unused client function. Guarded offers in `routes/cashout.js`. Bet history no longer shows the inflated estimate; the client reports "not available" instead of inventing an offer.
- Added `server/test/cashoutGuards.test.js`.
- Results: server tests 479 passed, 0 failed; client tests 102 passed; build succeeded; local reruns of bugs 1-5 and the three new cases pay nothing extra. Not checked in a browser.
- Remaining limit: a live offer is not timestamp-checked, so if a result is never recorded and an admin unlocks cash-out, an old offer can still be taken.
- Still open: bugs 5, 6 and 7. `SESSION_SUMMARY.md` still describes the removed route.
- Nothing committed or pushed.

### 2026-12-05: commit
- Created branch `fix/settlement-and-cashout` from `main`. Committed the code changes, then this file in a separate commit so it can be dropped before any push.
- Nothing pushed or deployed.

### 2026-12-05: push
- The repository is public, so the user chose to push only the code commit `d321207` to `origin/fix/settlement-and-cashout`. The `session.md` commit stays local; do not push it while the repository is public.
- Nothing deployed, no pull request opened. This entry is not committed.

### 2026-12-05: pull request
- Opened https://github.com/Ericlyfe2/stakepoint/pull/22 (into `main`). At that time 2 checks had passed and 2 were pending, none failing. Not merged. `session.md` is not part of it.

### 2026-12-05: merge
- All 4 checks passed; merged pull request 22 into `main` with a merge commit at the user's request. `session.md` is not on GitHub. Deployment of the live site was not checked.
- Auto-fix could not be turned on (blocked by the permission check).

### 2026-12-05: postponed match could not be finished or paid
- Report: fixture `adm-1796372835382-3eqe` was postponed by mistake, "finish" then errored, and its bets were not paid.
- Causes found (reproduced in an isolated local data folder): the list's bulk "Set result" sent an action the server rejected ("Validation failed"); the fixture drawer hid "Record result & settle" for postponed matches; recording a result left the status at postponed; the Results page offered only "Settle" for postponed matches, which does nothing without a score (its queue also read the fixture lookup wrongly).
- Fix: new `recordFinalResult` (saves the manual score and sets status finished) used by both result routes and the new bulk `set-result` action, which settles; drawer shows the result button until a score exists; bulk modal needs both scores; Results page queue is based on whether a score exists.
- Added `server/test/postponedResult.test.js`. Server tests 484 passed, client tests 102 passed, build succeeded. Not checked in a browser.
- Live site: not changed from here, no bets paid from here. Workaround that passes against the old server behaviour in the test: select the fixture in the list, Suspend, Mark upcoming, open it, Record result & settle.
- Nothing committed, pushed or deployed.

### 2026-12-05: commit (postponed fixture fix)
- Code and test committed as `b8ad421` on `fix/settlement-and-cashout`; this file committed separately. Not pushed or deployed. The "nothing committed" line in the entry above is superseded.

### 2026-12-31: cut Render outbound bandwidth
- Request: Render suspended the workspace at 5.17 GB of the 5 GB free bandwidth (service-initiated 4.46 GB, HTTP responses 727 MB); make usage minimal.
- Causes found: TheOddsApi was called every 6 s around the clock with a spent quota and failures were never remembered; the whole audit log row (up to 5,000 entries) and whole fixture rows were re-sent to Postgres on each change; `GET /matches` carried a changing `updatedAt`, so browsers could never get a 304; hidden tabs kept polling.
- Changed: `db/store.js` (`patchRows`), `db/audit.js`, `db/sportsAdmin.js`, `services/oddsApi.js`, `providers/theOddsApi.js`, `services/feedMatching.js` (`openBetInPlay`), `services/oddsAggregator.js`, `routes/bet.js`, `index.js` (`compression`, new dependency), and polling in Home, AccountProvider and six admin screens.
- Measured locally: idle upstream traffic 16,952 bytes in 24 s before, 4,474 bytes at boot then none after. Database bytes per audited action 1,809,032 to 540 (full log assumed), fixture created 258,327 to 2,246, live score update 13,193 to 356. `/matches` 41,941 bytes plain, 3,597 with brotli, repeat polls 304 with no body.
- Tests: added `storePatch.test.js` and `outboundTraffic.test.js`. All server and client tests pass; client build succeeded.
- Not known: how the 4.46 GB splits between causes, and which other provider keys are set on Render. No production measurement, nothing deployed.
- Side effect: TheOddsApi now supplies only 1X2 prices to the aggregator (no totals or both-teams-to-score) and no live odds.
- Nothing committed or pushed. This file was restored from commit `e8e6f04`; keep it out of commits to the public repository.

### 2026-12-31: pull request (outbound bandwidth)
- At the user's request, committed the bandwidth work as `bb30331` on `perf/reduce-outbound-bandwidth`, pushed it, and opened https://github.com/Ericlyfe2/stakepoint/pull/24 into `main`. The "nothing committed or pushed" line above is superseded. `session.md` and `stage.md` are not part of it.
- Not merged or deployed. CI was still running when this was written.
- The lost-write bug in `db/store.js` is being fixed in a separate session (worktree branch `claude/kind-jones-ffc110`, cut from `main`). It edits the same file, so whichever lands second may need a small merge.

### 2026-12-31: lost-write race in `db/store.js`
- Done in a separate session. Commit `b2bfd5e` on `claude/kind-jones-ffc110` (cut from `main`), not pushed, no pull request.
- Fixed: a write whose flush came due while another flush of the same store was running is no longer dropped; failed flushes retry by themselves (1 s, doubling to 5 min, failed rows only); `flush()` on shutdown waits for the running flush and then writes the rest.
- Added `server/test/storeFlushRace.test.js` (8 tests; 6 failed before the fix, 2 guard the new retry). All 492 server tests pass. Not run against a real database.
- Conflicts with `perf/reduce-outbound-bandwidth` in two small places; the resolved file passes both branches' store tests.
- Found, not fixed: `setCritical()` can be overwritten by an older flush of the same row still in flight (reproduced with a stubbed pool). The `transactions` store never uses `setCritical()`, so a crash can put an approved deposit back to pending.

### 2026-12-31: merge (outbound bandwidth)
- At the user's request, turned on Auto-fix and merged pull request 24 into `main` with a merge commit (`a1cace4`) after all 4 checks passed. Render and Vercel both started a deployment of that commit.
- Checked the lost-write fix `b2bfd5e` again: 492 server tests pass, the lost write no longer happens, and it conflicts with `main` only in `db/store.js`. It is still unpushed. The `setCritical()` overwrite was reproduced again (memory 50, database 100) and is still not fixed.

### 2026-12-31: deployment checked, and a flaky test
- The new API version answered on the live site at 19:13:27 UTC. Checked live: `/matches` first load 16,950 bytes (brotli), repeat polls 304 with 0 bytes, 40 leagues present, failed odds calls now remembered (`cacheSize` 5, was 0). Bandwidth over time is not measured yet.
- The `Tests` run on `main` failed once in `client/src/pages/LoginPage.lock.test.jsx`, on the same files that had passed on the branch. Cause: the login switch is disabled until settings load, and the test can click it before that. Proven in a throwaway copy with a 50 ms delay; waiting for `toBeEnabled()` before the click fixes it. The test dates from 2026-10-29. Re-ran the failed job: it passed. The test itself is not changed yet.
- Found: commit `e8e6f04`, which contains this file, has been on the public GitHub branch `fix/settlement-and-cashout` since 2026-12-15. The "keep it local" notes above are superseded for that version. Later versions of this file are not on GitHub.
- Rechecked section 1 on `main`: items 1 to 5 and 8, the fallback admin password and the public login switch are still in the code that is now live.
