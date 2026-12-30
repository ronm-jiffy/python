import { ALL_TRADEABLE_CARDS, COSTS, TRACK_COMMODITY, TRACKS } from '../engine/constants';
import {
  calculatePlayerVP,
  canAfford,
  getPlayer,
  getPlayerCardCount,
  getTotalHandCards,
} from '../engine/helpers';
import type { BotDifficulty, GameState, TradeableCard } from '../engine/types';

export interface TradeEvaluationResult {
  accept: boolean;
  counterOffer?: {
    give: Partial<Record<TradeableCard, number>>;
    want: Partial<Record<TradeableCard, number>>;
  };
}

function getNeededCardsForPlayer(state: GameState, playerId: string): Set<TradeableCard> {
  const player = getPlayer(state, playerId);
  const needed = new Set<TradeableCard>();

  // Check what's 1 card away from City, Settlement, Road, Knight, or City Upgrade
  const recipes: Array<Partial<Record<TradeableCard, number>>> = [
    COSTS.city,
    COSTS.settlement,
    COSTS.road,
  ];
  if (state.config.mode === 'CITIES_AND_KNIGHTS') {
    recipes.push(COSTS.knightBuild, COSTS.knightActivate);
    for (const tr of TRACKS) {
      const lvl = player.cityImprovements[tr];
      if (lvl < 5) {
        recipes.push({ [TRACK_COMMODITY[tr]]: lvl + 1 });
      }
    }
  }

  for (const recipe of recipes) {
    let missingCount = 0;
    const missingCards: TradeableCard[] = [];
    for (const [k, v] of Object.entries(recipe)) {
      if (!v) continue;
      const have = getPlayerCardCount(player, k as TradeableCard);
      if (have < v) {
        missingCount += v - have;
        missingCards.push(k as TradeableCard);
      }
    }
    if (missingCount >= 1 && missingCount <= 2) {
      for (const mc of missingCards) needed.add(mc);
    }
  }

  return needed;
}

/**
 * Evaluates a trade offer where `proposerId` gives `proposerGive` and wants `proposerWant` from `botId`.
 */
export function evaluateTradeOffer(
  state: GameState,
  botId: string,
  proposerId: string,
  proposerGive: Partial<Record<TradeableCard, number>>,
  proposerWant: Partial<Record<TradeableCard, number>>,
  difficulty: BotDifficulty
): TradeEvaluationResult {
  const bot = getPlayer(state, botId);
  if (!canAfford(bot, proposerWant)) {
    return { accept: false };
  }

  const receiveCount = Object.values(proposerGive).reduce((a, b) => a + (b ?? 0), 0);
  const giveCount = Object.values(proposerWant).reduce((a, b) => a + (b ?? 0), 0);
  if (receiveCount <= 0 || giveCount <= 0) return { accept: false };

  const proposerVp = calculatePlayerVP(state, proposerId, false);
  const targetVp = state.config.victoryPointsTarget;

  // Easy bot: generous on 1:1 or better
  if (difficulty === 'easy') {
    if (receiveCount >= giveCount) {
      return { accept: true };
    }
    return { accept: false };
  }

  const needed = getNeededCardsForPlayer(state, botId);
  let receivesNeeded = false;
  let givesNeeded = false;

  for (const c of ALL_TRADEABLE_CARDS) {
    if ((proposerGive[c] ?? 0) > 0 && needed.has(c)) receivesNeeded = true;
    if ((proposerWant[c] ?? 0) > 0 && needed.has(c) && getPlayerCardCount(bot, c) <= (proposerWant[c] ?? 0)) {
      givesNeeded = true;
    }
  }

  // Medium bot: fair-cautious, refuses leader within 2 VP of winning
  if (difficulty === 'medium') {
    if (proposerVp >= targetVp - 2) return { accept: false };
    if (receiveCount > giveCount) return { accept: true };
    if (receiveCount === giveCount && receivesNeeded && !givesNeeded) return { accept: true };
    return { accept: false };
  }

  // Hard bot: refuses leader near victory, demands profitable trades or sends 2:1 counter-offer!
  if (proposerVp >= targetVp - 3) {
    return { accept: false };
  }

  // Accept if getting strictly more cards, or getting a needed card without sacrificing a needed card
  if (receiveCount >= giveCount + 1 && !givesNeeded) {
    return { accept: true };
  }
  if (receiveCount === giveCount && receivesNeeded && !givesNeeded) {
    return { accept: true };
  }

  // Construct a sharp 2:1 counter-offer if proposer only offered 1:1 for something bot holds
  if (receiveCount === 1 && giveCount === 1) {
    const offeredCard = ALL_TRADEABLE_CARDS.find((c) => (proposerGive[c] ?? 0) > 0);
    const wantedCard = ALL_TRADEABLE_CARDS.find((c) => (proposerWant[c] ?? 0) > 0);
    if (offeredCard && wantedCard && !givesNeeded) {
      return {
        accept: false,
        counterOffer: {
          give: { [wantedCard]: 1 },
          want: { [offeredCard]: 2 },
        },
      };
    }
  }

  return { accept: false };
}

/**
 * Generates an optional player-to-player trade proposal from a bot (capped at 2 per turn
 * and skipping already rejected trade signatures to prevent infinite trade loops).
 */
export function maybeCreateBotTradeProposal(
  state: GameState,
  botId: string,
  difficulty: BotDifficulty,
  opponentHandCounts: Record<string, number>
): { toPlayerId: string; give: Partial<Record<TradeableCard, number>>; want: Partial<Record<TradeableCard, number>> } | null {
  const bot = getPlayer(state, botId);
  if (bot.tradesOfferedThisTurn >= 2) return null;
  if (getTotalHandCards(bot) < 2) return null;

  const needed = Array.from(getNeededCardsForPlayer(state, botId));
  if (needed.length === 0) return null;

  // Find a surplus card bot has >= 2 of and doesn't currently need
  const surplus = ALL_TRADEABLE_CARDS.find(
    (c) =>
      (state.config.mode === 'CITIES_AND_KNIGHTS' ||
        (c !== 'cloth' && c !== 'coin' && c !== 'paper')) &&
      getPlayerCardCount(bot, c) >= 2 &&
      !needed.includes(c)
  );
  if (!surplus) return null;

  const wantCard = needed.find((c) => c !== surplus);
  if (!wantCard) return null;

  // Target an opponent with cards who hasn't muted trades this turn
  const candidates = state.players.filter(
    (p) =>
      p.id !== botId &&
      !p.tradeMutedThisTurn &&
      (opponentHandCounts[p.id] ?? getTotalHandCards(p)) > 0 &&
      // Hard bot avoids trading with the leader
      (difficulty !== 'hard' || calculatePlayerVP(state, p.id, false) < state.config.victoryPointsTarget - 2)
  );

  for (const target of candidates) {
    const give = { [surplus]: 1 };
    const want = { [wantCard]: 1 };
    const sig = JSON.stringify({ to: target.id, g: give, w: want });
    if (bot.rejectedTradeSignatures.includes(sig)) continue;
    return { toPlayerId: target.id, give, want };
  }

  return null;
}
