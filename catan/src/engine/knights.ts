import { PIECE_LIMITS } from './constants';
import { countPlayerPieces, isVertexBlockedForOpponent } from './helpers';
import type { BoardState, GameState, Knight } from './types';

export function hasKnightSupply(board: BoardState, playerId: string, level: 1 | 2 | 3): boolean {
  const counts = countPlayerPieces(board, playerId);
  return counts.knightsByLevel[level] < PIECE_LIMITS.knightsPerLevel;
}

/**
 * Vertices where a player can build a new knight (connected to their road network, unoccupied).
 * Knights do NOT obey the Settlement Distance Rule.
 */
export function getLegalKnightBuildVertices(board: BoardState, playerId: string): string[] {
  const result = new Set<string>();
  for (const [eid, owner] of Object.entries(board.roads)) {
    if (owner !== playerId) continue;
    for (const vid of board.edges[eid].vertexIds) {
      if (!board.buildings[vid] && !board.knightByVertex[vid]) {
        result.add(vid);
      }
    }
  }
  return Array.from(result).sort();
}

/**
 * BFS along player's own road network starting from startVertexId.
 * - Cannot pass THROUGH a vertex occupied by an opponent's building or knight.
 * - Can LAND on an unoccupied vertex, OR (if allowDisplaceLevel is set) land on an opponent knight
 *   strictly weaker than allowDisplaceLevel (without continuing past it).
 */
export function getReachableKnightVertices(
  board: BoardState,
  playerId: string,
  startVertexId: string,
  allowDisplaceLevel?: 1 | 2 | 3,
  excludeStart = true
): string[] {
  const visited = new Set<string>([startVertexId]);
  const queue: string[] = [startVertexId];
  const targets: string[] = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const v = board.vertices[cur];
    for (const eid of v.adjacentEdgeIds) {
      if (board.roads[eid] !== playerId) continue;
      const [a, b] = board.edges[eid].vertexIds;
      const next = a === cur ? b : a;
      if (visited.has(next)) continue;
      visited.add(next);

      const oppBuilding = board.buildings[next];
      const existingKnightId = board.knightByVertex[next];
      const existingKnight = existingKnightId ? board.knights[existingKnightId] : undefined;

      // Opponent building: cannot land and cannot pass through
      if (oppBuilding && oppBuilding.ownerId !== playerId) {
        continue;
      }

      // Opponent knight: cannot pass through; CAN land only if strictly weaker and displacing allowed
      if (existingKnight && existingKnight.ownerId !== playerId) {
        if (allowDisplaceLevel !== undefined && existingKnight.level < allowDisplaceLevel) {
          targets.push(next);
        }
        continue;
      }

      // Unoccupied vertex -> valid destination AND can pass through
      if (!oppBuilding && !existingKnight) {
        if (!excludeStart || next !== startVertexId) {
          targets.push(next);
        }
      }
      // Own building or own knight -> cannot land there, CAN pass through along own roads!
      queue.push(next);
    }
  }

  return targets.sort();
}

export function canKnightPerformAction(knight: Knight): boolean {
  return knight.active && !knight.activatedThisTurn && !knight.actedThisTurn;
}

export function canKnightChaseRobber(state: GameState, knight: Knight): boolean {
  if (!canKnightPerformAction(knight)) return false;
  const v = state.board.vertices[knight.vertexId];
  return v.hexIds.includes(state.robberHexId);
}

/**
 * For Intrigue progress card: find all opponent knights standing on a vertex
 * incident to at least one road belonging to playerId.
 */
export function getIntrigueTargetKnights(board: BoardState, playerId: string): Knight[] {
  const result: Knight[] = [];
  for (const k of Object.values(board.knights)) {
    if (k.ownerId === playerId) continue;
    const v = board.vertices[k.vertexId];
    const touchesOwnRoad = v.adjacentEdgeIds.some((eid) => board.roads[eid] === playerId);
    if (touchesOwnRoad) {
      result.push(k);
    }
  }
  return result;
}

/**
 * For Displaced Knight (via Knight displacement or Intrigue):
 * Returns legal unoccupied vertices reachable along the displaced knight's owner's road network
 * starting from the vertex it was displaced from (cannot land back on the same vertex).
 */
export function getDisplacedKnightEscapeVertices(
  board: BoardState,
  ownerId: string,
  fromVertexId: string
): string[] {
  // Note: when checking escape vertices, the knight has already been lifted from fromVertexId,
  // and fromVertexId may now be occupied by the displacing knight (so we start BFS from fromVertexId's
  // adjacent edges owned by ownerId).
  const visited = new Set<string>([fromVertexId]);
  const queue: string[] = [];
  const targets: string[] = [];

  const startV = board.vertices[fromVertexId];
  for (const eid of startV.adjacentEdgeIds) {
    if (board.roads[eid] !== ownerId) continue;
    const [a, b] = board.edges[eid].vertexIds;
    const next = a === fromVertexId ? b : a;
    if (!visited.has(next)) {
      visited.add(next);
      if (!isVertexBlockedForOpponent(board, next, ownerId)) {
        if (!board.buildings[next] && !board.knightByVertex[next]) {
          targets.push(next);
        }
        queue.push(next);
      }
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const v = board.vertices[cur];
    for (const eid of v.adjacentEdgeIds) {
      if (board.roads[eid] !== ownerId) continue;
      const [a, b] = board.edges[eid].vertexIds;
      const next = a === cur ? b : a;
      if (visited.has(next)) continue;
      visited.add(next);
      if (isVertexBlockedForOpponent(board, next, ownerId)) continue;
      if (!board.buildings[next] && !board.knightByVertex[next]) {
        targets.push(next);
      }
      queue.push(next);
    }
  }

  return targets.sort();
}
