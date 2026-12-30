import {
  ALL_TRADEABLE_CARDS,
  COMMODITIES,
  isCommodity,
  isResource,
  PROGRESS_CARD_SPECS,
  RESOURCES,
} from './constants';
import {
  addLog,
  calculatePlayerVP,
  canBuildMorePiece,
  getActivePlayer,
  getPlayer,
  getPlayerCardCount,
  getPlayerHandCardsList,
  getTotalCommodities,
  getTotalHandCards,
  getTotalResources,
  isOpenRoad,
  nextEntityId,
  transferBankToPlayer,
  transferPlayerToPlayer,
} from './helpers';
import {
  getDisplacedKnightEscapeVertices,
  getIntrigueTargetKnights,
  hasKnightSupply,
} from './knights';
import { recomputeLongestRoad } from './longestRoad';
import { randomInt } from './rng';
import type {
  GameAction,
  GameState,
  ImprovementTrack,
  ProgressCardInstance,
  ProgressCardType,
  TradeableCard,
} from './types';

export function buildProgressDecks(): Record<ImprovementTrack, ProgressCardType[]> {
  const decks: Record<ImprovementTrack, ProgressCardType[]> = {
    trade: [],
    politics: [],
    science: [],
  };
  for (const spec of Object.values(PROGRESS_CARD_SPECS)) {
    for (let i = 0; i < spec.copies; i++) {
      decks[spec.deck].push(spec.type);
    }
  }
  return decks;
}

/**
 * Draw 1 progress card from the given track deck for playerId.
 * - Handles empty deck safely (No-Op).
 * - Immediately plays Constitution / Printer (+1 revealed VP, never counts toward 4-card limit).
 * - If non-active player reaches > 4 cards, enqueues DISCARD_PROGRESS_CARD.
 */
export function drawProgressCard(
  state: GameState,
  playerId: string,
  deck: ImprovementTrack
): ProgressCardType | null {
  const pile = state.progressDecks[deck];
  if (pile.length === 0) return null;

  const cardType = pile.shift()!;
  const player = getPlayer(state, playerId);
  const spec = PROGRESS_CARD_SPECS[cardType];

  if (spec.immediateVp) {
    player.revealedProgressVp += 1;
    addLog(state, 'log.progressImmediateVp', playerId, { card: cardType });
    return cardType;
  }

  const inst: ProgressCardInstance = {
    id: nextEntityId(state, 'pc'),
    type: cardType,
    deck,
  };
  player.progressCards.push(inst);
  addLog(state, 'log.progressDraw', playerId, { deck });

  const active = getActivePlayer(state);
  if (active.id !== playerId && player.progressCards.length > 4) {
    state.pendingActions.push({
      type: 'DISCARD_PROGRESS_CARD',
      playerId,
    });
  }

  return cardType;
}

export function returnProgressCardToDeck(
  state: GameState,
  card: ProgressCardInstance
): void {
  state.progressDecks[card.deck].push(card.type);
}

export function getLegalMerchantHexes(state: GameState, playerId: string): string[] {
  const result = new Set<string>();
  for (const [vid, b] of Object.entries(state.board.buildings)) {
    if (b.ownerId !== playerId) continue;
    for (const hid of state.board.vertices[vid].hexIds) {
      const hex = state.board.hexes[hid];
      if (hex.terrain !== 'desert') {
        result.add(hid);
      }
    }
  }
  return Array.from(result).sort();
}

export function getLegalInventorHexes(state: GameState): string[] {
  return state.board.hexOrder.filter((hid) => {
    const n = state.board.hexes[hid].numberToken;
    return n !== null && n !== 2 && n !== 12 && n !== 6 && n !== 8;
  });
}

export function getLegalOpenRoadsForDiplomat(state: GameState): string[] {
  return Object.keys(state.board.roads).filter((eid) => isOpenRoad(state.board, eid));
}

export function getLegalEngineerCities(state: GameState, playerId: string): string[] {
  if (!canBuildMorePiece(state.board, playerId, 'cityWall')) return [];
  return Object.entries(state.board.buildings)
    .filter(([, b]) => b.ownerId === playerId && b.type === 'city' && !b.hasWall)
    .map(([vid]) => vid);
}

export function getPromotableKnightsForSmith(state: GameState, playerId: string): string[] {
  const player = getPlayer(state, playerId);
  return Object.values(state.board.knights)
    .filter((k) => {
      if (k.ownerId !== playerId) return false;
      if (k.promotedThisTurn) return false;
      if (k.level === 1) return hasKnightSupply(state.board, playerId, 2);
      if (k.level === 2) {
        return player.cityImprovements.politics >= 3 && hasKnightSupply(state.board, playerId, 3);
      }
      return false;
    })
    .map((k) => k.id);
}

/**
 * Checks whether a given progress card in the player's hand is currently playable.
 */
export function canPlayProgressCard(
  state: GameState,
  playerId: string,
  card: ProgressCardInstance
): boolean {
  if (state.pendingActions.length > 0) return false;
  const active = getActivePlayer(state);
  if (active.id !== playerId) return false;

  if (card.type === 'alchemist') {
    return state.phase === 'PRE_ROLL' && state.alchemistChoice === null;
  }
  if (state.phase !== 'MAIN') return false;

  const player = getPlayer(state, playerId);
  const myVp = calculatePlayerVP(state, playerId, false);

  switch (card.type) {
    case 'merchant':
      return getLegalMerchantHexes(state, playerId).length > 0;
    case 'resource_monopoly':
    case 'trade_monopoly':
    case 'merchant_fleet':
    case 'bishop':
    case 'crane':
    case 'medicine':
      return true;
    case 'commercial_harbor': {
      if (getTotalResources(player) === 0) return false;
      return state.players.some((p) => p.id !== playerId && getTotalCommodities(p) > 0);
    }
    case 'master_merchant': {
      return state.players.some(
        (p) => p.id !== playerId && calculatePlayerVP(state, p.id, false) > myVp && getTotalHandCards(p) > 0
      );
    }
    case 'spy': {
      return state.players.some((p) => p.id !== playerId && p.progressCards.length > 0);
    }
    case 'deserter': {
      return Object.values(state.board.knights).some((k) => k.ownerId !== playerId);
    }
    case 'diplomat': {
      return getLegalOpenRoadsForDiplomat(state).length > 0;
    }
    case 'intrigue': {
      return getIntrigueTargetKnights(state.board, playerId).length > 0;
    }
    case 'saboteur': {
      return state.players.some(
        (p) => p.id !== playerId && calculatePlayerVP(state, p.id, false) >= myVp && getTotalHandCards(p) >= 2
      );
    }
    case 'warlord': {
      return Object.values(state.board.knights).some((k) => k.ownerId === playerId && !k.active);
    }
    case 'wedding': {
      return state.players.some(
        (p) => p.id !== playerId && calculatePlayerVP(state, p.id, false) > myVp && getTotalHandCards(p) > 0
      );
    }
    case 'inventor': {
      return getLegalInventorHexes(state).length >= 2;
    }
    case 'irrigation': {
      return state.board.hexOrder.some((hid) => {
        const h = state.board.hexes[hid];
        return (
          h.terrain === 'fields' &&
          h.vertexIds.some((vid) => state.board.buildings[vid]?.ownerId === playerId)
        );
      });
    }
    case 'mining': {
      return state.board.hexOrder.some((hid) => {
        const h = state.board.hexes[hid];
        return (
          h.terrain === 'mountains' &&
          h.vertexIds.some((vid) => state.board.buildings[vid]?.ownerId === playerId)
        );
      });
    }
    case 'road_building_ck': {
      return canBuildMorePiece(state.board, playerId, 'road');
    }
    case 'smith': {
      return getPromotableKnightsForSmith(state, playerId).length > 0;
    }
    case 'engineer': {
      return getLegalEngineerCities(state, playerId).length > 0;
    }
    default:
      return false;
  }
}

/**
 * Executes a PLAY_PROGRESS_CARD action on cloned draft state.
 */
export function executePlayProgressCard(
  state: GameState,
  action: Extract<GameAction, { type: 'PLAY_PROGRESS_CARD' }>
): void {
  const player = getPlayer(state, action.playerId);
  const idx = player.progressCards.findIndex((c) => c.id === action.cardId);
  if (idx === -1) throw new Error(`Progress card ${action.cardId} not in hand`);
  const card = player.progressCards[idx];

  if (!canPlayProgressCard(state, action.playerId, card)) {
    throw new Error(`Progress card ${card.type} cannot be played right now`);
  }

  // Remove from hand and return to bottom of its deck
  player.progressCards.splice(idx, 1);
  returnProgressCardToDeck(state, card);
  addLog(state, 'log.progressPlay', action.playerId, { card: card.type });

  const myVp = calculatePlayerVP(state, action.playerId, false);

  switch (card.type) {
    case 'merchant': {
      const legal = getLegalMerchantHexes(state, action.playerId);
      const hexId = action.hexId && legal.includes(action.hexId) ? action.hexId : legal[0];
      if (!hexId) throw new Error('No legal hex for Merchant');
      state.merchant = { hexId, ownerId: action.playerId };
      break;
    }

    case 'resource_monopoly': {
      const res = action.resource ?? 'wheat';
      if (!isResource(res)) throw new Error('Resource Monopoly requires a resource');
      for (const opp of state.players) {
        if (opp.id === action.playerId) continue;
        const take = Math.min(2, opp.resources[res]);
        if (take > 0) {
          transferPlayerToPlayer(state, opp.id, action.playerId, res, take);
        }
      }
      break;
    }

    case 'trade_monopoly': {
      const com = action.commodity ?? 'cloth';
      if (!isCommodity(com)) throw new Error('Trade Monopoly requires a commodity');
      for (const opp of state.players) {
        if (opp.id === action.playerId) continue;
        const take = Math.min(1, opp.commodities[com]);
        if (take > 0) {
          transferPlayerToPlayer(state, opp.id, action.playerId, com, take);
        }
      }
      break;
    }

    case 'merchant_fleet': {
      const c: TradeableCard = action.tradeableCard ?? 'wheat';
      state.merchantFleetCard = c;
      break;
    }

    case 'master_merchant': {
      const validTargets = state.players.filter(
        (p) => p.id !== action.playerId && calculatePlayerVP(state, p.id, false) > myVp && getTotalHandCards(p) > 0
      );
      const target =
        validTargets.find((p) => p.id === action.targetPlayerId) ?? validTargets[0];
      if (!target) throw new Error('No valid target for Master Merchant');

      let taken = 0;
      if (action.stolenCards) {
        for (const [k, v] of Object.entries(action.stolenCards)) {
          if (!v || v <= 0) continue;
          const cardKey = k as TradeableCard;
          const amt = Math.min(v, getPlayerCardCount(target, cardKey), 2 - taken);
          if (amt > 0) {
            transferPlayerToPlayer(state, target.id, action.playerId, cardKey, amt);
            taken += amt;
          }
        }
      }
      // If fewer than min(2, targetCards) were specified, pick deterministically from remaining cards
      while (taken < 2 && getTotalHandCards(target) > 0) {
        const hand = getPlayerHandCardsList(target);
        const r = randomInt(state.rngState, 0, hand.length - 1);
        state.rngState = r.nextState;
        transferPlayerToPlayer(state, target.id, action.playerId, hand[r.value], 1);
        taken++;
      }
      break;
    }

    case 'commercial_harbor': {
      const targetIds = state.players
        .filter((p) => p.id !== action.playerId && getTotalCommodities(p) > 0)
        .map((p) => p.id);
      if (targetIds.length > 0 && getTotalResources(player) > 0) {
        state.pendingActions.push({
          type: 'COMMERCIAL_HARBOR_OFFER',
          playerId: action.playerId,
          targetIds,
          currentIndex: 0,
        });
      }
      break;
    }

    case 'spy': {
      const validTargets = state.players.filter(
        (p) => p.id !== action.playerId && p.progressCards.length > 0
      );
      const target =
        validTargets.find((p) => p.id === action.targetPlayerId) ?? validTargets[0];
      if (!target) throw new Error('No valid target for Spy');
      const cardIdx = action.targetCardId
        ? target.progressCards.findIndex((c) => c.id === action.targetCardId)
        : 0;
      const stolen = target.progressCards.splice(cardIdx >= 0 ? cardIdx : 0, 1)[0];
      if (stolen) {
        player.progressCards.push(stolen);
      }
      break;
    }

    case 'bishop': {
      state.pendingActions.push({
        type: 'MOVE_ROBBER',
        playerId: action.playerId,
        source: 'BISHOP',
      });
      break;
    }

    case 'deserter': {
      const validTargets = state.players.filter(
        (p) =>
          p.id !== action.playerId &&
          Object.values(state.board.knights).some((k) => k.ownerId === p.id)
      );
      const target =
        validTargets.find((p) => p.id === action.targetPlayerId) ?? validTargets[0];
      if (!target) throw new Error('No valid target for Deserter');
      const oppKnights = Object.values(state.board.knights).filter((k) => k.ownerId === target.id);
      if (oppKnights.length === 1) {
        // Automatically remove the single knight and let caster place theirs
        const k = oppKnights[0];
        delete state.board.knightByVertex[k.vertexId];
        delete state.board.knights[k.id];
        recomputeLongestRoad(state);
        state.pendingActions.push({
          type: 'DESERTER_PLACE_KNIGHT',
          playerId: action.playerId,
          level: k.level,
          active: k.active,
        });
      } else {
        state.pendingActions.push({
          type: 'DESERTER_REMOVE_KNIGHT',
          playerId: target.id,
          casterId: action.playerId,
        });
      }
      break;
    }

    case 'diplomat': {
      const openRoads = getLegalOpenRoadsForDiplomat(state);
      const edgeId =
        action.edgeId && openRoads.includes(action.edgeId) ? action.edgeId : openRoads[0];
      if (!edgeId) throw new Error('No open road for Diplomat');
      const ownerId = state.board.roads[edgeId];
      delete state.board.roads[edgeId];
      recomputeLongestRoad(state);
      if (ownerId === action.playerId) {
        state.pendingActions.push({
          type: 'DIPLOMAT_RELOCATE_ROAD',
          playerId: action.playerId,
        });
      }
      break;
    }

    case 'intrigue': {
      const targets = getIntrigueTargetKnights(state.board, action.playerId);
      const targetKnight =
        targets.find((k) => k.id === action.knightId) ?? targets[0];
      if (!targetKnight) throw new Error('No valid knight for Intrigue');
      const fromVertexId = targetKnight.vertexId;
      delete state.board.knightByVertex[fromVertexId];
      const escapeVertices = getDisplacedKnightEscapeVertices(
        state.board,
        targetKnight.ownerId,
        fromVertexId
      );
      if (escapeVertices.length === 0) {
        // No valid escape -> removed permanently from board
        delete state.board.knights[targetKnight.id];
        recomputeLongestRoad(state);
      } else if (escapeVertices.length === 1) {
        targetKnight.vertexId = escapeVertices[0];
        state.board.knightByVertex[escapeVertices[0]] = targetKnight.id;
        recomputeLongestRoad(state);
      } else {
        state.pendingActions.push({
          type: 'DISPLACE_KNIGHT',
          playerId: targetKnight.ownerId,
          knightId: targetKnight.id,
          displacedFromVertexId: fromVertexId,
          legalVertexIds: escapeVertices,
        });
      }
      break;
    }

    case 'saboteur': {
      const num = state.players.length;
      for (let offset = 1; offset < num; offset++) {
        const opp = state.players[(state.activePlayerIndex + offset) % num];
        const oppVp = calculatePlayerVP(state, opp.id, false);
        const total = getTotalHandCards(opp);
        const discardCount = Math.floor(total / 2);
        if (oppVp >= myVp && discardCount > 0) {
          state.pendingActions.push({
            type: 'DISCARD_CARDS',
            playerId: opp.id,
            count: discardCount,
            reason: 'SABOTEUR',
          });
        }
      }
      break;
    }

    case 'warlord': {
      for (const k of Object.values(state.board.knights)) {
        if (k.ownerId === action.playerId && !k.active) {
          k.active = true;
          k.activatedThisTurn = true;
        }
      }
      break;
    }

    case 'wedding': {
      const num = state.players.length;
      for (let offset = 1; offset < num; offset++) {
        const opp = state.players[(state.activePlayerIndex + offset) % num];
        const oppVp = calculatePlayerVP(state, opp.id, false);
        const total = getTotalHandCards(opp);
        if (oppVp > myVp && total > 0) {
          const giveCount = Math.min(2, total);
          if (total <= giveCount) {
            // Must give all cards automatically
            for (const c of ALL_TRADEABLE_CARDS) {
              const amt = getPlayerCardCount(opp, c);
              if (amt > 0) {
                transferPlayerToPlayer(state, opp.id, action.playerId, c, amt);
              }
            }
          } else {
            state.pendingActions.push({
              type: 'WEDDING_GIVE_CARDS',
              playerId: opp.id,
              toPlayerId: action.playerId,
              count: giveCount,
            });
          }
        }
      }
      break;
    }

    case 'alchemist': {
      const w = action.whiteDie ?? 4;
      const r = action.redDie ?? 4;
      if (w < 1 || w > 6 || r < 1 || r > 6) {
        throw new Error('Alchemist dice values must be 1..6');
      }
      state.alchemistChoice = { whiteDie: w, redDie: r };
      break;
    }

    case 'crane': {
      state.craneDiscountActive = true;
      break;
    }

    case 'inventor': {
      const legal = getLegalInventorHexes(state);
      const h1 = action.hexId && legal.includes(action.hexId) ? action.hexId : legal[0];
      const h2 =
        action.hexId2 && legal.includes(action.hexId2) && action.hexId2 !== h1
          ? action.hexId2
          : legal.find((h) => h !== h1);
      if (!h1 || !h2) throw new Error('Inventor requires 2 legal hexes');
      // Clone hexes shallowly so previous state remains immutable
      state.board.hexes = {
        ...state.board.hexes,
        [h1]: { ...state.board.hexes[h1], numberToken: state.board.hexes[h2].numberToken },
        [h2]: { ...state.board.hexes[h2], numberToken: state.board.hexes[h1].numberToken },
      };
      break;
    }

    case 'irrigation': {
      let fieldHexCount = 0;
      for (const hid of state.board.hexOrder) {
        const h = state.board.hexes[hid];
        if (
          h.terrain === 'fields' &&
          h.vertexIds.some((vid) => state.board.buildings[vid]?.ownerId === action.playerId)
        ) {
          fieldHexCount++;
        }
      }
      transferBankToPlayer(state, action.playerId, 'wheat', fieldHexCount * 2);
      break;
    }

    case 'medicine': {
      state.medicineDiscountActive = true;
      break;
    }

    case 'mining': {
      let mountainHexCount = 0;
      for (const hid of state.board.hexOrder) {
        const h = state.board.hexes[hid];
        if (
          h.terrain === 'mountains' &&
          h.vertexIds.some((vid) => state.board.buildings[vid]?.ownerId === action.playerId)
        ) {
          mountainHexCount++;
        }
      }
      transferBankToPlayer(state, action.playerId, 'ore', mountainHexCount * 2);
      break;
    }

    case 'road_building_ck': {
      state.pendingActions.push({
        type: 'PLACE_ROAD_FREE',
        playerId: action.playerId,
        remaining: 2,
      });
      break;
    }

    case 'smith': {
      const candidates = getPromotableKnightsForSmith(state, action.playerId);
      const chosenIds =
        action.knightIds && action.knightIds.length > 0
          ? action.knightIds.filter((id, i, arr) => arr.indexOf(id) === i).slice(0, 2)
          : candidates.slice(0, 2);
      for (const kid of chosenIds) {
        const k = state.board.knights[kid];
        if (!k || k.ownerId !== action.playerId || k.promotedThisTurn) continue;
        if (k.level === 1 && hasKnightSupply(state.board, action.playerId, 2)) {
          k.level = 2;
          k.promotedThisTurn = true;
        } else if (
          k.level === 2 &&
          player.cityImprovements.politics >= 3 &&
          hasKnightSupply(state.board, action.playerId, 3)
        ) {
          k.level = 3;
          k.promotedThisTurn = true;
        }
      }
      break;
    }

    case 'engineer': {
      const cities = getLegalEngineerCities(state, action.playerId);
      const targetVid =
        action.hexId && cities.includes(action.hexId)
          ? action.hexId
          : cities[0];
      if (!targetVid) throw new Error('No eligible city for Engineer');
      state.board.buildings[targetVid].hasWall = true;
      break;
    }

    default:
      throw new Error(`Unhandled progress card: ${card.type}`);
  }
}

export { RESOURCES, COMMODITIES };
