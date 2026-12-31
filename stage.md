# stage.md — Withdrawal Side (User + Admin)

This document describes the **withdrawal** implementation in StakePoint/XenBet as it exists in this codebase (read end-to-end across server + client). It covers the user withdrawal flow, server rules/state transitions, admin review flow, realtime updates, local persistence, and coupling points. Deposit is described only where it directly affects withdrawal eligibility.

---

## 1. Scope / key files

### Server (source of truth)
- `server/src/routes/wallet.js` — user wallet API: rules, transactions, deposit request, **withdraw request** (all withdrawal gates live here).
- `server/src/routes/admin/withdrawals.js` — admin pending/list/approve/reject/stats endpoints.
- `server/src/routes/admin/deposits.js` — deposit approve/reject (coupled: deposits fund `totalDeposited`, which gates withdrawals; deposit approval can auto-promote stage).
- `server/src/db/store.js` — KV store (`transactions` store used by wallet/admin). Postgres when `DATABASE_URL` is set, else JSON files under `server/data/`. In-memory cache + debounced flush; `initStores()` must run at boot.
- `server/src/db/users.js` — `adjustBalance` (per-user mutex), `withUserLock`, `updateUser`, `getUserById`, `logActivity`, `publicUser/safeUser`. Balance is stored on user record (not derived from tx list).
- `server/src/services/realtime.js` — Socket.IO `/live` (user room `user:<id>`) and `/admin` (global room). Emit helpers: `emitToUser`, `emitAdmin`, `emitAll`.
- `server/src/middleware/adminAuth.js` — `requireAdmin` (Bearer admin token, scope=`admin`, active/non-suspended, valid `adminRole`) + `requireRole(...)` (super_admin bypasses role list). `audit()` records admin actions.
- `server/src/index.js` — mounts routes:
  - `/api/wallet` -> `walletRouter`
  - `/api/admin/withdrawals` -> `adminWithdrawalsRouter`
  - `/api/admin/deposits` -> `adminDepositsRouter`
  - maintenance gate before most routes; `/api/health` and `/api/settings` stay public.

### Client (user)
- `client/src/pages/WithdrawPage.jsx` — withdrawal UI, client-side gating/modals, submits withdraw, shows recent withdrawals.
- `client/src/pages/WalletPage.jsx` — wallet summary + recent transactions (shows withdrawal status pills).
- `client/src/api/betApi.js` — `withdraw(amount, method)`, `fetchTransactions()`, `fetchWalletRules()`, auth/refresh handling.
- `client/src/lib/txCache.js` — per-user localStorage tx cache (`bv_tx_cache:<userId>`), merge/dedupe/sort, cleared-marker reconciliation.
- `client/src/providers/AccountProvider.jsx` — global account state, deposit dialog, realtime handlers for `withdraw:approved` / `withdraw:rejected` / `wallet:update` / `wallet:pending` / deposit events / tx-cleared, opens withdraw route.
- `client/src/App.jsx` — route `/withdraw` -> `WithdrawPage`.

### Client (admin)
- `client/src/pages/admin/WithdrawalsPage.jsx` — admin withdrawals panel (Pending/History tabs, approve/reject, polling + realtime).
- `client/src/api/adminApi.js` — `adminListPendingWithdrawals`, `adminListWithdrawals`, `adminApproveWithdrawal`, `adminRejectWithdrawal`, admin token storage/refresh.
- `client/src/api/adminSocket.js` — `/admin` socket client (`onAdmin`).
- `client/src/layout/AdminShell.jsx` — nav entry "Withdrawals" -> `/admin/withdrawals` (permission `finance.withdrawals.approve`).

### Tests (behavioral reference)
- `server/test/stage3Withdraw.test.js` — real-HTTP coverage of Stage 3 ordered gates, boundaries, no-side-effects on failed attempts, session survival.
- `client/src/pages/WithdrawPage.stage3.test.jsx` (exists; UI-side stage 3 behavior companion).

---

## 2. Data model (shared transaction ledger)

Withdrawals are rows in the shared `transactions` KV store (`createStore('transactions', {})`), keyed by `userId` -> array of tx objects (newest first, capped to 500 by `pushTx`).

### Withdrawal transaction shape (actual fields used)
```js
{
  id: 'tx-<Date.now()>-<rand4>',   // e.g. tx-1784201165513-jo50
  userId: 'u-...',                 // implied by store key (admin attaches user summary when listing)
  at: '2026-...Z',
  kind: 'withdraw',
  amount: <number>,                // positive requested amount (GHS)
  method: 'momo' | 'vodafone' | 'airteltigo' | 'card' | string,
  status: 'pending' | 'completed' | 'rejected',
  balanceAfter: <number>,          // snapshot after reservation (request time) or refund (reject)

  // set by admin action:
  approvedAt?: ISOString,
  approvedBy?: admin email/id,
  rejectedAt?: ISOString,
  rejectedBy?: admin email/id,
  rejectReason?: string | null,
}
```

### Important semantics
- **Withdrawal request debits balance immediately** (funds reserved) and creates a `pending` withdraw tx.
- **Admin approve** only finalizes the record (`pending -> completed`), **no balance change** (money already reserved).
- **Admin reject** refunds the reserved amount (`adjustBalance(+amount, { allowNegative: true })`) and marks tx `rejected`.
- Deposit is the inverse for balance effect: deposit request does not credit balance; admin approval credits balance.

This prevents double-spend while a withdrawal is pending.

---

## 3. User withdrawal flow (end-to-end)

### 3.1 Entry points / UI
- `WithdrawPage.jsx` (`/withdraw`, routed in `App.jsx`):
  - requires logged-in account; otherwise redirects to `/login?next=/withdraw`.
  - loads recent txs: primes from local cache (`readTxCache(account.id)` filtered to withdraw kinds), then fetches server `GET /wallet/transactions`, merges via `mergeTxLists`, writes cache.
  - shows balance, phone, method switch (MTN/Vodafone/AT), amount input, quick +10/+50/+100/+500/+1000 and Max, rules list, recent withdrawals.
  - tabs: `Mobile Money` (active form) / `Card` (info-only "unavailable").
- `WalletPage.jsx` also exposes "Withdraw" CTA (`openWithdraw()` -> navigates `/withdraw`) and shows withdraw-cap info (`floor(totalDeposited / 0.10)`) plus recent tx status pills.
- `AccountProvider.openWithdraw()` gates by auth, then navigates to `/withdraw`.

### 3.2 Client-side pre-submit checks (WithdrawPage)
Constants/UI rules:
- `MIN_WITHDRAW_DEFAULT = 550` (stage 0/1 default, also flat-min backdoor accounts)
- `STAGE2_MIN_WITHDRAW = 10_000`, `STAGE3_MIN_WITHDRAW = 40_000`, `STAGE4_MIN_WITHDRAW = 50_000`
- `MAX_WITHDRAW = 95_000`
- `WITHDRAW_DEPOSIT_RATIO = 0.10`
- Amount validity: `>= MIN_WITHDRAW(stage-aware) && <= MAX_WITHDRAW && !overBalance && hasValidCents` (max 2 decimals / pesewas).
- Backdoor flat-min phones: `0246350785`, `0256507252` (UI). Server also has backdoor handling (`isBackdoorUser`) for min-withdraw.

Stage logic (client mirrors server intent):
- `stage` normalized to 0-4 (null/non-finite -> 0 in UI for min calc; server treats null as neutral gate).
- `isBlocked = !!account.blocked`.
- **Blocked + not Stage 3:** show "account blocked" modal immediately.
- **Stage 0 or 1:** show "Deposit requirement" modal (needs GHS 1000 deposit + admin verification). No submit.
- **Stage 2 or 3:** withdrawal restricted below Stage 4; confirmation step is not used. Ordered condition:
  1. If deposit-ratio not met (`totalDeposited < amount*10%`) -> show "Additional deposit required" modal.
  2. Else if blocked (Stage 3 case) -> show "account blocked" modal.
  3. Else show extra-deposit modal (blocks submission below Stage 4 per current code path). 
- **Stage 4 (VIP):** show "Confirm to Withdraw" modal; on confirm calls API.

> Note: The UI contains stage-aware messaging/modals; server remains authoritative (all gates rechecked server-side).

### 3.3 Submit / API call
On confirm (Stage 4 path): `withdraw(amtNum, method)` from `client/src/api/betApi.js`:
- `POST /api/wallet/withdraw` body `{ amount, method }` (JSON), bearer user token via `rawFetch`.
- On success: updates account in context (`data.account`), prepends tx to local list, closes confirm modal, opens "Pending Request" modal, clears amount.
- On failure: closes confirm modal and shows inline error.

`betApi.rawFetch` behavior matters for UX reliability:
- 60s timeout, abort -> "Server unreachable..." error.
- On 401, tries one refresh (`/auth/refresh`) using stored refresh token; only clears tokens on explicit 401/403 refresh rejection.

### 3.4 Post-submit user feedback / realtime
After request accepted by server:
- Immediate response returns `{ ok, account (sanitized), transaction }`.
- Server emits to user room: `wallet:update` (balance debited), `withdraw:pending`.
- Server emits to admin room/global: `wallet:withdraw` (admin panel chime/refresh).

When admin acts:
- `withdraw:approved` -> AccountProvider shows toast, adds persistent notification, OS notification (`osNotify`), de-duped by tx id.
- `withdraw:rejected` -> AccountProvider shows warning toast, adds persistent notification, OS notification; message states amount refunded. Balance refund is carried by `wallet:update` emitted by server.
- `wallet:update` updates in-memory balance.

Wallet/withdraw pages also rely on local tx cache merge so recent history survives transient backend/data loss.

---

## 4. Server withdrawal rules (authoritative)

Endpoint: `POST /api/wallet/withdraw` (`server/src/routes/wallet.js`)
Middleware: `requireAuth`, `validate(withdrawSchema)`.
(Email verification is not enforced here; deposit/withdraw use auth only. `requireEmailVerified` is imported but not used on this route.)

### 4.1 Validation schema
```js
amount: number
  .min(MIN_WITHDRAW)            // 550
  .max(1_000_000)               // schema ceiling; route then enforces MAX_WITHDRAW 95,000
  .refine(<=2 decimal places)   // pesewas only
method: optional string <= 40 chars
```
Also deposit schema: min `MIN_DEPOSIT = 300`, max `100000`.

### 4.2 Constants (server)
- `MIN_DEPOSIT = 300`
- `MIN_WITHDRAW = 550`
- `MAX_WITHDRAW = 95_000`
- `WITHDRAW_DEPOSIT_RATIO = 0.10` (must have deposited >= 10% of requested withdrawal)
- `STAGE_PROMOTE_THRESHOLD = 1000` (deposit auto-promotes Neutral -> Stage 0)
- `STAGE3_UNBLOCK_THRESHOLD = 2000` (message/reference; blocked popup text)
- `STAGE_MIN_WITHDRAW = { 2: 10_000, 3: 40_000, 4: 50_000 }`

### 4.3 Gate order (actual code)
1. **Normalize stage** (`null/undefined` => null; numeric clamped 0..4).
2. **Blocked gate (first) except Stage 3**:
   - if `user.blocked && stage !== 3` => `403 ACCOUNT_BLOCKED` with message to deposit GHS 2000 and contact support.
3. **Stage gate**:
   - if stage is `null | 0 | 1` => `403 STAGE_GATE` ("deposit GHS 1000 and be verified by admin before withdrawing").
4. **Stage minimum**:
   - `stageMinWithdraw = isBackdoorUser(user) ? MIN_WITHDRAW : (STAGE_MIN_WITHDRAW[stage] ?? MIN_WITHDRAW)`
   - if amount < stageMinWithdraw => `400 STAGE_MIN_WITHDRAW`.
5. **Global max per transaction**:
   - if amount > `MAX_WITHDRAW` (95,000) => `400 MAX_WITHDRAW`.
6. **Deposit-ratio gate (10%)**:
   - `required = round2(amount * 0.10)`, `totalDeposited = Number(user.totalDeposited || 0)`
   - if `totalDeposited < required` => `400 DEPOSIT_GATE` with required/totalDeposited.
7. **Stage 3 second condition (blocked lock, only after 10% passes)**:
   - if `user.blocked` => `403 ACCOUNT_BLOCKED`.
8. **Balance check**:
   - if `amount > user.balance` => `400 "Insufficient balance."`
9. **Reserve funds + create pending tx**:
   - `updated = await adjustBalance(user.id, -amount)` (mutex; fails if insufficient due to race)
   - `tx = pushTx(user.id, { kind:'withdraw', amount, method, status:'pending', balanceAfter: updated.balance })`
   - log activity `withdraw_requested`
   - emit `wallet:update` (delta -amount, reason `withdraw_pending`), emit `withdraw:pending`, emit admin `wallet:withdraw`
   - respond `200 { ok: true, account: sanitized(updated), transaction: tx }`

### 4.4 Stage 3 rationale (as implemented)
- Stage 3 is auto-blocked on entry (admin stage change logic; referenced by tests/comments).
- User must satisfy 10% deposit requirement first (`DEPOSIT_GATE`), then sees blocked lock (`ACCOUNT_BLOCKED`) until admin unblocks.
- No money moves / no withdraw tx created on failed attempts.

### 4.5 Related wallet endpoints
- `GET /api/wallet/transactions` (auth): paginated (`offset`, `limit<=100`, default 20) newest-first.
- `GET /api/wallet/rules` (auth): returns `minDeposit`, `minWithdraw` (global 550), `withdrawDepositRatio`, `totalDeposited`, `maxWithdrawByRatio`.
  - Note: rules endpoint returns global minWithdraw (550), not stage-specific min; UI computes stage min itself.

---

## 5. Admin withdrawal flow

### 5.1 Access control
All admin withdrawal routes require:
- `requireAdmin` (valid admin bearer token; scope admin; account exists; role admin; not suspended; valid adminRole).
- `requireRole('finance_admin')` (super_admin passes automatically).

### 5.2 Endpoints (`server/src/routes/admin/withdrawals.js`)

#### `GET /admin/withdrawals/pending`
- Scans all txs (`txStore.all()`), filters `kind==='withdraw' && status==='pending'`.
- Attaches user summary `{id,email,displayName,phone}`.
- Sorts newest first.
- Returns `{ pending: [...] }`.

#### `GET /admin/withdrawals` (history/list)
- Optional `status`, `q` (matches user email/displayName/id/method), `limit`.
- Returns `{ withdrawals: [...] }`.

#### `POST /admin/withdrawals/:id/approve`
- Finds tx by id across all users.
- Validates found, kind withdraw, status pending.
- **No balance mutation** (funds already reserved at request time).
- Marks tx `completed`, stamps `approvedAt`, `approvedBy`.
- Logs activity `withdraw_approved`.
- Emits user `withdraw:approved` (transaction).
- Emits admin `withdraw:approved`.
- Audits `withdraw.approve`.
- Returns `{ ok: true, transaction }`.

#### `POST /admin/withdrawals/:id/reject`
- Validates body `{ reason?: string <= 500 }`.
- Finds pending withdraw tx.
- **Refunds reserved funds**: `adjustBalance(foundUserId, foundTx.amount, { allowNegative: true })`.
- Marks tx `rejected`, stamps `rejectedAt/rejectedBy/rejectReason`, sets `balanceAfter` to refunded balance.
- Logs activity `withdraw_rejected`.
- Emits user `wallet:update` (delta +amount, reason `withdraw_rejected`) and `withdraw:rejected` (transaction + reason).
- Emits admin `withdraw:rejected`.
- Audits `withdraw.reject` (warning).
- Returns `{ ok: true }`.

#### `GET /admin/withdrawals/stats`
- Aggregates over all withdraw txs (all statuses): totals, today totals, pending totals, last-30-day daily sums.
- Returns `{ totalCount,total,todayCount,todayTotal,pendingCount,pendingTotal,daily[] }`.

### 5.3 Admin UI behavior (`WithdrawalsPage.jsx`)
- Tabs: **Pending** / **History**.
- Loads pending on mount and polls every 8s (`REFRESH_MS = 8000`); first load seeds seen IDs.
- Also subscribes to admin socket event `wallet:withdraw`:
  - de-dupes by transactionId
  - shows toast
  - OS notification (`requestNotificationPermission` called; `notify`)
  - plays chime
  - reloads pending list
- Approve action: `adminApproveWithdrawal(id)`, toast success/failure, reload.
- Reject action: confirm dialog ("refund reserved funds"), calls `adminRejectWithdrawal(id, {})` (no reason field captured in UI), toast, reload.
- History tab lazy-loads `adminListWithdrawals()`.
- Displays amount via `moneyFmt(Math.abs(tx.amount))`, method labels, age/date, status badges, processed-by.

### 5.4 Admin API client
- `client/src/api/adminApi.js` uses separate admin token keys (`sp_admin_access`, `sp_admin_refresh`) and `/api/admin` base.
- Auto-refreshes admin access token once on 401 using refresh token.

---

## 6. Realtime/events

### Server emits (withdraw-related)
- On withdraw request (`/wallet/withdraw`):
  - `emitToUser(userId, 'wallet:update', { balance, delta: -amount, reason: 'withdraw_pending', method })`
  - `emitToUser(userId, 'withdraw:pending', { transaction, amount, method })`
  - `emitAdmin('wallet:withdraw', { userId, amount, method, transactionId })`
- On admin approve:
  - `emitToUser(foundUserId, 'withdraw:approved', { transaction })`
  - `emitAdmin('withdraw:approved', { userId, amount, transactionId, approvedBy })`
- On admin reject:
  - `emitToUser(foundUserId, 'wallet:update', { balance, delta: +amount, reason: 'withdraw_rejected' })`
  - `emitToUser(foundUserId, 'withdraw:rejected', { transaction, reason })`
  - `emitAdmin('withdraw:rejected', { userId, amount, transactionId, rejectedBy })`

### Client handling
- `AccountProvider.jsx` listens on `/live` user socket:
  - `wallet:update` -> updates balance.
  - `withdraw:pending` -> toast + append tx to local cache.
  - `withdraw:approved` -> toast + notification + OS notify.
  - `withdraw:rejected` -> toast + notification + OS notify.
- `WithdrawalsPage.jsx` listens on `/admin` socket:
  - `wallet:withdraw` -> toast + OS notify + chime + reload pending.

Socket notes:
- `/live` auth optional but user is attached from token if valid; user joins `user:<id>`.
- `/admin` requires valid admin token and active admin.

---

## 7. State/storage & consistency notes

### Balance vs transaction log
- Balance is authoritative on user record (`users` store) and adjusted via `adjustBalance()` under per-user mutex (`withBalanceLock`).
- `transactions` store is a ledger/log used for UI/admin review; not the balance source of truth.
- Admin "clear user tx history" (in admin users routes, noted in depowith.readme) deletes tx history but keeps balance/totalDeposited; emits `wallet:transactions-cleared` and stamps `txClearedAt`.

### Tx store characteristics
- `txStore` is global KV object `{ [userId]: Transaction[] }`.
- Admin pending/history scans `txStore.all()` (O(total tx users/rows)) � acceptable at current scale; would need indexed DB query at higher volume.
- `pushTx` caps per-user history to 500.

### Concurrency/idempotency
- User withdraw request uses `adjustBalance` lock when debiting.
- Admin reject uses `adjustBalance` lock when refunding.
- Admin approve has no balance mutation (idempotent in effect), but does not use a transaction/lock around tx status transition; two admins racing could both pass pending check/read before write (low-risk but possible in this store model). Reject similarly reads/writes tx list without explicit tx-row lock.
- `findPendingWithdrawal`/`findTransaction` scan whole store by id (no user scoping in URL).

### Local cache (client)
- `txCache.js` stores up to 50 txs per user in localStorage.
- Merge policy: server entries win on id collision; cache fills missing; sorted desc by date.
- `reconcileTxCleared(userId, txClearedAt)` clears local cache once per clear timestamp (handles offline-missed clear events).
- Withdraw page and wallet page both prime from cache then merge server results.

---

## 8. Withdrawal-specific UI states/messages

### WithdrawPage modals/states
- `Deposit requirement` (stage 0/1 gate): asks for GHS 1,000 deposit/verification.
- `Account verification successful` (transition Stage 1 -> 2 observed live).
- `Additional deposit required` (stage 2/3 deposit-ratio condition) showing amount, required extra (10%), available approved credit, still needed.
- `account blocked` (blocked gate / stage 3 condition 2) with "go to deposit", "Contact Support" (`/help`), close.
- `Confirm to Withdraw` (Stage 4) showing remaining amount, network, masked mobile number, amount.
- `Pending Request` after successful submission.

### Status labels
- Tx status `completed` shown as **Approved** in user UI.
- Pending/Rejected shown accordingly.

---

## 9. Coupling points / dependencies

- **Deposits -> withdrawals:** `totalDeposited` (incremented only on admin deposit approval) powers 10% withdrawal gate and withdraw cap display.
- **Stage system:** admin-controlled stages + auto Neutral->Stage 0 on qualifying approved deposit (`STAGE_PROMOTE_THRESHOLD=1000`). Stage affects min withdrawal and gate behavior.
- **Blocked flag:** admin-controlled (`/admin/users/:id/blocked`), also auto-set on Stage 3 entry (per comments/tests); affects withdrawal gate ordering.
- **Admin roles/auth:** finance_admin (or super_admin) required for withdrawal admin actions.
- **Realtime:** improves UX but polling/cache provide fallback.

---

## 10. Observed gaps / risks (factual)

1. **Stage-min mismatch risk (client default):** WithdrawPage normalizes unknown stage to `0` for min calculation (`MIN_WITHDRAW_DEFAULT`), while server treats `null` as neutral/stage-gated and uses `STAGE_MIN_WITHDRAW[stage] ?? MIN_WITHDRAW` for min only after stage gate passes. UI can display GHS 550 min for neutral users, but server will reject with `STAGE_GATE` anyway. (Server is authoritative.)
2. **Admin reject reason not captured in UI:** WithdrawalsPage calls `adminRejectWithdrawal(id, {})` with no reason prompt/input; server supports optional reason.
3. **No admin bulk approve/reject for withdrawals:** deposits have `approve-all`/`reject-all`; withdrawals do not.
4. **No explicit tx-row locking on admin approve/reject:** status transition is read-then-write on tx array; concurrent admin actions could race (rare).
5. **Scan-based tx lookup:** pending/history/stats/find-by-id scan all users' tx arrays; OK for small scale, not indexed.
6. **Rules endpoint is not stage-specific:** `/wallet/rules` returns global minWithdraw=550; stage-specific mins are hardcoded in client/server constants.
7. **Client Stage 2/3 submit path:** code shows extra-deposit modal for non-blocked stage 2/3 cases and blocks confirmation (comment says "confirmation only exists at Stage 4"); behavior is intentionally restrictive but means no actual submit attempt from Stage 2/3 unless promoted/unblocked and moved to Stage 4.
8. **Method support/UI:** server accepts any trimmed method string; UI offers momo/vodafone/airteltigo and has card tab marked unavailable.

---

## 11. Quick verification references

- Stage 3 ordered gates / no side effects / session survival: `server/test/stage3Withdraw.test.js`.
- Withdrawal UI stage 3 behavior: `client/src/pages/WithdrawPage.stage3.test.jsx`.
- Payout/settlement reliability (wallet-adjacent): `server/test/payoutReliability.test.js`.

---

## 12. Practical mental model

- **User asks to withdraw** -> server validates gates -> **immediately reserves funds** -> pending tx created -> admin notified.
- **Admin approves** -> finalize tx only.
- **Admin rejects** -> refund reserved funds -> mark rejected -> user notified.
- **Deposits matter** because approved deposit total controls both stage progression (first >=1000) and 10% withdraw eligibility.
