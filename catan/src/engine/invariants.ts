import {
  BANK_INITIAL_COMMODITIES,
  BANK_INITIAL_RESOURCES,
  COMMODITIES,
  PIECE_LIMITS,
  RESOURCES,
  TRACKS,
} from './constants';
import { countPlayerPieces } from './helpers';
import type { GameState } from './types';

/**
 * Enforces all structural and game-rule invariants after any applyAction in tests & simulations.
 * Throws a descriptive Error on any violation.
 */
export function assertStateInvariants(state: GameState): void {
  // 0. Topology integrity
  if (state.board.hexOrder.length !== 19) {
    throw new Error(`Invariant: expected 19 hexes, got ${state.board.hexOrder.length}`);
  }
  if (state.board.vertexOrder.length !== 54) {
    throw new Error(`Invariant: expected 54 vertices, got ${state.board.vertexOrder.length}`);
  }
  if (state.board.edgeOrder.length !== 72) {
    throw new Error(`Invariant: expected 72 edges, got ${state.board.edgeOrder.length}`);
  }

  // 1. Conservation of resources (19 each) & commodities (12 each) + 2. Non-negativity
  for (const r of RESOURCES) {
    if (state.bank.resources[r] < 0) {
      throw new Error(`Invariant: negative bank resource ${r}=${state.bank.resources[r]}`);
    }
    let total = state.bank.resources[r];
    for (const p of state.players) {
      if (p.resources[r] < 0) {
        throw new Error(`Invariant: negative player ${p.id} resource ${r}=${p.resources[r]}`);
      }
      total += p.resources[r];
    }
    if (total !== BANK_INITIAL_RESOURCES[r]) {
      throw new Error(`Invariant: resource ${r} conservation broken: total=${total} != 19`);
    }
  }

  for (const c of COMMODITIES) {
    if (state.bank.commodities[c] < 0) {
      throw new Error(`Invariant: negative bank commodity ${c}=${state.bank.commodities[c]}`);
    }
    let total = state.bank.commodities[c];
    for (const p of state.players) {
      if (p.commodities[c] < 0) {
        throw new Error(`Invariant: negative player ${p.id} commodity ${c}=${p.commodities[c]}`);
      }
      total += p.commodities[c];
    }
    if (total !== BANK_INITIAL_COMMODITIES[c]) {
      throw new Error(`Invariant: commodity ${c} conservation broken: total=${total} != 12`);
    }
  }

  // 3. Distance rule & no building+knight overlap
  for (const [vid, b] of Object.entries(state.board.buildings)) {
    if (state.board.knightByVertex[vid]) {
      throw new Error(`Invariant: building and knight overlap on vertex ${vid}`);
    }
    if (b.type === 'settlement' && (b.hasWall || b.metropolis !== null)) {
      throw new Error(`Invariant: settlement at ${vid} cannot have wall or metropolis`);
    }
    const v = state.board.vertices[vid];
    for (const adj of v.adjacentVertexIds) {
      if (state.board.buildings[adj]) {
        throw new Error(`Invariant: distance rule violated between ${vid} and ${adj}`);
      }
    }
  }

  // Knight index consistency (knights currently in-flight via pending DISPLACE_KNIGHT are temporarily unplaced)
  const inFlightDisplacedIds = new Set(
    state.pendingActions
      .filter((pa): pa is Extract<typeof pa, { type: 'DISPLACE_KNIGHT' }> => pa.type === 'DISPLACE_KNIGHT')
      .map((pa) => pa.knightId)
  );
  const placedKnightCount = Object.keys(state.board.knights).filter(
    (kid) => !inFlightDisplacedIds.has(kid)
  ).length;
  const vertexKnightCount = Object.keys(state.board.knightByVertex).length;
  if (placedKnightCount !== vertexKnightCount) {
    throw new Error(
      `Invariant: knightByVertex mismatch (${placedKnightCount} placed vs ${vertexKnightCount} indexed)`
    );
  }
  for (const [kid, k] of Object.entries(state.board.knights)) {
    if (inFlightDisplacedIds.has(kid)) continue;
    if (state.board.knightByVertex[k.vertexId] !== kid) {
      throw new Error(`Invariant: knight ${kid} vertex index mismatch at ${k.vertexId}`);
    }
  }

  // 4. Piece limits per player (accounting for pillaged cities: settlements + cities <= 9)
  for (const p of state.players) {
    const counts = countPlayerPieces(state.board, p.id);
    if (counts.cities > PIECE_LIMITS.cities) {
      throw new Error(`Invariant: player ${p.id} exceeded max cities (${counts.cities})`);
    }
    if (counts.settlements + counts.cities > PIECE_LIMITS.settlements + PIECE_LIMITS.cities) {
      throw new Error(
        `Invariant: player ${p.id} exceeded total buildings (${counts.settlements + counts.cities})`
      );
    }
    if (counts.roads > PIECE_LIMITS.roads) {
      throw new Error(`Invariant: player ${p.id} exceeded max roads (${counts.roads})`);
    }
    if (counts.walls > PIECE_LIMITS.cityWalls) {
      throw new Error(`Invariant: player ${p.id} exceeded max walls (${counts.walls})`);
    }
    for (const lvl of [1, 2, 3] as const) {
      if (counts.knightsByLevel[lvl] > PIECE_LIMITS.knightsPerLevel) {
        throw new Error(`Invariant: player ${p.id} exceeded max level-${lvl} knights`);
      }
    }
    for (const tr of TRACKS) {
      if (p.cityImprovements[tr] < 0 || p.cityImprovements[tr] > 5) {
        throw new Error(`Invariant: player ${p.id} track ${tr} out of bounds`);
      }
    }
  }

  // 5. Barbarian position bounds
  if (state.barbarianPosition < 0 || state.barbarianPosition > 7) {
    throw new Error(`Invariant: barbarianPosition out of bounds (${state.barbarianPosition})`);
  }
}
