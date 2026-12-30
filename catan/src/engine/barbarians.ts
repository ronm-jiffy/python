import { addLog, getNonMetropolisCityVertices, getPlayer } from './helpers';
import type { GameState } from './types';

export function getBarbarianStrength(state: GameState): number {
  let cities = 0;
  for (const b of Object.values(state.board.buildings)) {
    if (b.type === 'city') cities++;
  }
  return cities;
}

export function getActiveKnightStrengthByPlayer(state: GameState): Record<string, number> {
  const map: Record<string, number> = {};
  for (const p of state.players) map[p.id] = 0;
  for (const k of Object.values(state.board.knights)) {
    if (k.active) {
      map[k.ownerId] = (map[k.ownerId] ?? 0) + k.level;
    }
  }
  return map;
}

export function getTotalActiveKnightStrength(state: GameState): number {
  let sum = 0;
  for (const k of Object.values(state.board.knights)) {
    if (k.active) sum += k.level;
  }
  return sum;
}

export function pillageCityAtVertex(state: GameState, playerId: string, vertexId: string): void {
  const b = state.board.buildings[vertexId];
  if (!b || b.ownerId !== playerId || b.type !== 'city' || b.metropolis !== null) {
    throw new Error(`Invalid pillage target ${vertexId} for ${playerId}`);
  }
  const hadWall = b.hasWall;
  state.board.buildings[vertexId] = {
    type: 'settlement',
    ownerId: playerId,
    hasWall: false,
    metropolis: null,
  };
  addLog(state, hadWall ? 'log.barbarianPillageWall' : 'log.barbarianPillage', playerId);
}

/**
 * Resolves a Barbarian Attack (when barbarianPosition reaches 7).
 * Mutates cloned draft state in place.
 * - Compares total active knight strength vs total cities (including metropolises).
 * - Resets barbarianPosition to 0, sets barbariansAttackedOnce = true, and deactivates ALL knights.
 * - Enqueues pendingActions if a player must choose which city to pillage or which deck to draw on a defender tie.
 */
export function resolveBarbarianAttack(state: GameState): void {
  const barbStrength = getBarbarianStrength(state);
  const strengthByPlayer = getActiveKnightStrengthByPlayer(state);
  const catanStrength = Object.values(strengthByPlayer).reduce((a, b) => a + b, 0);

  state.barbariansAttackedOnce = true;
  state.barbarianPosition = 0;

  // Deactivate ALL knights after every Barbarian Attack
  for (const k of Object.values(state.board.knights)) {
    k.active = false;
  }

  addLog(state, 'log.barbarianAttack', undefined, {
    barbarians: barbStrength,
    knights: catanStrength,
  });

  if (catanStrength >= barbStrength) {
    // Catan Wins!
    const maxStrength = Math.max(...Object.values(strengthByPlayer));
    if (maxStrength > 0) {
      const leaders = state.players.filter((p) => strengthByPlayer[p.id] === maxStrength);
      if (leaders.length === 1) {
        const hero = getPlayer(state, leaders[0].id);
        hero.defenderOfCatanPoints += 1;
        addLog(state, 'log.barbarianDefender', hero.id);
      } else {
        // Tie for highest knight contribution: each tied player draws 1 progress card of choice in turn order
        addLog(state, 'log.barbarianDefenderTie');
        const num = state.players.length;
        for (let offset = 0; offset < num; offset++) {
          const p = state.players[(state.activePlayerIndex + offset) % num];
          if (strengthByPlayer[p.id] === maxStrength) {
            const anyDeckHasCards =
              state.progressDecks.trade.length > 0 ||
              state.progressDecks.politics.length > 0 ||
              state.progressDecks.science.length > 0;
            if (anyDeckHasCards) {
              state.pendingActions.push({
                type: 'BARBARIAN_TIE_REWARD',
                playerId: p.id,
              });
            }
          }
        }
      }
    }
  } else {
    // Barbarians Win!
    // Only players who own at least 1 non-metropolis city are eligible to lose a city
    const vulnerablePlayers = state.players.filter(
      (p) => getNonMetropolisCityVertices(state.board, p.id).length > 0
    );
    if (vulnerablePlayers.length === 0) {
      addLog(state, 'log.barbarianNoVulnerableCities');
      return;
    }

    const minStrength = Math.min(...vulnerablePlayers.map((p) => strengthByPlayer[p.id]));
    const num = state.players.length;
    for (let offset = 0; offset < num; offset++) {
      const p = state.players[(state.activePlayerIndex + offset) % num];
      const vulnerableCities = getNonMetropolisCityVertices(state.board, p.id);
      if (vulnerableCities.length > 0 && strengthByPlayer[p.id] === minStrength) {
        if (vulnerableCities.length === 1) {
          pillageCityAtVertex(state, p.id, vulnerableCities[0]);
        } else {
          state.pendingActions.push({
            type: 'BARBARIAN_PILLAGE_CHOICE',
            playerId: p.id,
          });
        }
      }
    }
  }
}
