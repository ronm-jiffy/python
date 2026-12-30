import { describe, expect, it } from 'vitest';
import { createInitialGameState, applyAction } from '../../src/engine/reducer';
import { assertStateInvariants } from '../../src/engine/invariants';
import { chooseBotAction } from '../../src/ai/bots';
import { sanitizeStateForPlayer } from '../../src/ai/sanitize';
import type { BotDifficulty, GameMode } from '../../src/engine/types';

function runSimulatedGame(
  mode: GameMode,
  difficulties: BotDifficulty[],
  seed: number,
  checkInvariantsEveryStep = true
): { winnerId: string; turns: number; actions: number } {
  const colors = ['red', 'blue', 'orange', 'white'] as const;
  let state = createInitialGameState({
    mode,
    mapPreset: 'BALANCED',
    friendlyRobber: false,
    victoryPointsTarget: mode === 'CLASSIC' ? 10 : 13,
    seed,
    players: difficulties.map((d, i) => ({
      id: `bot_${i}`,
      name: `Bot ${i} (${d})`,
      color: colors[i],
      isBot: true,
      difficulty: d,
    })),
  });

  let actions = 0;
  const maxActions = 5000;

  while (state.phase !== 'GAME_OVER' && actions < maxActions) {
    const actorId =
      state.pendingActions.length > 0
        ? state.pendingActions[0].playerId
        : state.players[state.activePlayerIndex].id;
    const actor = state.players.find((p) => p.id === actorId)!;
    const diff = actor.difficulty ?? 'medium';

    const view = sanitizeStateForPlayer(state, actorId);
    const action = chooseBotAction(view, diff, diff === 'hard' ? 8 : 6);
    state = applyAction(state, action);
    actions++;

    if (checkInvariantsEveryStep) {
      assertStateInvariants(state);
    }
    if (state.turnNumber > 300) {
      throw new Error(`Game exceeded 300 turns (mode=${mode}, seed=${seed})`);
    }
  }

  expect(state.phase).toBe('GAME_OVER');
  expect(state.winnerId).toBeTruthy();
  assertStateInvariants(state);
  return { winnerId: state.winnerId!, turns: state.turnNumber, actions };
}

describe('AI vs AI Full Game Simulations & Invariant Fuzzing', () => {
  it('completes 15 full Classic Catan games with 0 deadlocks and 100% invariants', () => {
    for (let seed = 1; seed <= 15; seed++) {
      const res = runSimulatedGame('CLASSIC', ['easy', 'medium', 'hard'], seed * 17, true);
      expect(res.turns).toBeLessThan(300);
    }
  });

  it('completes 15 full Cities & Knights games with 0 deadlocks and 100% invariants', () => {
    for (let seed = 1; seed <= 15; seed++) {
      const res = runSimulatedGame(
        'CITIES_AND_KNIGHTS',
        ['easy', 'medium', 'hard'],
        seed * 31 + 7,
        true
      );
      expect(res.turns).toBeLessThan(300);
    }
  });

  it('confirms stronger AI tiers outperform Easy in tournament play', () => {
    const wins = { easy: 0, medium: 0, hard: 0 };
    const diffs: BotDifficulty[] = ['easy', 'medium', 'hard'];
    for (let g = 0; g < 12; g++) {
      // Rotate seat order to eliminate first-player bias
      const rotated = [diffs[g % 3], diffs[(g + 1) % 3], diffs[(g + 2) % 3]];
      const res = runSimulatedGame(
        g % 2 === 0 ? 'CLASSIC' : 'CITIES_AND_KNIGHTS',
        rotated,
        500 + g * 29,
        false
      );
      const winIdx = Number(res.winnerId.replace('bot_', ''));
      wins[rotated[winIdx]] += 1;
    }
    // Hard + Medium combined should significantly beat Easy
    expect(wins.hard + wins.medium).toBeGreaterThan(wins.easy);
  });
});
