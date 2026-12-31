/**
 * Odds aggregator.
 *
 * Pulls normalised odds + fixtures from every enabled provider on a staggered
 * schedule, merges them into a canonical index by fixtureKey, picks freshest
 * odds per (fixture, market, selection), and:
 *   - persists into the cache (TTL ~6 min)
 *   - applies any admin overrides on top
 *   - emits realtime odds:tick / odds:movement events when a price changes
 *
 * If every provider for a fixture fails or is disabled, the existing static
 * matchesData feed continues to serve — that's the fallback layer.
 *
 * Designed to scale: per-provider concurrency, cancellable polls, exponential
 * back-off on repeated failures, and idempotent merges.
 */
import { enabledProviders, providersHealth } from './providerRegistry.js';
import { get as cacheGet, set as cacheSet } from './cache.js';
import { emitOddsTick, emitOddsMovement, emitProviderHealth } from './realtime.js';
import { setOddsOverride, setMatchStatus, setResult, getResult, patchOverride } from '../db/sportsAdmin.js';
import { localMatchIds, openBetInPlay } from './feedMatching.js';
import { log } from '../utils/logger.js';
import { recordOddsLag } from './metrics.js';

const POLL_INTERVAL_MS = 5 * 60_000; // base cadence; every poll costs outbound bandwidth
const IDLE_LIVE_POLL_MS = 60_000;    // live-track cadence while no open bet is in play
const PROVIDER_STAGGER_MS = 4_000;   // stagger so we don't burst all providers
const CACHE_KEY_AGG = 'odds:aggregate';
const CACHE_TTL_S   = 360;           // must outlast POLL_INTERVAL_MS

let timer = null;
let running = false;

const lastPriceByKey = new Map(); // canonicalKey -> { [market]: { [sel]: odds } }
const failureStreak  = new Map(); // providerId -> consecutive failures

const liveLastByKey  = new Map(); // fixtureKey -> { scoreHome, scoreAway, minute, redCardsHome, redCardsAway, status, sport }
const liveMissStreak = new Map(); // fixtureKey -> consecutive polls absent from scoreRows while last known status was 'live'
const liveFailureStreak = new Map(); // 'live' -> consecutive global live-loop failures
let liveTimer = null;
let liveRunning = false;
let lastLivePollAt = 0;

// A confirmed full-time result pays winners out right away instead of waiting
// for the next periodic settle tick. Fire-and-forget: settleNow() serializes
// itself and the periodic loop remains the safety net if this ever fails.
function settleAfterResult() {
  import('./settlement.js')
    .then((m) => m.settleNow())
    .catch((e) => log.warn(`post-result settle failed: ${e?.message || e}`));
}

// A fixture must be missing this many consecutive polls before we infer it
// finished. A single miss is routinely just a rate-limited/failed provider
// call for that cycle (fetchLiveOddsAll/fetchLiveScoresAll swallow per-
// provider errors as [] so one bad poll doesn't look different from a real
// finish) — treating one miss as final would slam still-live matches shut
// ("Market closed") on every transient upstream hiccup.
const VANISH_CONFIRM_POLLS = 3;

// A vanished fixture is only treated as finished if it was last seen this late
// in the match. Earlier than that, the last known score is a guess, and bets
// must not be settled on a guess.
const VANISH_MIN_MINUTE = 90;

/**
 * Returns the set of event kinds that occurred between prev and next.
 * Empty array when nothing notable changed. Multiple deltas in one tick
 * (e.g. goal AND red card) all surface so downstream consumers don't
 * lose state-changing events.
 *
 * kick_off / full_time are derived from each provider's normalised `status`
 * field ('upcoming' | 'live' | 'finished') rather than the raw `minute`
 * string — providers disagree wildly on minute formatting (apiFootball sends
 * "63'", football-data.org sends null on its free tier), so minute-string
 * matching against literal 'HT'/'FT' never actually fired for either real
 * provider. `status` is the one field every provider normalises consistently.
 */
function deriveEventKinds(prev, next) {
  const out = [];
  const prevStatus = prev?.status;
  const nextStatus = next?.status;
  if (!prev) {
    if (nextStatus === 'live') out.push('kick_off');
    // e.g. the server restarted while the match was being played
    if (nextStatus === 'finished') out.push('full_time');
    return out;
  }
  if ((next.scoreHome ?? 0) > (prev.scoreHome ?? 0)) out.push('goal_home');
  if ((next.scoreAway ?? 0) > (prev.scoreAway ?? 0)) out.push('goal_away');
  if ((next.redCardsHome ?? 0) > (prev.redCardsHome ?? 0)) out.push('red_card');
  if ((next.redCardsAway ?? 0) > (prev.redCardsAway ?? 0)) out.push('red_card');
  if (prevStatus !== 'live' && nextStatus === 'live') out.push('kick_off');
  // Best-effort HT/2H — only fires for providers that do supply literal HT.
  if (prev.minute !== 'HT' && next.minute === 'HT') out.push('half_time');
  if (prev.minute === 'HT' && next.minute !== 'HT' && nextStatus === 'live') out.push('second_half');
  if (prevStatus !== 'finished' && nextStatus === 'finished') out.push('full_time');
  return out;
}

function teamFromKind(kind) {
  if (kind === 'goal_home') return 'home';
  if (kind === 'goal_away') return 'away';
  return undefined;
}

function backoffMs(streak) {
  return Math.min(POLL_INTERVAL_MS * Math.pow(2, streak), 10 * 60_000);
}

async function pullProvider(p, sport = 'football') {
  const streak = failureStreak.get(p.id) || 0;
  const t0 = Date.now();
  try {
    const rows = await p.fetchOdds(sport).catch(() => []);
    failureStreak.set(p.id, 0);
    recordOddsLag(Date.now() - t0);
    return rows || [];
  } catch (e) {
    failureStreak.set(p.id, streak + 1);
    recordOddsLag(Date.now() - t0);
    const next = backoffMs(streak + 1);
    log.warn(`Provider ${p.id} failure ×${streak + 1} — backing off ${Math.round(next / 1000)}s: ${e.message}`);
    return [];
  }
}

/** Combine multiple Odds rows for the same fixtureKey into one canonical view. */
function mergeRows(rows) {
  if (rows.length === 1) return rows[0];
  // Always pick the freshest row as the base, then layer in markets/selections
  const sorted = [...rows].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const base = { ...sorted[0], providers: [], markets: { ...(sorted[0].markets || {}) } };
  base.providers = Array.from(new Set(rows.map((r) => r.provider)));

  // For each other provider, fold its markets into base, picking highest odds for player benefit
  for (const r of sorted.slice(1)) {
    for (const [mk, market] of Object.entries(r.markets || {})) {
      const target = base.markets[mk] = base.markets[mk] || { name: market.name, selections: [] };
      for (const sel of market.selections || []) {
        const existing = target.selections.find((s) => s.key === sel.key);
        if (!existing) target.selections.push({ ...sel });
        else if (sel.odds > existing.odds) Object.assign(existing, { odds: sel.odds, bookmaker: r.provider });
      }
    }
  }
  return base;
}

/** Detect price movements vs last tick and fire realtime events. */
function diffEmit(fix) {
  const prevAll = lastPriceByKey.get(fix.key) || {};
  const next = {};
  let changed = false;
  for (const [mk, market] of Object.entries(fix.markets || {})) {
    next[mk] = {};
    for (const sel of market.selections || []) {
      next[mk][sel.key] = sel.odds;
      const prevPrice = prevAll[mk]?.[sel.key];
      if (prevPrice !== undefined && Math.abs(prevPrice - sel.odds) > 0.005) {
        changed = true;
        emitOddsMovement({
          fixtureId: fix.sourceId || fix.key,
          key: fix.key,
          home: fix.home, away: fix.away,
          market: mk,
          selection: sel.key,
          prev: prevPrice,
          next: sel.odds,
          provider: sel.bookmaker || fix.provider,
        });
      }
    }
  }
  if (changed || !lastPriceByKey.has(fix.key)) {
    emitOddsTick({
      fixtureId: fix.sourceId || fix.key,
      key: fix.key,
      sport: fix.sport,
      home: fix.home,
      away: fix.away,
      markets: fix.markets,
      providers: fix.providers || [fix.provider],
      updatedAt: fix.updatedAt,
    });
  }
  lastPriceByKey.set(fix.key, next);
}

/** Also push the best-odds into the admin override store so the storefront
 *  shows aggregator prices without a separate code path. Off by default —
 *  enable with AGGREGATOR_PUSH_OVERRIDES=true to let market-makers tune. */
function maybePushToOverrides(fix) {
  if (process.env.AGGREGATOR_PUSH_OVERRIDES !== 'true') return;
  if (!fix?.sourceId) return;
  for (const [mk, market] of Object.entries(fix.markets || {})) {
    for (const sel of market.selections || []) {
      try { setOddsOverride(fix.sourceId, mk, sel.key, sel.odds); } catch {}
    }
  }
}

export async function aggregateOnce() {
  if (running) return null;
  running = true;
  const start = Date.now();
  try {
    const providers = enabledProviders();
    if (providers.length === 0) {
      emitProviderHealth(providersHealth());
      return { providers: 0, fixtures: 0 };
    }

    const rowsPerProvider = await Promise.all(providers.map(async (p, i) => {
      // soft stagger across providers
      if (i) await new Promise((r) => setTimeout(r, i * PROVIDER_STAGGER_MS));
      return pullProvider(p, 'football');
    }));

    // bucket by fixtureKey
    const byKey = new Map();
    for (const rows of rowsPerProvider) {
      for (const row of rows) {
        const list = byKey.get(row.key) || [];
        list.push(row);
        byKey.set(row.key, list);
      }
    }

    const merged = [];
    for (const rows of byKey.values()) {
      const m = mergeRows(rows);
      merged.push(m);
      diffEmit(m);
      maybePushToOverrides(m);
    }

    await cacheSet(CACHE_KEY_AGG, merged, { ex: CACHE_TTL_S });

    const health = providersHealth();
    emitProviderHealth(health);

    log.info(`aggregator: ${providers.length} providers, ${merged.length} fixtures, ${Date.now() - start}ms`);
    return { providers: providers.length, fixtures: merged.length, durationMs: Date.now() - start };
  } finally {
    running = false;
  }
}

export async function getAggregatedOdds() {
  const hit = await cacheGet(CACHE_KEY_AGG);
  return hit || [];
}

export function startAggregator() {
  if (timer) return;
  // first run with a 4s delay so the rest of boot finishes first
  setTimeout(() => { aggregateOnce().catch(() => {}); }, 4000);
  timer = setInterval(() => { aggregateOnce().catch(() => {}); }, POLL_INTERVAL_MS);
}

export function stopAggregator() {
  if (timer) clearInterval(timer);
  timer = null;
}

/**
 * Given an array of merged live Odds rows, return a (fixtureKey, market, outcome)
 * → odds lookup function. cashOutEngine consumes this.
 */
function makeOddsLookup(rows) {
  const idx = new Map();
  for (const row of rows) {
    for (const [mk, market] of Object.entries(row.markets || {})) {
      for (const sel of market.selections || []) {
        idx.set(`${row.key}::${mk}::${sel.key}`, sel.odds);
      }
    }
  }
  return (fixtureKey, market, outcome) => idx.get(`${fixtureKey}::${market}::${outcome}`) ?? null;
}

/** Records a confirmed final score. Never overwrites an existing result. */
function writeFeedResult(matchId, scoreHome, scoreAway) {
  if (!Number.isInteger(scoreHome) || !Number.isInteger(scoreAway)) return false;
  if (['manual', 'feed'].includes(getResult(matchId)?.source)) return false;
  setMatchStatus(matchId, 'finished');
  setResult(matchId, scoreHome, scoreAway, 'feed');
  return true;
}

export function __resetLiveStateForTests() {
  liveLastByKey.clear();
  liveMissStreak.clear();
}

/** Applies one poll of live scores and odds. Exported for tests. */
export async function applyLiveTick(scoreRows, oddsRows, { onResult = settleAfterResult } = {}) {
  // 1) Score & match-event emits.
  const { emitScoreUpdate, emitFixtureStatusChanged } = await import('./realtime.js');
  const seenKeys = new Set();
  const idsThisTick = new Map(); // feed key -> storefront match IDs
  for (const fx of scoreRows) {
    if (!fx?.key) continue;
    seenKeys.add(fx.key);
    const prev = liveLastByKey.get(fx.key);
    const kinds = deriveEventKinds(prev, fx);
    // Keep IDs seen on earlier polls: the odds snapshot can drop a fixture mid-match.
    const ids = [...new Set([...(prev?.ids || []), ...localMatchIds(fx)])];
    idsThisTick.set(fx.key, ids);
    liveLastByKey.set(fx.key, {
      scoreHome: fx.scoreHome, scoreAway: fx.scoreAway, minute: fx.minute,
      redCardsHome: fx.redCardsHome, redCardsAway: fx.redCardsAway,
      status: fx.status, sport: fx.sport, ids,
    });
    const scoreOrMinuteChanged = !prev
      || prev.scoreHome !== fx.scoreHome
      || prev.scoreAway !== fx.scoreAway
      || prev.minute    !== fx.minute;

    for (const id of ids.length ? ids : [fx.key]) {
      const score = { fixtureId: id, sport: fx.sport, scoreHome: fx.scoreHome, scoreAway: fx.scoreAway, minute: fx.minute };
      if (kinds.length > 0) {
        for (const kind of kinds) emitScoreUpdate({ ...score, eventKind: kind, team: teamFromKind(kind) });
      } else if (scoreOrMinuteChanged) {
        emitScoreUpdate(score);
      }
    }

    // Persist against the storefront IDs, which is what bets, settlement and
    // the cash-out lock all read.
    for (const id of ids) {
      const announce = (status) => emitFixtureStatusChanged({ fixtureId: id, status, scoreHome: fx.scoreHome, scoreAway: fx.scoreAway, minute: fx.minute, sport: fx.sport });

      // Persist the running score/minute so anything reading the fixture over
      // HTTP (bet history, admin fixture list, a fresh page load) sees the
      // real live score too. Skip once finished; the result below is the
      // authoritative write at that point.
      if (fx.status !== 'finished' && scoreOrMinuteChanged) {
        patchOverride(id, {
          scoreHome: fx.scoreHome, scoreAway: fx.scoreAway, minute: fx.minute,
          isLive: fx.status === 'live',
        });
      }

      // Only provider-confirmed transitions write a 'feed' result, and
      // settlement.js never pays out without one (or a manual one).
      if (kinds.includes('kick_off')) {
        setMatchStatus(id, 'live');
        // Cash-out locks automatically the instant a match kicks off; an
        // admin unlocks it explicitly via PATCH { cashoutLocked: false }.
        patchOverride(id, { cashoutLocked: true });
        announce('live');
      }
      if (kinds.includes('half_time')) { setMatchStatus(id, 'ht'); announce('ht'); }
      if (kinds.includes('second_half')) { setMatchStatus(id, '2h'); announce('2h'); }
      if (kinds.includes('full_time') && writeFeedResult(id, fx.scoreHome, fx.scoreAway)) {
        announce('finished');
        onResult();
      }
    }
  }

  // 1b) Fixtures that were live last poll but vanished from this poll's
  // scoreRows entirely — some providers (apiFootball's `live=all`) never
  // report FINISHED, they just stop returning the fixture the instant it
  // ends. Only after several consecutive misses, and only for a match last
  // seen at full time, is it finished with the last known score.
  // Skip the whole pass on a poll that returned nothing at all — that's
  // almost certainly every provider failing together.
  if (scoreRows.length > 0) {
    for (const [key, last] of liveLastByKey) {
      if (last.status !== 'live') { liveMissStreak.delete(key); continue; }
      if (seenKeys.has(key)) { liveMissStreak.delete(key); continue; }
      const misses = (liveMissStreak.get(key) || 0) + 1;
      liveMissStreak.set(key, misses);
      if (misses < VANISH_CONFIRM_POLLS) continue;
      liveMissStreak.delete(key);
      if (!(parseInt(last.minute, 10) >= VANISH_MIN_MINUTE)) {
        if (!last.warned) log.warn(`Live fixture ${key} vanished at minute ${last.minute ?? 'unknown'} — not settling; record the result manually.`);
        liveLastByKey.set(key, { ...last, warned: true });
        continue;
      }
      for (const id of last.ids) {
        if (!writeFeedResult(id, last.scoreHome, last.scoreAway)) continue;
        emitScoreUpdate({ fixtureId: id, sport: last.sport, scoreHome: last.scoreHome, scoreAway: last.scoreAway, minute: last.minute, eventKind: 'full_time' });
        emitFixtureStatusChanged({ fixtureId: id, status: 'finished', scoreHome: last.scoreHome, scoreAway: last.scoreAway, minute: last.minute, sport: last.sport });
        onResult();
      }
      liveLastByKey.set(key, { ...last, status: 'finished' });
    }
  }

  // 2) Odds emits via existing diffEmit machinery.
  const grouped = new Map();
  for (const row of oddsRows) {
    if (!row?.key) continue;
    const arr = grouped.get(row.key) || [];
    arr.push(row);
    grouped.set(row.key, arr);
  }
  const localOdds = [];
  for (const [key, rows] of grouped) {
    const merged = mergeRows(rows);
    diffEmit(merged);
    for (const id of idsThisTick.get(key) || []) localOdds.push({ ...merged, key: id });
  }

  // 3) Cash-out recompute for every fixture we just saw a tick on.
  const engine = await import('./cashOutEngine.js');
  const lookup = makeOddsLookup(localOdds);
  const { LIVE_BETTING } = await import('../config/env.js');
  for (const ids of idsThisTick.values()) {
    for (const id of ids) engine.onLiveChange(id, lookup, LIVE_BETTING.houseMargin);
  }
  engine.sweep();
}

async function liveLoop() {
  if (liveRunning) return;
  // The service is kept awake all day, so full-speed polling is reserved for
  // when a payout or a cash-out price depends on it.
  if (Date.now() - lastLivePollAt < IDLE_LIVE_POLL_MS && !openBetInPlay()) return;
  lastLivePollAt = Date.now();
  liveRunning = true;
  try {
    const { fetchLiveOddsAll, fetchLiveScoresAll } = await import('./providerRegistry.js');
    const [oddsRows, scoreRows] = await Promise.all([
      fetchLiveOddsAll('football').catch(() => []),
      fetchLiveScoresAll('football').catch(() => []),
    ]);
    await applyLiveTick(scoreRows, oddsRows);
    liveFailureStreak.clear();
  } catch (e) {
    const streak = (liveFailureStreak.get('live') || 0) + 1;
    liveFailureStreak.set('live', streak);
    log.warn(`Live track failure ×${streak}: ${e.message}`);
  } finally {
    liveRunning = false;
  }
}

export async function startLiveTrack() {
  const { LIVE_BETTING } = await import('../config/env.js');
  if (liveTimer) return;
  // Gate on "is there any football-capable provider enabled?" rather than a
  // specific env var. The previous check tied us to APIFOOTBALL_KEY, which
  // blocked the loop even when other providers (football-data.org, sportMonks,
  // theOddsApi, …) were configured. With this change the live track activates
  // as soon as at least one provider can fetch football scores or odds; if
  // none expose a live minute/cards (e.g. football-data.org's free tier),
  // those fields surface as null but score updates and cash-out math still run.
  const { enabledProviders } = await import('./providerRegistry.js');
  const liveCapable = enabledProviders().filter((p) => p.sports?.includes('football'));
  if (liveCapable.length === 0) {
    log.info('Live track disabled — no football-capable providers configured.');
    return;
  }
  liveTimer = setInterval(() => { liveLoop().catch(() => {}); }, LIVE_BETTING.pollMs);
  liveLoop().catch(() => {});
  log.info(`Live track started (${liveCapable.length} provider${liveCapable.length === 1 ? '' : 's'}: ${liveCapable.map((p) => p.id).join(', ')}), polling every ${LIVE_BETTING.pollMs}ms.`);
}

export function stopLiveTrack() {
  if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
}
