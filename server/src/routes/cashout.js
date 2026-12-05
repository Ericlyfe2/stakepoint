import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { conflict, notFound } from '../utils/httpError.js';
import { createStore } from '../db/store.js';
import { adjustBalance, logActivity } from '../db/users.js';
import { pushTx } from './wallet.js';
import { emitToUser, emitAdmin } from '../services/realtime.js';
import * as cashOutEngine from '../services/cashOutEngine.js';
import { LIVE_BETTING, CASHOUT } from '../config/env.js';
import { uniqueBookingCode, pushBet } from './bet.js';
import { BONUS_RATE, getMatchById, isKickoffPassed } from '../matchesData.js';
import { adminLookupFixture, getResult } from '../db/sportsAdmin.js';
import { legKickoffMs } from '../services/feedMatching.js';
import { gradeBet, legWon } from '../services/settlement.js';
import { log } from '../utils/logger.js';

const router = Router();
const betsStore = createStore('bets', {});

const OFFER_REVALIDATION_DELAY_MS = 2000;
const MIN_PARTIAL_STAKE = 1;

const executeSchema = z.object({
  acceptedAmount: z.union([z.number(), z.string()])
    .transform((v) => Number(v))
    .refine((v) => Number.isFinite(v) && v >= 0, 'invalid acceptedAmount'),
  fraction: z.union([z.number(), z.string()])
    .optional()
    .transform((v) => v === undefined ? 1 : Number(v))
    .refine((v) => Number.isFinite(v) && v > 0 && v <= 1, 'fraction must be in (0, 1]'),
});

const autoSchema = z.object({
  target: z.union([z.number(), z.string()])
    .transform((v) => Number(v))
    .refine((v) => v === 0 || (Number.isFinite(v) && v > 0), 'target must be 0 or a positive number'),
});

function getOddsLookup() {
  return (matchId, market, outcome) => {
    try {
      const match = getMatchById(matchId);
      if (!match) return null;
      if (match.suspended) return 0;
      const mkt = match.markets?.[market];
      if (!mkt) return null;
      if (mkt.suspended) return 0;
      const sel = mkt.selections?.[outcome];
      if (!sel) return null;
      if (sel.suspended) return 0;
      return Number(sel.odds) || null;
    } catch {
      return null;
    }
  };
}

function hasLegStarted(leg, placedAt) {
  if (getResult(leg.matchId)) return true;
  const kickoff = legKickoffMs(leg, placedAt);
  if (kickoff > 0 && kickoff <= Date.now()) return true;
  const match = adminLookupFixture(leg.matchId)?.match;
  return !!match && isKickoffPassed(match);
}

function hasLostLeg(bet) {
  return (bet.legs || []).some((leg) => {
    const r = getResult(leg.matchId);
    return !!r && legWon(leg, r.scoreHome, r.scoreAway) === false;
  });
}

/** The amount a bet can be cashed out for now: 0 or null means not at all. */
function getCurrentOfferForBet(bet) {
  // No fair price is calculated for system bets, so they can't be cashed out.
  if (bet.mode === 'system') return null;
  if (hasLostLeg(bet)) return 0;

  const last = cashOutEngine.getLastOffer(bet.id);
  if (last) return last.cashOut > 0 ? last.cashOut : 0;

  if (bet.lastCashOutOffer?.amount != null && bet.lastCashOutOffer.amount > 0) {
    return bet.lastCashOutOffer.amount;
  }

  // The opening offer returns most of the stake, so it's only valid while
  // nothing has happened yet. After kickoff a live price is required.
  if ((bet.legs || []).some((leg) => hasLegStarted(leg, bet.placedAt))) return 0;

  return cashOutEngine.computeInitialOffer(bet);
}

// Checked directly against the admin-compiled fixture (not the cached offer),
// since a match can lock after an offer was already computed and cached —
// trusting the cache alone would let a stale offer slip through as executable.
function isCashoutLockedForBet(bet) {
  return (bet.legs || []).some((leg) => adminLookupFixture(leg.matchId)?.match?.cashoutLocked === true);
}

async function validateAndComputeCashout(betId, userId, acceptedAmount, fraction) {
  const bet = betsStore.get(betId);
  if (!bet || bet.userId !== userId) throw notFound('Bet not found');
  if (bet.status !== 'open') throw conflict('Bet is already settled.', { code: 'ALREADY_SETTLED' });
  if (isCashoutLockedForBet(bet)) {
    throw conflict('Cash-out is locked for this match. Please wait for an admin to re-enable it.', { code: 'CASHOUT_LOCKED' });
  }

  const currentOffer = getCurrentOfferForBet(bet);
  if (currentOffer === null || currentOffer === 0) {
    throw conflict('Cash-out is not available for this bet right now.', { code: 'OFFER_UNAVAILABLE' });
  }

  const drift = Math.abs(acceptedAmount - currentOffer) / Math.max(currentOffer, 1);
  if (drift > LIVE_BETTING.driftTolerance) {
    throw conflict('Cash-out amount changed. Please review the new offer.', {
      code: 'OFFER_STALE',
      currentOffer,
    });
  }

  const fractionVal = Math.min(1, Math.max(0.01, fraction));
  const cashOutAmount = Number((currentOffer * fractionVal).toFixed(2));
  const residualStake = Number((bet.stake * (1 - fractionVal)).toFixed(2));

  if (fractionVal < 1 && residualStake < MIN_PARTIAL_STAKE) {
    throw conflict('Remaining stake too small. Cash out fully or choose a smaller fraction.', {
      code: 'RESIDUAL_TOO_SMALL',
    });
  }

  return { bet, currentOffer, cashOutAmount, fractionVal, residualStake };
}

/**
 * The single place a cash-out moves money, shared by the player's request and
 * auto cash-out. The bet is claimed before the first await, so two callers can
 * never both pay it.
 */
async function finalizeCashout({ betId, userId, cashOutAmount, fractionVal, residualStake, delayMs = 0, auto = false }) {
  const open = betsStore.get(betId);
  if (!open || open.status !== 'open') throw conflict('Bet is already settled.', { code: 'ALREADY_SETTLED' });

  const bet = {
    ...open,
    status: 'cashed_out',
    cashOut: cashOutAmount,
    cashOutFraction: fractionVal,
    cashOutAt: new Date().toISOString(),
    cashOutDelayMs: delayMs,
    ...(auto ? { cashOutAuto: true } : {}),
  };
  const claimed = betsStore.setCritical(bet.id, bet);
  cashOutEngine.unregisterBet(bet.id);

  let updated;
  try {
    await claimed;
    updated = await adjustBalance(userId, cashOutAmount, { allowNegative: true, idempotencyKey: `cashout:${bet.id}` });
  } catch (e) {
    // Nothing was paid, so the bet goes back into play.
    betsStore.set(open.id, open);
    cashOutEngine.registerBet(open);
    throw e;
  }

  let residual = null;
  if (fractionVal < 1) {
    cashOutEngine.incrementPartialCashoutCount(bet.id);

    const newId = `bv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    residual = {
      ...bet,
      id: newId,
      bookingCode: await uniqueBookingCode(),
      placedAt: new Date().toISOString(),
      parentBetId: bet.id,
      stake: residualStake,
      potentialWin: Number((residualStake * bet.totalOdds * (1 + BONUS_RATE)).toFixed(2)),
      status: 'open',
      cashOut: undefined,
      cashOutFraction: undefined,
      cashOutAt: undefined,
      autoCashoutTarget: undefined,
      lastCashOutOffer: null,
      cashOutHistory: [],
    };
    bet.residualBetId = newId;
    betsStore.set(bet.id, bet);
    await pushBet(residual);
    cashOutEngine.registerBet(residual);
  }

  pushTx(userId, {
    kind: fractionVal < 1 ? 'cash_out_partial' : 'cash_out',
    amount: cashOutAmount,
    status: 'completed',
    balanceAfter: updated.balance,
    ref: bet.id,
  });
  logActivity(userId, {
    kind: 'cash_out',
    betId: bet.id,
    cashOut: cashOutAmount,
    fraction: fractionVal,
    delayMs,
    auto,
  });

  emitToUser(userId, 'wallet:update', {
    balance: updated.balance,
    delta: cashOutAmount,
    reason: 'cash_out',
    ref: bet.id,
  });
  emitAdmin('cashout:executed', {
    betId: bet.id,
    userId,
    cashOut: cashOutAmount,
    fraction: fractionVal,
    auto,
    ts: Date.now(),
  });

  return { bet, residual, account: updated };
}

/** Pays a bet whose auto cash-out target the live offer has reached. */
export async function executeAutoCashout({ betId, amount, target }) {
  try {
    const open = betsStore.get(betId);
    if (!open || open.status !== 'open' || open.mode === 'system') return false;
    // Locked matches and bets already waiting on settlement are left alone.
    if (isCashoutLockedForBet(open) || gradeBet(open)) return false;

    const cashOutAmount = Number(amount.toFixed(2));
    const { bet } = await finalizeCashout({
      betId, userId: open.userId, cashOutAmount, fractionVal: 1, residualStake: 0, auto: true,
    });
    emitToUser(open.userId, 'cashout:auto-triggered', { betId, amount: cashOutAmount, target, bet, ts: Date.now() });
    return true;
  } catch (e) {
    log.error(`auto cash-out failed for bet ${betId}:`, e?.message || e);
    return false;
  }
}

cashOutEngine.onAutoCashout(executeAutoCashout);

router.post('/offer/:betId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const bet = betsStore.get(req.params.betId);
    if (!bet || bet.userId !== req.user.id) throw notFound('Bet not found');
    if (bet.status !== 'open') throw conflict('Bet is already settled.', { code: 'ALREADY_SETTLED' });

    const locked = isCashoutLockedForBet(bet);

    const offer = locked ? 0 : getCurrentOfferForBet(bet);

    const partialCount = cashOutEngine.getPartialCashoutCount(bet.id);
    const autoTarget = cashOutEngine.getAutoCashoutTarget(bet.id);

    res.json({
      ok: true,
      offer: offer !== null ? Number(offer.toFixed(2)) : null,
      locked,
      potentialWin: bet.potentialWin,
      stake: bet.stake,
      totalOdds: bet.totalOdds,
      mode: bet.mode,
      partialCashoutCount: partialCount,
      maxPartialCashouts: bet.mode === 'multiple' ? CASHOUT.maxPartialMultiple : CASHOUT.maxPartialSingle,
      autoCashoutTarget: autoTarget,
    });
  })
);

router.post('/execute/:betId',
  requireAuth,
  validate(executeSchema),
  asyncHandler(async (req, res) => {
    const { acceptedAmount, fraction } = req.body;
    const { bet, currentOffer, cashOutAmount, fractionVal, residualStake } =
      await validateAndComputeCashout(req.params.betId, req.user.id, acceptedAmount, fraction);

    const delayMs = CASHOUT.minDelayMs + Math.floor(Math.random() * (CASHOUT.maxDelayMs - CASHOUT.minDelayMs));

    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    if (isCashoutLockedForBet(bet)) {
      throw conflict('Cash-out is locked for this match. Please wait for an admin to re-enable it.', { code: 'CASHOUT_LOCKED' });
    }

    const revalidated = getCurrentOfferForBet(bet);
    if (revalidated === null || revalidated === 0) {
      throw conflict('Cash-out is no longer available. Market may be suspended.', { code: 'OFFER_UNAVAILABLE' });
    }

    const postDrift = Math.abs(acceptedAmount - revalidated) / Math.max(revalidated, 1);
    if (postDrift > LIVE_BETTING.driftTolerance) {
      throw conflict('Cash-out amount changed during processing.', {
        code: 'OFFER_CHANGED',
        currentOffer: revalidated,
      });
    }

    const { bet: cashed, residual, account: updated } = await finalizeCashout({
      betId: bet.id, userId: req.user.id, cashOutAmount, fractionVal, residualStake, delayMs,
    });

    res.json({
      ok: true,
      bet: cashed,
      residual,
      account: { ...updated, passwordHash: undefined, googleId: undefined, activity: undefined },
      processingTimeMs: delayMs,
    });
  })
);

router.post('/auto/:betId',
  requireAuth,
  validate(autoSchema),
  asyncHandler(async (req, res) => {
    const bet = betsStore.get(req.params.betId);
    if (!bet || bet.userId !== req.user.id) throw notFound('Bet not found');
    if (bet.status !== 'open') throw conflict('Bet is already settled.', { code: 'ALREADY_SETTLED' });

    const target = Number(req.body.target);

    if (target > 0) {
      const currentOffer = getCurrentOfferForBet(bet);
      if (currentOffer !== null && target <= currentOffer) {
        throw conflict('Auto cash-out target must be higher than the current offer.', {
          code: 'TARGET_TOO_LOW',
          currentOffer,
        });
      }
    }

    // Saved on the bet so the rule survives a restart.
    betsStore.set(bet.id, { ...bet, autoCashoutTarget: target || undefined });
    cashOutEngine.setAutoCashoutTarget(bet.id, target);

    res.json({
      ok: true,
      betId: bet.id,
      autoCashoutTarget: target || null,
    });
  })
);

router.get('/auto/:betId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const bet = betsStore.get(req.params.betId);
    if (!bet || bet.userId !== req.user.id) throw notFound('Bet not found');

    const target = cashOutEngine.getAutoCashoutTarget(bet.id);
    res.json({ ok: true, betId: bet.id, autoCashoutTarget: target || 0 });
  })
);

export default router;
