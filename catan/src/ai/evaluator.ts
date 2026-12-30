import {
  ALL_TRADEABLE_CARDS,
  COMMODITIES,
  NUMBER_PIPS,
  RESOURCES,
  TERRAIN_TO_COMMODITY,
  TERRAIN_TO_RESOURCE,
  TRACK_COMMODITY,
  TRACKS,
} from '../engine/constants';
import {
  getActiveKnightStrengthByPlayer,
  getBarbarianStrength,
  getTotalActiveKnightStrength,
} from '../engine/barbarians';
import {
  calculatePlayerVP,
  getNonMetropolisCityVertices,
  getPlayer,
  getPlayerCardCount,
  getPlayerHandLimit,
  getTotalHandCards,
} from '../engine/helpers';
import { computePlayerLongestRoad } from '../engine/longestRoad';
import type { BotDifficulty, GameState, ResourceType, TradeableCard } from '../engine/types';

export function scoreVertexForSetup(
  state: GameState,
  vertexId: string,
  playerId: string,
  difficulty: BotDifficulty
): number {
  const v = state.board.vertices[vertexId];
  const isSecondRound = state.setupStep >= state.players.length;
  const isCK = state.config.mode === 'CITIES_AND_KNIGHTS';

  let pipsSum = 0;
  const resourcesSeen = new Set<ResourceType>();
  let commodityScore = 0;

  for (const hid of v.hexIds) {
    const hex = state.board.hexes[hid];
    if (!hex.numberToken) continue;
    const pips = NUMBER_PIPS[hex.numberToken] ?? 0;
    pipsSum += pips;
    const res = TERRAIN_TO_RESOURCE[hex.terrain];
    if (res) resourcesSeen.add(res);
    if (isCK && isSecondRound) {
      const com = TERRAIN_TO_COMMODITY[hex.terrain];
      if (com) commodityScore += pips * 0.7;
    }
  }

  // Easy bot looks mostly at raw pips
  if (difficulty === 'easy') {
    return pipsSum;
  }

  // Check existing resources from first placement for diversity
  const existingResources = new Set<ResourceType>();
  for (const [vid, b] of Object.entries(state.board.buildings)) {
    if (b.ownerId !== playerId) continue;
    for (const hid of state.board.vertices[vid].hexIds) {
      const r = TERRAIN_TO_RESOURCE[state.board.hexes[hid].terrain];
      if (r) existingResources.add(r);
    }
  }

  let newResBonus = 0;
  for (const r of resourcesSeen) {
    if (!existingResources.has(r)) newResBonus += 2.2;
    else newResBonus += 0.5;
  }

  // Wheat & Ore are critical in both modes (especially C&K!)
  let strategicRes = 0;
  if (resourcesSeen.has('wheat')) strategicRes += 1.6;
  if (resourcesSeen.has('ore')) strategicRes += 1.5;
  if (resourcesSeen.has('wood') && resourcesSeen.has('brick')) strategicRes += 1.2;

  const portBonus = v.portId ? (difficulty === 'hard' ? 1.8 : 1.0) : 0;

  // Hard bot also evaluates expansion potential (nearby open vertices with high pips)
  let expansionBonus = 0;
  if (difficulty === 'hard') {
    for (const adj1 of v.adjacentVertexIds) {
      for (const adj2 of state.board.vertices[adj1].adjacentVertexIds) {
        if (adj2 === vertexId || state.board.buildings[adj2]) continue;
        let adjPips = 0;
        for (const hid of state.board.vertices[adj2].hexIds) {
          const tok = state.board.hexes[hid].numberToken;
          if (tok) adjPips += NUMBER_PIPS[tok] ?? 0;
        }
        expansionBonus = Math.max(expansionBonus, adjPips * 0.15);
      }
    }
  }

  return pipsSum * 1.4 + newResBonus + strategicRes + commodityScore + portBonus + expansionBonus;
}

/**
 * Evaluates how desirable a GameState is for `playerId`.
 * Used by Medium heuristic scoring and Hard Beam Search!
 */
export function evaluateState(
  state: GameState,
  playerId: string,
  difficulty: BotDifficulty
): number {
  const player = getPlayer(state, playerId);
  const vp = calculatePlayerVP(state, playerId, true);
  if (vp >= state.config.victoryPointsTarget) {
    return 100000;
  }

  let score = vp * 100;

  // Production EV from all settlements & cities
  let productionEv = 0;
  let cityCount = 0;
  let wallCount = 0;
  const resourcePips: Record<ResourceType, number> = {
    wood: 0,
    brick: 0,
    sheep: 0,
    wheat: 0,
    ore: 0,
  };

  for (const [vid, b] of Object.entries(state.board.buildings)) {
    if (b.ownerId !== playerId) continue;
    const mult = b.type === 'city' ? 2 : 1;
    if (b.type === 'city') cityCount++;
    if (b.hasWall) wallCount++;

    for (const hid of state.board.vertices[vid].hexIds) {
      const hex = state.board.hexes[hid];
      if (!hex.numberToken || hid === state.robberHexId) continue;
      const pips = NUMBER_PIPS[hex.numberToken] ?? 0;
      const res = TERRAIN_TO_RESOURCE[hex.terrain];
      if (res) {
        resourcePips[res] += pips * mult;
        productionEv += pips * mult;
      }
      if (state.config.mode === 'CITIES_AND_KNIGHTS' && b.type === 'city') {
        if (TERRAIN_TO_COMMODITY[hex.terrain]) {
          productionEv += pips * 0.9;
        }
      }
    }
  }

  score += productionEv * 2.8;

  // Diversity bonus
  const distinctProduced = RESOURCES.filter((r) => resourcePips[r] > 0).length;
  score += distinctProduced * 6;

  // Road length progress toward Longest Road
  const roadLen = computePlayerLongestRoad(state.board, playerId);
  score += roadLen * 3.5;

  // C&K specific evaluation
  if (state.config.mode === 'CITIES_AND_KNIGHTS') {
    // Track improvements (Science L3 Aqueduct, Trade L3 Merchant Guild, Politics L3 Fortress, L4/L5 Metropolis!)
    for (const tr of TRACKS) {
      const lvl = player.cityImprovements[tr];
      score += lvl * 14;
      if (lvl >= 3) {
        score += tr === 'science' ? 26 : tr === 'trade' ? 18 : 14;
      }
      if (lvl >= 4) score += 20;
    }

    // Walls give modest hand-limit safety
    score += wallCount * 8;

    // Knights & Barbarian Defense Math
    const barbPos = state.barbarianPosition;
    const barbStr = getBarbarianStrength(state);
    const totalActive = getTotalActiveKnightStrength(state);
    const strengthMap = getActiveKnightStrengthByPlayer(state);
    const myActive = strengthMap[playerId] ?? 0;
    const myVulnerableCities = getNonMetropolisCityVertices(state.board, playerId).length;

    let myTotalKnightLevel = 0;
    for (const k of Object.values(state.board.knights)) {
      if (k.ownerId === playerId) myTotalKnightLevel += k.level;
    }
    score += myTotalKnightLevel * 10 + myActive * 8;

    // Barbarian threat urgency
    const urgencyThreshold = difficulty === 'easy' ? 6 : 4;
    if (barbPos >= urgencyThreshold && barbStr > 0) {
      const deficit = barbStr - totalActive;
      if (deficit > 0 && myVulnerableCities > 0) {
        // Are we at risk of being lowest?
        const vulnerableStrengths = state.players
          .filter((p) => getNonMetropolisCityVertices(state.board, p.id).length > 0)
          .map((p) => strengthMap[p.id] ?? 0);
        const minStr = Math.min(...vulnerableStrengths);
        if (myActive <= minStr) {
          // High penalty for risking losing a city!
          const urgencyMult = barbPos >= 6 ? 2.4 : barbPos === 5 ? 1.6 : 1.0;
          score -= 55 * urgencyMult;
        } else if (difficulty === 'hard') {
          // Hard bot realizes it's SAFE while leader might lose a city -> slight bonus!
          score += 12;
        }
      } else if (deficit <= 0 && myActive > 0) {
        // Check if we're leading for Defender of Catan (+1 VP!)
        const maxStr = Math.max(...Object.values(strengthMap));
        if (myActive === maxStr) {
          score += 22;
        }
      }
    }

    // Progress cards in hand
    score += Math.min(4, player.progressCards.length) * 9;
    if (player.progressCards.length > 4) score -= 20;
  } else {
    // Classic dev cards
    score += player.classicDevCards.length * 14;
    score += player.playedClassicKnights * 8;
  }

  // Hand value + 7-roll overflow risk penalty
  const handCount = getTotalHandCards(player);
  const handLimit = getPlayerHandLimit(state, playerId);
  score += Math.min(handCount, handLimit) * 2.5;
  if (handCount > handLimit) {
    score -= (handCount - handLimit) * (difficulty === 'hard' ? 11 : 6);
  }

  // Commodities are valuable for upgrades
  if (state.config.mode === 'CITIES_AND_KNIGHTS' && cityCount > 0) {
    for (const c of COMMODITIES) {
      score += player.commodities[c] * 3.5;
    }
  }

  return score;
}

/**
 * Picks which cards to discard (on 7, Saboteur, or Wedding) while keeping high-utility cards.
 */
export function chooseSmartDiscard(
  state: GameState,
  playerId: string,
  count: number,
  difficulty: BotDifficulty
): Partial<Record<TradeableCard, number>> {
  const player = getPlayer(state, playerId);
  const bag: Partial<Record<TradeableCard, number>> = {};

  // Priority of cards to DISCARD FIRST (lowest value first)
  const cardScores: Array<{ card: TradeableCard; keepValue: number }> = ALL_TRADEABLE_CARDS.map(
    (card) => {
      let keepValue = 5;
      if (difficulty !== 'easy') {
        if (card === 'wheat' || card === 'ore') keepValue = 8;
        if (card === 'wood' || card === 'brick') keepValue = 6;
        if (card === 'sheep') keepValue = 5.5;
        if (card === 'cloth' || card === 'coin' || card === 'paper') {
          const tr = TRACKS.find((t) => TRACK_COMMODITY[t] === card)!;
          const nextCost = player.cityImprovements[tr] + 1;
          keepValue = player.commodities[card] >= nextCost - 1 ? 10 : 7;
        }
        // Shed excess duplicates (>3 of same card)
        const owned = getPlayerCardCount(player, card);
        if (owned >= 4) keepValue -= 3;
      }
      return { card, keepValue };
    }
  );

  cardScores.sort((a, b) => a.keepValue - b.keepValue);

  let remaining = count;
  // Round-robin shed from lowest keepValue cards
  while (remaining > 0) {
    let progressed = false;
    for (const entry of cardScores) {
      if (remaining <= 0) break;
      const owned = getPlayerCardCount(player, entry.card) - (bag[entry.card] ?? 0);
      if (owned > 0) {
        bag[entry.card] = (bag[entry.card] ?? 0) + 1;
        remaining--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  return bag;
}

/**
 * Picks the best hex to place the Robber on.
 * - Easy: random opponent hex without self-harm.
 * - Medium: highest-pip hex harming the leading opponent.
 * - Hard: Opponent modeling + leader bottleneck targeting.
 */
export function chooseRobberHex(
  state: GameState,
  playerId: string,
  legalHexIds: string[],
  difficulty: BotDifficulty
): string {
  if (legalHexIds.length === 0) return state.robberHexId;

  const leaderVp = Math.max(
    ...state.players
      .filter((p) => p.id !== playerId)
      .map((p) => calculatePlayerVP(state, p.id, false))
  );

  if (difficulty === 'easy') {
    const oppHexes = legalHexIds.filter((hid) => {
      const hex = state.board.hexes[hid];
      let hasOpp = false;
      let hasSelf = false;
      for (const vid of hex.vertexIds) {
        const b = state.board.buildings[vid];
        if (!b) continue;
        if (b.ownerId === playerId) hasSelf = true;
        else hasOpp = true;
      }
      return hasOpp && !hasSelf;
    });
    if (oppHexes.length > 0) {
      return oppHexes[state.actionSeq % oppHexes.length];
    }
    return legalHexIds[0];
  }

  let bestHex = legalHexIds[0];
  let bestScore = -Infinity;

  for (const hid of legalHexIds) {
    const hex = state.board.hexes[hid];
    const pips = hex.numberToken ? NUMBER_PIPS[hex.numberToken] ?? 0 : 0;
    let score = 0;

    for (const vid of hex.vertexIds) {
      const b = state.board.buildings[vid];
      if (!b) continue;
      const mult = b.type === 'city' ? 2 : 1;
      if (b.ownerId === playerId) {
        score -= pips * mult * 3.5;
      } else {
        const oppVp = calculatePlayerVP(state, b.ownerId, false);
        const leaderWeight = oppVp >= leaderVp ? 1.8 : 1.0;
        // Hard bot weights wheat/ore/commodity hexes higher
        const bottleneckWeight =
          difficulty === 'hard' &&
          (hex.terrain === 'mountains' || hex.terrain === 'fields' || hex.terrain === 'forest')
            ? 1.25
            : 1.0;
        score += pips * mult * leaderWeight * bottleneckWeight;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestHex = hid;
    }
  }

  return bestHex;
}
