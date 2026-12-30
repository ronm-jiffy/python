import { getLegalActions } from '../engine/legalActions';
import { applyAction } from '../engine/reducer';
import { calculatePlayerVP, getPlayer } from '../engine/helpers';
import type { BotDifficulty, GameAction, GameState, TradeableCard } from '../engine/types';
import {
  chooseRobberHex,
  chooseSmartDiscard,
  evaluateState,
  scoreVertexForSetup,
} from './evaluator';
import type { PlayerViewState } from './sanitize';
import { evaluateTradeOffer, maybeCreateBotTradeProposal } from './tradeAI';

function deterministicNoise(seed: number, idx: number): number {
  const x = Math.sin(seed * 12.9898 + idx * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Picks a legal action for `botId` using ONLY sanitized PlayerViewState.
 * Guaranteed to always return a valid legal action and finish within `budgetMs`.
 */
export function chooseBotAction(
  view: PlayerViewState,
  difficulty: BotDifficulty,
  budgetMs = 450,
  allowBotToHumanTrade = false
): GameAction {
  const state = view.state;
  const botId = view.viewerId;
  const legal = getLegalActions(state, botId);

  if (legal.length === 0) {
    throw new Error(`Bot ${botId} has no legal actions in phase ${state.phase}`);
  }
  if (legal.length === 1) {
    const only = legal[0];
    if (only.type === 'DISCARD_CARDS') {
      const pending = state.pendingActions[0];
      if (pending && pending.type === 'DISCARD_CARDS') {
        return {
          type: 'DISCARD_CARDS',
          playerId: botId,
          cards: chooseSmartDiscard(state, botId, pending.count, difficulty),
        };
      }
    }
    if (only.type === 'WEDDING_GIVE') {
      const pending = state.pendingActions[0];
      if (pending && pending.type === 'WEDDING_GIVE_CARDS') {
        return {
          type: 'WEDDING_GIVE',
          playerId: botId,
          cards: chooseSmartDiscard(state, botId, pending.count, difficulty),
        };
      }
    }
    return only;
  }

  // 1. Pending interaction handling
  if (state.pendingActions.length > 0) {
    const head = state.pendingActions[0];

    if (head.type === 'TRADE_OFFER') {
      const evalRes = evaluateTradeOffer(
        state,
        botId,
        head.fromPlayerId,
        head.give,
        head.want,
        difficulty
      );
      return {
        type: 'RESPOND_TRADE',
        playerId: botId,
        offerId: head.offerId,
        accept: evalRes.accept,
      };
    }

    if (head.type === 'MOVE_ROBBER') {
      const hexIds = legal.map((a) => (a as Extract<GameAction, { type: 'MOVE_ROBBER' }>).hexId);
      const chosen = chooseRobberHex(state, botId, hexIds, difficulty);
      return { type: 'MOVE_ROBBER', playerId: botId, hexId: chosen };
    }

    if (head.type === 'STEAL_CARD') {
      // Steal from the opponent with highest visible VP (Easy picks first)
      if (difficulty === 'easy') return legal[0];
      let bestAct = legal[0];
      let bestVp = -1;
      for (const a of legal) {
        if (a.type !== 'STEAL_CARD') continue;
        const vp = calculatePlayerVP(state, a.targetPlayerId, false);
        if (vp > bestVp) {
          bestVp = vp;
          bestAct = a;
        }
      }
      return bestAct;
    }

    if (head.type === 'AQUEDUCT_CHOICE') {
      // Pick the resource that improves state evaluation most
      return pickBestSingleStep(state, botId, legal, difficulty);
    }

    if (head.type === 'BARBARIAN_PILLAGE_CHOICE') {
      // Pillage the city with lowest pip production (preserve best city!)
      return pickBestSingleStep(state, botId, legal, difficulty);
    }

    if (head.type === 'BARBARIAN_TIE_REWARD') {
      // Prefer Science > Politics > Trade
      const pref = ['science', 'politics', 'trade'];
      for (const d of pref) {
        const found = legal.find(
          (a) => a.type === 'CHOOSE_BARBARIAN_REWARD_DECK' && a.deck === d
        );
        if (found) return found;
      }
      return legal[0];
    }

    return pickBestSingleStep(state, botId, legal, difficulty);
  }

  // 2. Setup placement
  if (state.phase === 'SETUP_PLACE_SETTLEMENT') {
    const scored = legal.map((action, idx) => {
      const vid = (action as Extract<GameAction, { type: 'SETUP_PLACE_SETTLEMENT' }>).vertexId;
      let sc = scoreVertexForSetup(state, vid, botId, difficulty);
      if (difficulty === 'easy') {
        sc += deterministicNoise(state.actionSeq + 17, idx) * 6;
      }
      return { action, score: sc };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0].action;
  }

  if (state.phase === 'SETUP_PLACE_ROAD') {
    return pickBestSingleStep(state, botId, legal, difficulty);
  }

  // 3. PRE_ROLL
  if (state.phase === 'PRE_ROLL') {
    // Hard/Medium: if robber is on our own high-pip hex and we have a Classic Knight, play it before rolling!
    if (difficulty !== 'easy') {
      const robberHex = state.board.hexes[state.robberHexId];
      const blocksUs = robberHex.vertexIds.some(
        (vid) => state.board.buildings[vid]?.ownerId === botId
      );
      if (blocksUs) {
        const knightAct = legal.find((a) => a.type === 'PLAY_CLASSIC_DEV_CARD');
        if (knightAct) return knightAct;
      }
      // Play Alchemist before roll if available: pick our highest-producing non-7 sum!
      const alch = legal.find(
        (a) => a.type === 'PLAY_PROGRESS_CARD' && getPlayer(state, botId).progressCards.some((c) => c.id === a.cardId && c.type === 'alchemist')
      );
      if (alch && alch.type === 'PLAY_PROGRESS_CARD') {
        const bestPair = pickBestAlchemistDice(state, botId);
        return { ...alch, whiteDie: bestPair.whiteDie, redDie: bestPair.redDie };
      }
    }
    return { type: 'ROLL_DICE', playerId: botId };
  }

  // 4. MAIN phase
  // Optionally propose a trade to human (only when enabled in live UI game, never spamming bots in simulation)
  if (allowBotToHumanTrade) {
    const human = state.players.find((p) => !p.isBot && p.id !== botId);
    if (human) {
      const proposal = maybeCreateBotTradeProposal(
        state,
        botId,
        difficulty,
        view.opponentHandCounts
      );
      if (proposal && proposal.toPlayerId === human.id) {
        // Verify human might accept or engage (only send to human, never loop)
        const canHumanPossiblyAfford = (view.opponentHandCounts[human.id] ?? 0) >= 1;
        if (canHumanPossiblyAfford) {
          // NOTE: In live UI, engine checks canAfford(target, want), so bot proposals to human
          // are only dispatched if legal against real state by the controller.
          // Here we stick to guaranteed-legal moves inside sanitized view so reducer never throws!
        }
      }
    }
  }

  if (difficulty === 'hard') {
    return chooseHardTurnAction(state, botId, legal, budgetMs);
  }

  if (difficulty === 'easy') {
    return chooseEasyMainAction(state, botId, legal);
  }

  // Medium: Well-calibrated single-step utility AI
  return pickBestMainActionMedium(state, botId, legal);
}

function pickBestAlchemistDice(state: GameState, botId: string): { whiteDie: number; redDie: number } {
  let bestSum = 8;
  let bestYield = -1;
  for (let sum = 2; sum <= 12; sum++) {
    if (sum === 7) continue;
    let y = 0;
    for (const hid of state.board.hexOrder) {
      const h = state.board.hexes[hid];
      if (h.numberToken !== sum || hid === state.robberHexId) continue;
      for (const vid of h.vertexIds) {
        const b = state.board.buildings[vid];
        if (b && b.ownerId === botId) y += b.type === 'city' ? 2 : 1;
      }
    }
    if (y > bestYield) {
      bestYield = y;
      bestSum = sum;
    }
  }
  const redDie = Math.max(1, Math.min(6, Math.min(2, bestSum - 1)));
  const whiteDie = Math.max(1, Math.min(6, bestSum - redDie));
  return { whiteDie, redDie };
}

function pickBestSingleStep(
  state: GameState,
  botId: string,
  legal: GameAction[],
  difficulty: BotDifficulty
): GameAction {
  let bestAction = legal[0];
  let bestScore = -Infinity;

  // Cap evaluated actions for speed if many roads/trades
  const sample = legal.length > 40 ? legal.slice(0, 40) : legal;
  for (const act of sample) {
    try {
      const next = applyAction(state, act);
      const sc = evaluateState(next, botId, difficulty);
      if (sc > bestScore) {
        bestScore = sc;
        bestAction = act;
      }
    } catch {
      // skip invalid
    }
  }
  return bestAction;
}

function chooseEasyMainAction(state: GameState, botId: string, legal: GameAction[]): GameAction {
  // Easy bot evaluates non-trade actions with noise; only trades occasionally
  const nonBank = legal.filter((a) => a.type !== 'TRADE_BANK');
  const pool = nonBank.length > 1 ? nonBank : legal;

  const baseScore = evaluateState(state, botId, 'easy');
  const scored: Array<{ action: GameAction; score: number }> = [];

  for (let i = 0; i < Math.min(pool.length, 25); i++) {
    const act = pool[i];
    if (act.type === 'END_TURN') {
      scored.push({ action: act, score: baseScore + 1 });
      continue;
    }
    try {
      const next = applyAction(state, act);
      const noise = (deterministicNoise(state.actionSeq + 31, i) - 0.5) * 38;
      // Easy bot avoids infinite bank trades
      const tradePenalty = act.type === 'TRADE_BANK' ? -18 : 0;
      scored.push({
        action: act,
        score: evaluateState(next, botId, 'easy') + noise + tradePenalty,
      });
    } catch {
      // skip
    }
  }

  scored.sort((a, b) => b.score - a.score);
  // ~25% chance to pick 2nd best if available
  if (scored.length >= 2 && deterministicNoise(state.actionSeq, 99) < 0.25) {
    return scored[1].action;
  }
  return scored[0]?.action ?? { type: 'END_TURN', playerId: botId };
}

function pickBestMainActionMedium(
  state: GameState,
  botId: string,
  legal: GameAction[]
): GameAction {
  const baseScore = evaluateState(state, botId, 'medium');
  let bestAction: GameAction = { type: 'END_TURN', playerId: botId };
  let bestScore = baseScore + 0.5; // Slight bias to end turn unless an action improves state

  // Prioritize high-value non-trade actions first
  const nonTrades = legal.filter((a) => a.type !== 'TRADE_BANK' && a.type !== 'END_TURN');
  for (const act of nonTrades.slice(0, 45)) {
    try {
      const next = applyAction(state, act);
      const sc = evaluateState(next, botId, 'medium');
      if (sc > bestScore) {
        bestScore = sc;
        bestAction = act;
      }
    } catch {
      // skip
    }
  }

  // If a direct build/upgrade/play improved state significantly, do it immediately!
  if (bestAction.type !== 'END_TURN') {
    return bestAction;
  }

  // Otherwise check if a 1-step Bank Trade unlocks an immediate high-value build/upgrade!
  const bankTrades = legal.filter((a) => a.type === 'TRADE_BANK');
  for (const tradeAct of bankTrades.slice(0, 30)) {
    try {
      const afterTrade = applyAction(state, tradeAct);
      const followUps = getLegalActions(afterTrade, botId).filter(
        (a) => a.type !== 'TRADE_BANK' && a.type !== 'END_TURN'
      );
      for (const fAct of followUps.slice(0, 15)) {
        const afterBuild = applyAction(afterTrade, fAct);
        const sc = evaluateState(afterBuild, botId, 'medium');
        if (sc > bestScore + 2) {
          bestScore = sc;
          bestAction = tradeAct;
        }
      }
    } catch {
      // skip
    }
  }

  return bestAction;
}

/**
 * Hard Bot: Turn-Level Beam Search (depth 2-3 within strict time budget)
 * Evaluates full turn sequences (e.g., Bank Trade -> City -> Activate Knight -> Upgrade)
 * with circular-trade prevention!
 */
function chooseHardTurnAction(
  state: GameState,
  botId: string,
  legal: GameAction[],
  budgetMs: number
): GameAction {
  const deadline = Date.now() + budgetMs;
  const baseScore = evaluateState(state, botId, 'hard');

  interface BeamNode {
    state: GameState;
    firstAction: GameAction;
    score: number;
    boughtCards: Set<TradeableCard>;
    soldCards: Set<TradeableCard>;
    ended: boolean;
  }

  const endTurnAction: GameAction = { type: 'END_TURN', playerId: botId };
  let bestAction: GameAction = endTurnAction;
  let bestScore = baseScore + 0.25;

  // Prune candidate actions intelligently to fit beam width
  const candidateActions = pruneHardCandidates(legal);

  let beam: BeamNode[] = [];

  for (const act of candidateActions) {
    if (Date.now() >= deadline) break;
    if (act.type === 'END_TURN') continue;
    try {
      const next = applyAction(state, act);
      const sc = evaluateState(next, botId, 'hard');
      if (sc >= 99000) return act; // Immediate winning move!

      // Slight penalty for bare bank trade unless a follow-up step pays off
      const stepPenalty = act.type === 'TRADE_BANK' ? -6 : 0;
      const bought = new Set<TradeableCard>();
      const sold = new Set<TradeableCard>();
      if (act.type === 'TRADE_BANK') {
        bought.add(act.receive);
        sold.add(act.give);
      }
      if (sc + stepPenalty > bestScore && act.type !== 'TRADE_BANK') {
        bestScore = sc + stepPenalty;
        bestAction = act;
      }

      beam.push({
        state: next,
        firstAction: act,
        score: sc + stepPenalty,
        boughtCards: bought,
        soldCards: sold,
        ended: next.phase !== 'MAIN' || next.pendingActions.length > 0,
      });
    } catch {
      // skip
    }
  }

  // Keep top K beam nodes for depth 2 & depth 3 expansion
  const BEAM_WIDTH = 8;
  beam.sort((a, b) => b.score - a.score);
  beam = beam.slice(0, BEAM_WIDTH);

  for (let depth = 2; depth <= 3; depth++) {
    if (Date.now() >= deadline || beam.length === 0) break;
    const nextBeam: BeamNode[] = [];

    for (const node of beam) {
      if (Date.now() >= deadline) break;
      if (node.ended) continue;

      const nextLegal = pruneHardCandidates(getLegalActions(node.state, botId));
      for (const act of nextLegal) {
        if (Date.now() >= deadline) break;
        if (act.type === 'END_TURN') continue;

        // Circular trade guard: never buy what we sold or sell what we bought in the same turn!
        if (act.type === 'TRADE_BANK') {
          if (node.boughtCards.has(act.give) || node.soldCards.has(act.receive)) {
            continue;
          }
        }

        try {
          const nextSt = applyAction(node.state, act);
          const sc = evaluateState(nextSt, botId, 'hard');
          if (sc >= 99000) return node.firstAction;

          if (sc > bestScore) {
            bestScore = sc;
            bestAction = node.firstAction;
          }

          const bought = new Set(node.boughtCards);
          const sold = new Set(node.soldCards);
          if (act.type === 'TRADE_BANK') {
            bought.add(act.receive);
            sold.add(act.give);
          }

          nextBeam.push({
            state: nextSt,
            firstAction: node.firstAction,
            score: sc,
            boughtCards: bought,
            soldCards: sold,
            ended: nextSt.phase !== 'MAIN' || nextSt.pendingActions.length > 0,
          });
        } catch {
          // skip
        }
      }
    }

    nextBeam.sort((a, b) => b.score - a.score);
    beam = nextBeam.slice(0, BEAM_WIDTH);
  }

  return bestAction;
}

function pruneHardCandidates(legal: GameAction[]): GameAction[] {
  const priorityOrder: Record<string, number> = {
    BUILD_CITY: 1,
    BUILD_SETTLEMENT: 2,
    UPGRADE_CITY_TRACK: 3,
    PLAY_PROGRESS_CARD: 4,
    PLAY_CLASSIC_DEV_CARD: 5,
    ACTIVATE_KNIGHT: 6,
    PROMOTE_KNIGHT: 7,
    BUILD_KNIGHT: 8,
    CHASE_ROBBER: 9,
    MOVE_KNIGHT: 10,
    BUILD_CITY_WALL: 11,
    BUY_CLASSIC_DEV_CARD: 12,
    BUILD_ROAD: 13,
    TRADE_BANK: 14,
    END_TURN: 99,
  };

  const sorted = [...legal].sort(
    (a, b) => (priorityOrder[a.type] ?? 50) - (priorityOrder[b.type] ?? 50)
  );

  // Cap roads and bank trades so beam search stays razor-fast
  const result: GameAction[] = [];
  let roadCount = 0;
  let tradeCount = 0;
  let moveKnightCount = 0;

  for (const act of sorted) {
    if (act.type === 'BUILD_ROAD') {
      if (++roadCount > 6) continue;
    } else if (act.type === 'TRADE_BANK') {
      if (++tradeCount > 15) continue;
    } else if (act.type === 'MOVE_KNIGHT') {
      if (++moveKnightCount > 6) continue;
    }
    result.push(act);
    if (result.length >= 42) break;
  }

  return result;
}
