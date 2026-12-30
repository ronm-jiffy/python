import {
  ALL_TRADEABLE_CARDS,
  COMMODITIES,
  COSTS,
  isCommodity,
  RESOURCES,
  TRACK_COMMODITY,
  TRACKS,
} from './constants';
import {
  canAfford,
  canBuildMorePiece,
  getActivePlayer,
  getBankCardCount,
  getFreeCityVerticesForMetropolis,
  getLegalRobberHexes,
  getNonMetropolisCityVertices,
  getPlayer,
  getPlayerCardCount,
  getPlayerHandCardsList,
  getPlayerTradeRatio,
  isEdgeAvailableForRoad,
  isVertexAvailableForSettlement,
} from './helpers';
import {
  canKnightChaseRobber,
  canKnightPerformAction,
  getLegalKnightBuildVertices,
  getReachableKnightVertices,
  hasKnightSupply,
} from './knights';
import {
  canPlayProgressCard,
  getLegalEngineerCities,
  getLegalInventorHexes,
  getLegalMerchantHexes,
  getLegalOpenRoadsForDiplomat,
  getPromotableKnightsForSmith,
} from './progressCards';
import type { GameAction, GameState, TradeableCard } from './types';

export function getLegalBuildRoadEdges(state: GameState, playerId: string): string[] {
  if (!canBuildMorePiece(state.board, playerId, 'road')) return [];
  return state.board.edgeOrder.filter((eid) =>
    isEdgeAvailableForRoad(state.board, eid, playerId)
  );
}

export function getLegalSetupSettlementVertices(state: GameState, playerId: string): string[] {
  return state.board.vertexOrder.filter((vid) =>
    isVertexAvailableForSettlement(state.board, vid, playerId, false)
  );
}

export function getLegalSetupRoadEdges(state: GameState, playerId: string): string[] {
  if (!state.setupLastVertexId) return [];
  return state.board.edgeOrder.filter((eid) =>
    isEdgeAvailableForRoad(state.board, eid, playerId, state.setupLastVertexId!)
  );
}

export function getLegalBuildSettlementVertices(state: GameState, playerId: string): string[] {
  if (!canBuildMorePiece(state.board, playerId, 'settlement')) return [];
  return state.board.vertexOrder.filter((vid) =>
    isVertexAvailableForSettlement(state.board, vid, playerId, true)
  );
}

export function getLegalBuildCityVertices(state: GameState, playerId: string): string[] {
  if (!canBuildMorePiece(state.board, playerId, 'city')) return [];
  return Object.entries(state.board.buildings)
    .filter(([, b]) => b.ownerId === playerId && b.type === 'settlement')
    .map(([vid]) => vid);
}

export function getLegalBuildCityWallVertices(state: GameState, playerId: string): string[] {
  if (state.config.mode !== 'CITIES_AND_KNIGHTS') return [];
  if (!canBuildMorePiece(state.board, playerId, 'cityWall')) return [];
  return Object.entries(state.board.buildings)
    .filter(([, b]) => b.ownerId === playerId && b.type === 'city' && !b.hasWall)
    .map(([vid]) => vid);
}

/**
 * Helper to pick a deterministic valid discard bag of size `count` for bots/legal action enumeration.
 */
export function buildDefaultDiscardBag(
  state: GameState,
  playerId: string,
  count: number
): Partial<Record<TradeableCard, number>> {
  const player = getPlayer(state, playerId);
  const bag: Partial<Record<TradeableCard, number>> = {};
  const hand = getPlayerHandCardsList(player);
  // Prefer discarding resources over commodities when choosing default
  for (let i = 0; i < count && i < hand.length; i++) {
    const c = hand[i];
    bag[c] = (bag[c] ?? 0) + 1;
  }
  return bag;
}

/**
 * Returns all legal actions for `playerId` in the current state.
 * Used both by the UI and by all 3 Bot AI tiers.
 */
export function getLegalActions(state: GameState, playerId: string): GameAction[] {
  if (state.phase === 'GAME_OVER') return [];

  // 1. Pending interaction queue takes absolute precedence
  if (state.pendingActions.length > 0) {
    const head = state.pendingActions[0];
    if (head.playerId !== playerId) return [];

    switch (head.type) {
      case 'DISCARD_CARDS':
        return [
          {
            type: 'DISCARD_CARDS',
            playerId,
            cards: buildDefaultDiscardBag(state, playerId, head.count),
          },
        ];

      case 'MOVE_ROBBER':
        return getLegalRobberHexes(state, playerId).map((hexId) => ({
          type: 'MOVE_ROBBER',
          playerId,
          hexId,
        }));

      case 'STEAL_CARD':
        return head.candidateIds.map((targetPlayerId) => ({
          type: 'STEAL_CARD',
          playerId,
          targetPlayerId,
        }));

      case 'AQUEDUCT_CHOICE':
        return RESOURCES.filter((r) => state.bank.resources[r] > 0).map((resource) => ({
          type: 'AQUEDUCT_TAKE',
          playerId,
          resource,
        }));

      case 'BARBARIAN_PILLAGE_CHOICE':
        return getNonMetropolisCityVertices(state.board, playerId).map((vertexId) => ({
          type: 'PILLAGE_CITY',
          playerId,
          vertexId,
        }));

      case 'BARBARIAN_TIE_REWARD':
        return TRACKS.filter((d) => state.progressDecks[d].length > 0).map((deck) => ({
          type: 'CHOOSE_BARBARIAN_REWARD_DECK',
          playerId,
          deck,
        }));

      case 'DISCARD_PROGRESS_CARD':
        return getPlayer(state, playerId).progressCards.map((c) => ({
          type: 'DISCARD_PROGRESS_CARD',
          playerId,
          cardId: c.id,
        }));

      case 'DISPLACE_KNIGHT':
        if (head.legalVertexIds.length === 0) {
          return [{ type: 'RESOLVE_DISPLACE_KNIGHT', playerId, targetVertexId: null }];
        }
        return head.legalVertexIds.map((targetVertexId) => ({
          type: 'RESOLVE_DISPLACE_KNIGHT',
          playerId,
          targetVertexId,
        }));

      case 'PLACE_ROAD_FREE': {
        const edges = getLegalBuildRoadEdges(state, playerId);
        if (edges.length === 0) return [{ type: 'SKIP_FREE_ROAD', playerId }];
        return edges.map((edgeId) => ({ type: 'PLACE_FREE_ROAD', playerId, edgeId }));
      }

      case 'DIPLOMAT_RELOCATE_ROAD': {
        const edges = state.board.edgeOrder.filter((eid) =>
          isEdgeAvailableForRoad(state.board, eid, playerId)
        );
        if (edges.length === 0) {
          return [{ type: 'DIPLOMAT_PLACE_ROAD', playerId, edgeId: null }];
        }
        return edges.map((edgeId) => ({ type: 'DIPLOMAT_PLACE_ROAD', playerId, edgeId }));
      }

      case 'WEDDING_GIVE_CARDS':
        return [
          {
            type: 'WEDDING_GIVE',
            playerId,
            cards: buildDefaultDiscardBag(state, playerId, head.count),
          },
        ];

      case 'DESERTER_REMOVE_KNIGHT':
        return Object.values(state.board.knights)
          .filter((k) => k.ownerId === playerId)
          .map((k) => ({ type: 'DESERTER_CHOOSE_KNIGHT', playerId, knightId: k.id }));

      case 'DESERTER_PLACE_KNIGHT': {
        const verts = getLegalKnightBuildVertices(state.board, playerId);
        const anySupply =
          hasKnightSupply(state.board, playerId, 1) ||
          (head.level >= 2 && hasKnightSupply(state.board, playerId, 2)) ||
          (head.level >= 3 && hasKnightSupply(state.board, playerId, 3));
        if (verts.length === 0 || !anySupply) {
          return [{ type: 'DESERTER_PLACE_KNIGHT', playerId, vertexId: null }];
        }
        return verts.map((vertexId) => ({ type: 'DESERTER_PLACE_KNIGHT', playerId, vertexId }));
      }

      case 'COMMERCIAL_HARBOR_OFFER': {
        const p = getPlayer(state, playerId);
        const actions: GameAction[] = RESOURCES.filter((r) => p.resources[r] > 0).map(
          (resource) => ({
            type: 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE',
            playerId,
            resource,
          })
        );
        actions.push({ type: 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE', playerId, resource: null });
        return actions;
      }

      case 'COMMERCIAL_HARBOR_RESPONSE': {
        const p = getPlayer(state, playerId);
        return COMMODITIES.filter((c) => p.commodities[c] > 0).map((commodity) => ({
          type: 'COMMERCIAL_HARBOR_GIVE_COMMODITY',
          playerId,
          commodity,
        }));
      }

      case 'TRADE_OFFER':
        return [
          { type: 'RESPOND_TRADE', playerId, offerId: head.offerId, accept: true },
          { type: 'RESPOND_TRADE', playerId, offerId: head.offerId, accept: false },
        ];
    }
  }

  // 2. Active player's turn
  const active = getActivePlayer(state);
  if (active.id !== playerId) return [];

  const actions: GameAction[] = [];

  if (state.phase === 'SETUP_PLACE_SETTLEMENT') {
    for (const vertexId of getLegalSetupSettlementVertices(state, playerId)) {
      actions.push({ type: 'SETUP_PLACE_SETTLEMENT', playerId, vertexId });
    }
    return actions;
  }

  if (state.phase === 'SETUP_PLACE_ROAD') {
    for (const edgeId of getLegalSetupRoadEdges(state, playerId)) {
      actions.push({ type: 'SETUP_PLACE_ROAD', playerId, edgeId });
    }
    return actions;
  }

  if (state.phase === 'PRE_ROLL') {
    actions.push({ type: 'ROLL_DICE', playerId });

    // Classic: can play Knight (or other classic dev card bought earlier) before rolling
    if (state.config.mode === 'CLASSIC' && !active.playedClassicDevThisTurn) {
      for (const c of active.classicDevCards) {
        if (c.type === 'knight' && c.boughtTurn < state.turnNumber) {
          actions.push({ type: 'PLAY_CLASSIC_DEV_CARD', playerId, cardId: c.id });
        }
      }
    }

    // C&K: can play Alchemist before rolling
    if (state.config.mode === 'CITIES_AND_KNIGHTS' && state.alchemistChoice === null) {
      const alch = active.progressCards.find((c) => c.type === 'alchemist');
      if (alch) {
        actions.push({
          type: 'PLAY_PROGRESS_CARD',
          playerId,
          cardId: alch.id,
          whiteDie: 4,
          redDie: 4,
        });
      }
    }
    return actions;
  }

  // MAIN phase
  // 1. Buildings
  if (canAfford(active, COSTS.road)) {
    for (const edgeId of getLegalBuildRoadEdges(state, playerId)) {
      actions.push({ type: 'BUILD_ROAD', playerId, edgeId });
    }
  }
  if (canAfford(active, COSTS.settlement)) {
    for (const vertexId of getLegalBuildSettlementVertices(state, playerId)) {
      actions.push({ type: 'BUILD_SETTLEMENT', playerId, vertexId });
    }
  }
  const cityCost = state.medicineDiscountActive ? COSTS.cityMedicine : COSTS.city;
  if (canAfford(active, cityCost)) {
    for (const vertexId of getLegalBuildCityVertices(state, playerId)) {
      actions.push({ type: 'BUILD_CITY', playerId, vertexId });
    }
  }

  // 2. Classic dev cards
  if (state.config.mode === 'CLASSIC') {
    if (state.classicDevDeck.length > 0 && canAfford(active, COSTS.classicDevCard)) {
      actions.push({ type: 'BUY_CLASSIC_DEV_CARD', playerId });
    }
    if (!active.playedClassicDevThisTurn) {
      for (const c of active.classicDevCards) {
        if (c.type === 'victory_point' || c.boughtTurn === state.turnNumber) continue;
        if (c.type === 'knight' || c.type === 'road_building') {
          actions.push({ type: 'PLAY_CLASSIC_DEV_CARD', playerId, cardId: c.id });
        } else if (c.type === 'monopoly') {
          for (const res of RESOURCES) {
            actions.push({ type: 'PLAY_CLASSIC_DEV_CARD', playerId, cardId: c.id, resource1: res });
          }
        } else if (c.type === 'year_of_plenty') {
          for (const r1 of RESOURCES) {
            if (state.bank.resources[r1] <= 0) continue;
            actions.push({
              type: 'PLAY_CLASSIC_DEV_CARD',
              playerId,
              cardId: c.id,
              resource1: r1,
              resource2: state.bank.resources[r1] >= 2 ? r1 : RESOURCES.find((x) => state.bank.resources[x] > 0) ?? r1,
            });
          }
        }
      }
    }
  }

  // 3. Cities & Knights actions
  if (state.config.mode === 'CITIES_AND_KNIGHTS') {
    // City Wall
    if (canAfford(active, COSTS.cityWall)) {
      for (const vertexId of getLegalBuildCityWallVertices(state, playerId)) {
        actions.push({ type: 'BUILD_CITY_WALL', playerId, vertexId });
      }
    }

    // City Track Upgrades
    const hasCity = Object.values(state.board.buildings).some(
      (b) => b.ownerId === playerId && b.type === 'city'
    );
    if (hasCity) {
      const freeMetroVerts = getFreeCityVerticesForMetropolis(state.board, playerId);
      for (const track of TRACKS) {
        const cur = active.cityImprovements[track];
        if (cur >= 5) continue;
        const needed = state.craneDiscountActive ? Math.max(0, cur) : cur + 1;
        const com = TRACK_COMMODITY[track];
        if (active.commodities[com] >= needed) {
          actions.push({
            type: 'UPGRADE_CITY_TRACK',
            playerId,
            track,
            metropolisVertexId: freeMetroVerts[0],
          });
        }
      }
    }

    // Build Knight
    if (hasKnightSupply(state.board, playerId, 1) && canAfford(active, COSTS.knightBuild)) {
      for (const vertexId of getLegalKnightBuildVertices(state.board, playerId)) {
        actions.push({ type: 'BUILD_KNIGHT', playerId, vertexId });
      }
    }

    // Existing Knight actions
    for (const k of Object.values(state.board.knights)) {
      if (k.ownerId !== playerId) continue;
      if (!k.active && canAfford(active, COSTS.knightActivate)) {
        actions.push({ type: 'ACTIVATE_KNIGHT', playerId, knightId: k.id });
      }
      if (!k.promotedThisTurn && k.level < 3 && canAfford(active, COSTS.knightPromote)) {
        const nextLvl = (k.level + 1) as 2 | 3;
        if (
          (nextLvl === 2 || active.cityImprovements.politics >= 3) &&
          hasKnightSupply(state.board, playerId, nextLvl)
        ) {
          actions.push({ type: 'PROMOTE_KNIGHT', playerId, knightId: k.id });
        }
      }
      if (canKnightPerformAction(k)) {
        for (const targetVertexId of getReachableKnightVertices(
          state.board,
          playerId,
          k.vertexId,
          k.level
        )) {
          actions.push({ type: 'MOVE_KNIGHT', playerId, knightId: k.id, targetVertexId });
        }
      }
      if (canKnightChaseRobber(state, k)) {
        actions.push({ type: 'CHASE_ROBBER', playerId, knightId: k.id });
      }
    }

    // Playable Progress Cards
    for (const c of active.progressCards) {
      if (!canPlayProgressCard(state, playerId, c)) continue;
      if (c.type === 'merchant') {
        const hexes = getLegalMerchantHexes(state, playerId);
        if (hexes.length > 0) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, hexId: hexes[0] });
        }
      } else if (c.type === 'resource_monopoly') {
        for (const res of RESOURCES) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, resource: res });
        }
      } else if (c.type === 'trade_monopoly') {
        for (const com of COMMODITIES) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, commodity: com });
        }
      } else if (c.type === 'merchant_fleet') {
        for (const tc of ALL_TRADEABLE_CARDS) {
          if (getPlayerCardCount(active, tc) >= 2) {
            actions.push({
              type: 'PLAY_PROGRESS_CARD',
              playerId,
              cardId: c.id,
              tradeableCard: tc,
            });
          }
        }
      } else if (c.type === 'diplomat') {
        const open = getLegalOpenRoadsForDiplomat(state);
        if (open.length > 0) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, edgeId: open[0] });
        }
      } else if (c.type === 'inventor') {
        const hexes = getLegalInventorHexes(state);
        if (hexes.length >= 2) {
          actions.push({
            type: 'PLAY_PROGRESS_CARD',
            playerId,
            cardId: c.id,
            hexId: hexes[0],
            hexId2: hexes[1],
          });
        }
      } else if (c.type === 'smith') {
        const ks = getPromotableKnightsForSmith(state, playerId).slice(0, 2);
        if (ks.length > 0) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, knightIds: ks });
        }
      } else if (c.type === 'engineer') {
        const cs = getLegalEngineerCities(state, playerId);
        if (cs.length > 0) {
          actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id, hexId: cs[0] });
        }
      } else {
        actions.push({ type: 'PLAY_PROGRESS_CARD', playerId, cardId: c.id });
      }
    }
  }

  // 4. Bank trades
  const cardsList: TradeableCard[] =
    state.config.mode === 'CLASSIC' ? RESOURCES : ALL_TRADEABLE_CARDS;
  for (const give of cardsList) {
    const ratio = getPlayerTradeRatio(state, playerId, give);
    if (getPlayerCardCount(active, give) >= ratio) {
      for (const receive of cardsList) {
        if (give === receive) continue;
        if (state.config.mode === 'CLASSIC' && isCommodity(receive)) continue;
        if (getBankCardCount(state, receive) > 0) {
          actions.push({
            type: 'TRADE_BANK',
            playerId,
            give,
            giveAmount: ratio,
            receive,
          });
        }
      }
    }
  }

  // 5. End Turn (always available in MAIN; if >4 progress cards, reducer enqueues discard)
  actions.push({ type: 'END_TURN', playerId });

  return actions;
}
