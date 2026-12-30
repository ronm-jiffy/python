import {
  ALL_TRADEABLE_CARDS,
  COMMODITIES,
  isCommodity,
  isResource,
  PIECE_LIMITS,
  RESOURCES,
  TERRAIN_TO_RESOURCE,
} from './constants';
import type {
  BoardState,
  CommodityType,
  GameState,
  ImprovementTrack,
  PlayerState,
  ResourceType,
  TradeableCard,
} from './types';

export function getPlayer(state: GameState, playerId: string): PlayerState {
  const p = state.players.find((pl) => pl.id === playerId);
  if (!p) throw new Error(`Unknown player: ${playerId}`);
  return p;
}

export function getActivePlayer(state: GameState): PlayerState {
  return state.players[state.activePlayerIndex];
}

export function getPlayerCardCount(player: PlayerState, card: TradeableCard): number {
  return isResource(card) ? player.resources[card] : player.commodities[card];
}

export function getTotalHandCards(player: PlayerState): number {
  let total = 0;
  for (const r of RESOURCES) total += player.resources[r];
  for (const c of COMMODITIES) total += player.commodities[c];
  return total;
}

export function getTotalResources(player: PlayerState): number {
  let total = 0;
  for (const r of RESOURCES) total += player.resources[r];
  return total;
}

export function getTotalCommodities(player: PlayerState): number {
  let total = 0;
  for (const c of COMMODITIES) total += player.commodities[c];
  return total;
}

export function getBankCardCount(state: GameState, card: TradeableCard): number {
  return isResource(card) ? state.bank.resources[card] : state.bank.commodities[card];
}

export function canAfford(
  player: PlayerState,
  cost: Partial<Record<TradeableCard, number>>
): boolean {
  for (const [k, v] of Object.entries(cost)) {
    if (!v || v <= 0) continue;
    if (getPlayerCardCount(player, k as TradeableCard) < v) return false;
  }
  return true;
}

/** Mutates cloned state in place (call only inside reducer on cloned draft). */
export function transferBankToPlayer(
  state: GameState,
  playerId: string,
  card: TradeableCard,
  amount: number
): number {
  if (amount <= 0) return 0;
  const player = getPlayer(state, playerId);
  const avail = getBankCardCount(state, card);
  const actual = Math.min(amount, avail);
  if (actual <= 0) return 0;
  if (isResource(card)) {
    state.bank.resources[card] -= actual;
    player.resources[card] += actual;
  } else {
    state.bank.commodities[card] -= actual;
    player.commodities[card] += actual;
  }
  return actual;
}

/** Mutates cloned state in place (call only inside reducer on cloned draft). */
export function transferPlayerToBank(
  state: GameState,
  playerId: string,
  card: TradeableCard,
  amount: number
): void {
  if (amount <= 0) return;
  const player = getPlayer(state, playerId);
  const cur = getPlayerCardCount(player, card);
  if (cur < amount) {
    throw new Error(`Player ${playerId} cannot pay ${amount} ${card} (has ${cur})`);
  }
  if (isResource(card)) {
    player.resources[card] -= amount;
    state.bank.resources[card] += amount;
  } else {
    player.commodities[card] -= amount;
    state.bank.commodities[card] += amount;
  }
}

export function payCostToBank(
  state: GameState,
  playerId: string,
  cost: Partial<Record<TradeableCard, number>>
): void {
  for (const [k, v] of Object.entries(cost)) {
    if (!v || v <= 0) continue;
    transferPlayerToBank(state, playerId, k as TradeableCard, v);
  }
}

export function transferPlayerToPlayer(
  state: GameState,
  fromId: string,
  toId: string,
  card: TradeableCard,
  amount: number
): void {
  if (amount <= 0) return;
  const from = getPlayer(state, fromId);
  const to = getPlayer(state, toId);
  const cur = getPlayerCardCount(from, card);
  if (cur < amount) {
    throw new Error(`Player ${fromId} cannot give ${amount} ${card} (has ${cur})`);
  }
  if (isResource(card)) {
    from.resources[card] -= amount;
    to.resources[card] += amount;
  } else {
    from.commodities[card] -= amount;
    to.commodities[card] += amount;
  }
}

export function countPlayerPieces(board: BoardState, playerId: string) {
  let settlements = 0;
  let cities = 0;
  let walls = 0;
  let roads = 0;
  const knightsByLevel: Record<1 | 2 | 3, number> = { 1: 0, 2: 0, 3: 0 };

  for (const b of Object.values(board.buildings)) {
    if (b.ownerId !== playerId) continue;
    if (b.type === 'settlement') settlements++;
    else {
      cities++;
      if (b.hasWall) walls++;
    }
  }
  for (const owner of Object.values(board.roads)) {
    if (owner === playerId) roads++;
  }
  for (const k of Object.values(board.knights)) {
    if (k.ownerId === playerId) knightsByLevel[k.level]++;
  }
  return { settlements, cities, walls, roads, knightsByLevel };
}

export function getPlayerHandLimit(state: GameState, playerId: string): number {
  if (state.config.mode === 'CLASSIC') return 7;
  const { walls } = countPlayerPieces(state.board, playerId);
  return 7 + walls * 2;
}

export function calculatePlayerVP(
  state: GameState,
  playerId: string,
  includeHiddenClassicVp = true
): number {
  const player = getPlayer(state, playerId);
  let vp = 0;
  for (const b of Object.values(state.board.buildings)) {
    if (b.ownerId !== playerId) continue;
    vp += b.type === 'settlement' ? 1 : 2;
    if (b.metropolis) vp += 2;
  }
  if (state.longestRoad.ownerId === playerId) vp += 2;
  if (state.config.mode === 'CLASSIC') {
    if (state.largestArmy.ownerId === playerId) vp += 2;
    if (includeHiddenClassicVp) {
      vp += player.classicDevCards.filter((c) => c.type === 'victory_point').length;
    }
  } else {
    vp += player.defenderOfCatanPoints;
    vp += player.revealedProgressVp;
    if (state.merchant.ownerId === playerId && state.merchant.hexId !== null) {
      vp += 1;
    }
  }
  return vp;
}

export function getPlayerTradeRatio(
  state: GameState,
  playerId: string,
  card: TradeableCard
): 2 | 3 | 4 {
  const player = getPlayer(state, playerId);
  let best: 2 | 3 | 4 = 4;

  // Merchant Fleet (until end of active turn)
  if (state.merchantFleetCard === card && getActivePlayer(state).id === playerId) {
    return 2;
  }

  // C&K Trade Level 3 (Merchant Guild): 2:1 for any commodity
  if (
    state.config.mode === 'CITIES_AND_KNIGHTS' &&
    isCommodity(card) &&
    player.cityImprovements.trade >= 3
  ) {
    return 2;
  }

  // C&K Merchant on a hex matching this resource: 2:1 for that resource
  if (
    state.config.mode === 'CITIES_AND_KNIGHTS' &&
    isResource(card) &&
    state.merchant.ownerId === playerId &&
    state.merchant.hexId
  ) {
    const hex = state.board.hexes[state.merchant.hexId];
    if (hex && TERRAIN_TO_RESOURCE[hex.terrain] === card) {
      return 2;
    }
  }

  // Coastal ports controlled by player's settlements/cities
  for (const [vid, b] of Object.entries(state.board.buildings)) {
    if (b.ownerId !== playerId) continue;
    const v = state.board.vertices[vid];
    if (!v.portId) continue;
    const port = state.board.ports[v.portId];
    if (port.type === 'generic') {
      if (best > 3) best = 3;
    } else if (isResource(card) && port.type === card) {
      return 2;
    }
  }

  return best;
}

export function isVertexBlockedForOpponent(
  board: BoardState,
  vertexId: string,
  playerId: string
): boolean {
  const b = board.buildings[vertexId];
  if (b && b.ownerId !== playerId) return true;
  const kid = board.knightByVertex[vertexId];
  if (kid && board.knights[kid].ownerId !== playerId) return true;
  return false;
}

export function passesDistanceRule(board: BoardState, vertexId: string): boolean {
  if (board.buildings[vertexId]) return false;
  const v = board.vertices[vertexId];
  for (const adjId of v.adjacentVertexIds) {
    if (board.buildings[adjId]) return false;
  }
  return true;
}

export function isVertexAvailableForSettlement(
  board: BoardState,
  vertexId: string,
  playerId: string,
  requireRoadConnection: boolean
): boolean {
  if (board.buildings[vertexId]) return false;
  if (board.knightByVertex[vertexId]) return false;
  if (!passesDistanceRule(board, vertexId)) return false;
  if (!requireRoadConnection) return true;
  const v = board.vertices[vertexId];
  return v.adjacentEdgeIds.some((eid) => board.roads[eid] === playerId);
}

export function isEdgeAvailableForRoad(
  board: BoardState,
  edgeId: string,
  playerId: string,
  mustConnectToVertexId?: string
): boolean {
  if (board.roads[edgeId]) return false;
  const edge = board.edges[edgeId];
  if (mustConnectToVertexId) {
    return edge.vertexIds.includes(mustConnectToVertexId);
  }
  for (const vid of edge.vertexIds) {
    // Connected via player's own building
    const b = board.buildings[vid];
    if (b && b.ownerId === playerId) return true;
    // Connected via player's own road, as long as the junction vertex isn't blocked by an opponent
    if (!isVertexBlockedForOpponent(board, vid, playerId)) {
      const v = board.vertices[vid];
      if (v.adjacentEdgeIds.some((adjEid) => board.roads[adjEid] === playerId)) {
        return true;
      }
    }
  }
  return false;
}

export function getLegalRobberHexes(state: GameState, moverId: string): string[] {
  const candidates = state.board.hexOrder.filter((hid) => hid !== state.robberHexId);
  if (!state.config.friendlyRobber) return candidates;

  const threshold = state.config.mode === 'CLASSIC' ? 3 : 4;
  const friendly = candidates.filter((hid) => {
    const hex = state.board.hexes[hid];
    for (const vid of hex.vertexIds) {
      const b = state.board.buildings[vid];
      if (b && b.ownerId !== moverId) {
        const oppVp = calculatePlayerVP(state, b.ownerId, false);
        if (oppVp < threshold) return false;
      }
    }
    return true;
  });

  return friendly.length > 0 ? friendly : candidates;
}

export function getStealCandidatesOnHex(
  state: GameState,
  hexId: string,
  thiefId: string
): string[] {
  const hex = state.board.hexes[hexId];
  const ids = new Set<string>();
  for (const vid of hex.vertexIds) {
    const b = state.board.buildings[vid];
    if (b && b.ownerId !== thiefId) {
      const victim = getPlayer(state, b.ownerId);
      if (getTotalHandCards(victim) > 0) {
        ids.add(b.ownerId);
      }
    }
  }
  return Array.from(ids);
}

/**
 * For Diplomat card: an "open road" is a road where at least one endpoint vertex
 * has NO other roads of that same owner AND no building/knight of that same owner.
 */
export function isOpenRoad(board: BoardState, edgeId: string): boolean {
  const ownerId = board.roads[edgeId];
  if (!ownerId) return false;
  const edge = board.edges[edgeId];
  return edge.vertexIds.some((vid) => {
    const b = board.buildings[vid];
    if (b && b.ownerId === ownerId) return false;
    const kid = board.knightByVertex[vid];
    if (kid && board.knights[kid].ownerId === ownerId) return false;
    const v = board.vertices[vid];
    const otherOwnedRoads = v.adjacentEdgeIds.filter(
      (adjEid) => adjEid !== edgeId && board.roads[adjEid] === ownerId
    );
    return otherOwnedRoads.length === 0;
  });
}

export function getFreeCityVerticesForMetropolis(board: BoardState, playerId: string): string[] {
  return Object.entries(board.buildings)
    .filter(([, b]) => b.ownerId === playerId && b.type === 'city' && b.metropolis === null)
    .map(([vid]) => vid);
}

export function getNonMetropolisCityVertices(board: BoardState, playerId: string): string[] {
  return Object.entries(board.buildings)
    .filter(([, b]) => b.ownerId === playerId && b.type === 'city' && b.metropolis === null)
    .map(([vid]) => vid);
}

export function getPlayerHandCardsList(player: PlayerState): TradeableCard[] {
  const list: TradeableCard[] = [];
  for (const card of ALL_TRADEABLE_CARDS) {
    const cnt = getPlayerCardCount(player, card);
    for (let i = 0; i < cnt; i++) list.push(card);
  }
  return list;
}

export function getPlayerResourceCardsList(player: PlayerState): ResourceType[] {
  const list: ResourceType[] = [];
  for (const r of RESOURCES) {
    for (let i = 0; i < player.resources[r]; i++) list.push(r);
  }
  return list;
}

export function getPlayerCommodityCardsList(player: PlayerState): CommodityType[] {
  const list: CommodityType[] = [];
  for (const c of COMMODITIES) {
    for (let i = 0; i < player.commodities[c]; i++) list.push(c);
  }
  return list;
}

export function canBuildMorePiece(
  board: BoardState,
  playerId: string,
  piece: 'settlement' | 'city' | 'road' | 'cityWall'
): boolean {
  const counts = countPlayerPieces(board, playerId);
  switch (piece) {
    case 'settlement':
      return counts.settlements < PIECE_LIMITS.settlements;
    case 'city':
      return counts.cities < PIECE_LIMITS.cities;
    case 'road':
      return counts.roads < PIECE_LIMITS.roads;
    case 'cityWall':
      return counts.walls < PIECE_LIMITS.cityWalls;
  }
}

export function addLog(
  state: GameState,
  key: string,
  playerId?: string,
  params?: Record<string, string | number>
): void {
  state.log.push({
    id: state.nextIdCounter++,
    turn: state.turnNumber,
    playerId,
    key,
    params,
  });
  if (state.log.length > 200) {
    state.log = state.log.slice(-200);
  }
}

export function nextEntityId(state: GameState, prefix: string): string {
  return `${prefix}_${state.nextIdCounter++}`;
}

export function getTrackLevel(player: PlayerState, track: ImprovementTrack): number {
  return player.cityImprovements[track];
}
