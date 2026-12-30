import { isVertexBlockedForOpponent } from './helpers';
import type { BoardState, GameState } from './types';

/**
 * Exact edge-visited backtracking DFS for Longest Road.
 * Handles loops (e.g. 6-edge hex), figure-6/9 shapes, 3-way junctions,
 * and opponent road-breaking via settlements, cities, or knights.
 */
export function computePlayerLongestRoad(board: BoardState, playerId: string): number {
  const ownedEdges: string[] = [];
  const adjByVertex: Record<string, string[]> = {};

  for (const [eid, owner] of Object.entries(board.roads)) {
    if (owner !== playerId) continue;
    ownedEdges.push(eid);
    const [v1, v2] = board.edges[eid].vertexIds;
    if (!adjByVertex[v1]) adjByVertex[v1] = [];
    if (!adjByVertex[v2]) adjByVertex[v2] = [];
    adjByVertex[v1].push(eid);
    adjByVertex[v2].push(eid);
  }

  if (ownedEdges.length === 0) return 0;

  let best = 0;
  const visited = new Set<string>();

  function dfs(vertexId: string, length: number): void {
    if (length > best) best = length;

    // If we arrived at a vertex blocked by an opponent piece (and length > 0), we CANNOT pass through it!
    if (length > 0 && isVertexBlockedForOpponent(board, vertexId, playerId)) {
      return;
    }

    const edges = adjByVertex[vertexId];
    if (!edges) return;

    for (const eid of edges) {
      if (visited.has(eid)) continue;
      visited.add(eid);
      const [a, b] = board.edges[eid].vertexIds;
      const nextVertex = a === vertexId ? b : a;
      dfs(nextVertex, length + 1);
      visited.delete(eid);
    }
  }

  // Start DFS from every vertex incident to at least one owned edge
  for (const vid of Object.keys(adjByVertex)) {
    dfs(vid, 0);
  }

  return best;
}

/**
 * Recomputes Longest Road ownership after any road placement/removal or road-breaking piece.
 * Official rule:
 * - Minimum length 5 required.
 * - Strictly greater length takes the card from current holder.
 * - If the current holder's road was broken and they drop below 5 or below a tie among other players:
 *   - If a unique player has the highest length >= 5, that player gets it.
 *   - If multiple players tie for the highest length >= 5 (and none is the current holder who still holds >= that length),
 *     the card becomes unowned until one player strictly leads!
 */
export function recomputeLongestRoad(state: GameState): void {
  const lengths = state.players.map((p) => ({
    playerId: p.id,
    length: computePlayerLongestRoad(state.board, p.id),
  }));

  const maxLen = Math.max(...lengths.map((x) => x.length));
  if (maxLen < 5) {
    state.longestRoad = { ownerId: null, length: 0 };
    return;
  }

  const currentOwner = state.longestRoad.ownerId;
  const currentEntry = currentOwner
    ? lengths.find((x) => x.playerId === currentOwner)
    : undefined;

  const leaders = lengths.filter((x) => x.length === maxLen);

  // If current owner is still among the leaders (tied or sole leader at maxLen >= 5), they keep it!
  if (currentEntry && currentEntry.length === maxLen) {
    state.longestRoad = { ownerId: currentOwner, length: maxLen };
    return;
  }

  // Otherwise current owner was either surpassed or broken below maxLen
  if (leaders.length === 1) {
    state.longestRoad = { ownerId: leaders[0].playerId, length: maxLen };
  } else {
    // Tie among multiple non-holders after road break -> unowned
    state.longestRoad = { ownerId: null, length: 0 };
  }
}
