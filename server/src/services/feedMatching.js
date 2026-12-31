/**
 * Maps a live-feed fixture onto the match IDs that bets actually use.
 *
 * Providers identify a fixture by a canonical "sport|home|vs|away|date" key,
 * while bet legs carry storefront IDs (od-..., adm-..., static ids). Without
 * this mapping, feed results, kickoff locks and live prices never reach a bet.
 *
 * Matching decides who gets paid, so it is deliberately strict: both team
 * names must match and the kickoffs must be close. Anything uncertain is left
 * unmatched, for an admin to settle by hand.
 */
import { norm } from '../providers/base.js';
import { parseKickoffTime } from '../matchesData.js';
import { adminListFixtures } from '../db/sportsAdmin.js';
import { createStore } from '../db/store.js';

const betsStore = createStore('bets', {});

export const KICKOFF_TOLERANCE_MS = 3 * 60 * 60 * 1000;

/** ISO kickoff for a fixture, or undefined when it can't be determined. */
export function absoluteKickoff(match) {
  if (match.kickoffAt) return match.kickoffAt;
  const ms = parseKickoffTime(match);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

// Legs placed before kickoffAt was recorded only have "Today" / "Sat 22 Aug"
// style labels, which are relative to the day the bet was placed.
export function legKickoffMs(leg, placedAt) {
  if (leg.kickoffAt) return Date.parse(leg.kickoffAt);
  return parseKickoffTime(leg, new Date(placedAt || Date.now()));
}

/** True while an open bet has a match that should be in play by the clock. */
export function openBetInPlay(now = Date.now()) {
  return Object.values(betsStore.all() || {}).some((b) => b.status === 'open'
    && (b.legs || []).some((leg) => {
      const ms = legKickoffMs(leg, b.placedAt);
      return ms > 0 && now >= ms - 2 * 60_000 && now <= ms + KICKOFF_TOLERANCE_MS;
    }));
}

function fixtureKickoffMs(match) {
  return match.kickoffAt ? Date.parse(match.kickoffAt) : parseKickoffTime(match);
}

/** Returns the storefront match IDs that refer to the same game as `feed`. */
export function localMatchIds(feed) {
  const feedMs = Date.parse(feed?.kickoff || '');
  const home = norm(feed?.home);
  const away = norm(feed?.away);
  if (!Number.isFinite(feedMs) || !home || !away) return [];

  const sameTeams = (x) => norm(x.home) === home && norm(x.away) === away;
  const sameTime = (ms) => ms > 0 && Math.abs(ms - feedMs) <= KICKOFF_TOLERANCE_MS;

  const openLegs = Object.values(betsStore.all() || {})
    .filter((b) => b.status === 'open')
    .flatMap((b) => (b.legs || []).map((leg) => ({ leg, ms: legKickoffMs(leg, b.placedAt) })));

  const ids = new Set();
  for (const { leg, ms } of openLegs) {
    if (sameTeams(leg) && sameTime(ms)) ids.add(leg.matchId);
  }
  for (const m of adminListFixtures(true)) {
    if (m.sport === (feed.sport || 'football') && sameTeams(m) && sameTime(fixtureKickoffMs(m))) ids.add(m.id);
  }

  // A result is stored per match ID and settles every open bet on that ID. If
  // the same ID is also carrying a bet on a different date, don't touch it.
  for (const { leg, ms } of openLegs) {
    if (ids.has(leg.matchId) && !sameTime(ms)) ids.delete(leg.matchId);
  }
  return [...ids];
}
