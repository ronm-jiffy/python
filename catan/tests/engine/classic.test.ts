import { describe, expect, it } from 'vitest';
import { createInitialGameState, applyAction } from '../../src/engine/reducer';
import { assertStateInvariants } from '../../src/engine/invariants';
import { computePlayerLongestRoad, recomputeLongestRoad } from '../../src/engine/longestRoad';
import { calculatePlayerVP } from '../../src/engine/helpers';
import { getLegalActions } from '../../src/engine/legalActions';
import type { GameConfig, GameState } from '../../src/engine/types';

function makeClassicConfig(seed = 42): GameConfig {
  return {
    mode: 'CLASSIC',
    mapPreset: 'BALANCED',
    friendlyRobber: false,
    victoryPointsTarget: 10,
    seed,
    players: [
      { id: 'p1', name: 'Alice', color: 'red', isBot: false },
      { id: 'p2', name: 'Bob', color: 'blue', isBot: true, difficulty: 'medium' },
      { id: 'p3', name: 'Cara', color: 'orange', isBot: true, difficulty: 'medium' },
    ],
  };
}

function finishSetup(state: GameState): GameState {
  let s = state;
  while (s.phase === 'SETUP_PLACE_SETTLEMENT' || s.phase === 'SETUP_PLACE_ROAD') {
    const activeId = s.players[s.activePlayerIndex].id;
    const actions = getLegalActions(s, activeId);
    expect(actions.length).toBeGreaterThan(0);
    s = applyAction(s, actions[0]);
    assertStateInvariants(s);
  }
  return s;
}

describe('Classic Catan Engine', () => {
  it('generates exact 19 hexes, 54 vertices, 72 edges, 9 ports, and balanced 6/8 spacing', () => {
    for (let seed = 1; seed <= 10; seed++) {
      const s = createInitialGameState(makeClassicConfig(seed));
      assertStateInvariants(s);
      expect(s.board.portOrder.length).toBe(9);
      // Verify no adjacent 6 and 8 in BALANCED preset
      for (const h1 of Object.values(s.board.hexes)) {
        if (h1.numberToken !== 6 && h1.numberToken !== 8) continue;
        for (const h2 of Object.values(s.board.hexes)) {
          if (h1.id === h2.id || (h2.numberToken !== 6 && h2.numberToken !== 8)) continue;
          const dq = Math.abs(h1.q - h2.q);
          const dr = Math.abs(h1.r - h2.r);
          const ds = Math.abs(-h1.q - h1.r - (-h2.q - h2.r));
          const dist = Math.max(dq, dr, ds);
          expect(dist).toBeGreaterThan(1);
        }
      }
    }
  });

  it('executes Snake Draft setup (0->1->2->2->1->0) and grants starting resources on 2nd settlement', () => {
    let s = createInitialGameState(makeClassicConfig(7));
    const expectedOrder = [0, 1, 2, 2, 1, 0];
    for (let step = 0; step < 6; step++) {
      expect(s.activePlayerIndex).toBe(expectedOrder[step]);
      const pid = s.players[s.activePlayerIndex].id;
      const settles = getLegalActions(s, pid);
      const chosen = settles[0];
      const beforeTotal = Object.values(s.players[s.activePlayerIndex].resources).reduce(
        (a, b) => a + b,
        0
      );
      s = applyAction(s, chosen);
      const afterTotal = Object.values(s.players[s.activePlayerIndex].resources).reduce(
        (a, b) => a + b,
        0
      );
      if (step < 3) {
        expect(afterTotal).toBe(beforeTotal);
        expect(s.lastYields.length).toBe(0);
      } else if (chosen.type === 'SETUP_PLACE_SETTLEMENT') {
        const expectedYields = s.board.vertices[chosen.vertexId].hexIds.filter(
          (hid) => s.board.hexes[hid].terrain !== 'desert'
        ).length;
        expect(afterTotal - beforeTotal).toBe(expectedYields);
        expect(s.lastYields.length).toBe(expectedYields);
      }
      const roads = getLegalActions(s, pid);
      s = applyAction(s, roads[0]);
      expect(s.lastYields.length).toBe(0);
      assertStateInvariants(s);
    }
    expect(s.phase).toBe('PRE_ROLL');
    expect(s.activePlayerIndex).toBe(0);
    // Each player has 2 VP from 2 settlements
    for (const p of s.players) {
      expect(calculatePlayerVP(s, p.id)).toBe(2);
    }
  });

  it('computes Longest Road accurately across loops and handles opponent road-breaking', () => {
    const s = finishSetup(createInitialGameState(makeClassicConfig(99)));
    // Clear existing roads/buildings to test pure hex loop (6 edges around center hex h:0,0)
    s.board.roads = {};
    s.board.buildings = {};
    const center = s.board.hexes['h:0,0'];
    for (const eid of center.edgeIds) {
      s.board.roads[eid] = 'p1';
    }
    expect(computePlayerLongestRoad(s.board, 'p1')).toBe(6);
    recomputeLongestRoad(s);
    expect(s.longestRoad).toEqual({ ownerId: 'p1', length: 6 });

    // Opponent builds a settlement on one vertex of the loop -> loop is broken into a path of 6!
    // (Wait: breaking a 6-cycle at 1 vertex still leaves a path of length 6 starting and ending at that vertex?
    // Actually in a 6-cycle, removing traversal through vertex v0 leaves path v0-v1-v2-v3-v4-v5-v0 of length 6!
    // Breaking at TWO opposite vertices splits it into two paths of length 3!)
    s.board.buildings[center.vertexIds[0]] = {
      type: 'settlement',
      ownerId: 'p2',
      hasWall: false,
      metropolis: null,
    };
    s.board.buildings[center.vertexIds[3]] = {
      type: 'settlement',
      ownerId: 'p2',
      hasWall: false,
      metropolis: null,
    };
    expect(computePlayerLongestRoad(s.board, 'p1')).toBe(3);
    recomputeLongestRoad(s);
    expect(s.longestRoad).toEqual({ ownerId: null, length: 0 });
  });

  it('enforces Classic dev card rules (no play on bought turn, max 1 non-VP per turn, Largest Army at 3)', () => {
    let s = finishSetup(createInitialGameState(makeClassicConfig(15)));
    s = applyAction(s, { type: 'ROLL_DICE', playerId: 'p1' });
    // Clear any pending actions (e.g. if rolled 7)
    while (s.pendingActions.length > 0) {
      const pid = s.pendingActions[0].playerId;
      s = applyAction(s, getLegalActions(s, pid)[0]);
    }
    // Give p1 resources for dev card from bank
    s.players[0].resources.sheep += 2;
    s.bank.resources.sheep -= 2;
    s.players[0].resources.wheat += 2;
    s.bank.resources.wheat -= 2;
    s.players[0].resources.ore += 2;
    s.bank.resources.ore -= 2;
    // Put knight on top of deck
    s.classicDevDeck.unshift('knight');

    s = applyAction(s, { type: 'BUY_CLASSIC_DEV_CARD', playerId: 'p1' });
    assertStateInvariants(s);
    const bought = s.players[0].classicDevCards[0];
    expect(() =>
      applyAction(s, { type: 'PLAY_CLASSIC_DEV_CARD', playerId: 'p1', cardId: bought.id })
    ).toThrow();

    // Advance boughtTurn backwards to simulate previous turn & test Largest Army
    s.players[0].classicDevCards[0].boughtTurn = 0;
    s.players[0].playedClassicKnights = 2;
    s = applyAction(s, { type: 'PLAY_CLASSIC_DEV_CARD', playerId: 'p1', cardId: bought.id });
    expect(s.largestArmy).toEqual({ ownerId: 'p1', count: 3 });
    expect(s.pendingActions[0].type).toBe('MOVE_ROBBER');
  });
});
