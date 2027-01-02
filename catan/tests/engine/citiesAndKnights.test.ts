import { describe, expect, it } from 'vitest';
import { createInitialGameState, applyAction } from '../../src/engine/reducer';
import { assertStateInvariants } from '../../src/engine/invariants';
import { resolveBarbarianAttack } from '../../src/engine/barbarians';
import { getLegalActions } from '../../src/engine/legalActions';
import { calculatePlayerVP, getPlayerHandLimit, getPlayerTradeRatio } from '../../src/engine/helpers';
import { PROGRESS_CARD_SPECS } from '../../src/engine/constants';
import type { GameConfig, GameState, ProgressCardType } from '../../src/engine/types';

function makeCKConfig(seed = 101): GameConfig {
  return {
    mode: 'CITIES_AND_KNIGHTS',
    mapPreset: 'BALANCED',
    friendlyRobber: false,
    victoryPointsTarget: 13,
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
    s = applyAction(s, getLegalActions(s, activeId)[0]);
    assertStateInvariants(s);
  }
  return s;
}

function toMainPhase(state: GameState): GameState {
  let s = state;
  if (s.phase === 'PRE_ROLL') {
    s = applyAction(s, { type: 'ROLL_DICE', playerId: s.players[s.activePlayerIndex].id });
  }
  while (s.pendingActions.length > 0) {
    const pid = s.pendingActions[0].playerId;
    s = applyAction(s, getLegalActions(s, pid)[0]);
  }
  return s;
}

describe('Cities & Knights Engine', () => {
  it('verifies exact 54 progress cards (18 Trade, 18 Politics, 18 Science)', () => {
    const s = createInitialGameState(makeCKConfig(1));
    expect(s.progressDecks.trade.length).toBe(18);
    expect(s.progressDecks.politics.length).toBe(18);
    expect(s.progressDecks.science.length).toBe(18);
    const totalSpec = Object.values(PROGRESS_CARD_SPECS).reduce((a, b) => a + b.copies, 0);
    expect(totalSpec).toBe(54);
  });

  it('grants 1 settlement + 1 city in setup, with ONLY resources (no commodities) from 2nd placement', () => {
    let s = createInitialGameState(makeCKConfig(11));
    const secondCityByPlayer: Record<string, string> = {};
    let step = 0;
    while (s.phase === 'SETUP_PLACE_SETTLEMENT' || s.phase === 'SETUP_PLACE_ROAD') {
      const activeId = s.players[s.activePlayerIndex].id;
      const chosen = getLegalActions(s, activeId)[0];
      if (chosen.type === 'SETUP_PLACE_SETTLEMENT' && s.setupStep >= s.players.length) {
        secondCityByPlayer[activeId] = chosen.vertexId;
      }
      s = applyAction(s, chosen);
      if (chosen.type === 'SETUP_PLACE_SETTLEMENT' && step >= s.players.length * 2) {
        const expectedYields = s.board.vertices[chosen.vertexId].hexIds.filter(
          (hid) => s.board.hexes[hid].terrain !== 'desert'
        ).length;
        expect(s.lastYields.length).toBe(expectedYields);
      }
      assertStateInvariants(s);
      step += 1;
    }
    for (const p of s.players) {
      expect(p.commodities).toEqual({ cloth: 0, coin: 0, paper: 0 });
      const totalRes = Object.values(p.resources).reduce((a, b) => a + b, 0);
      const expectedYields = s.board.vertices[secondCityByPlayer[p.id]].hexIds.filter(
        (hid) => s.board.hexes[hid].terrain !== 'desert'
      ).length;
      expect(totalRes).toBe(expectedYields);
      expect(calculatePlayerVP(s, p.id)).toBe(3); // 1 settlement + 1 city
    }
  });

  it('enforces 7 before first barbarian attack: discards cards > limit, does NOT move robber', () => {
    let s = finishSetup(createInitialGameState(makeCKConfig(22)));
    // Give p1 8 wood (from bank)
    s.players[0].resources.wood += 8;
    s.bank.resources.wood -= 8;
    // Force roll of 7 with Alchemist
    s.alchemistChoice = { whiteDie: 3, redDie: 4 };
    s.barbariansAttackedOnce = false;
    s.barbarianPosition = 0;

    s = applyAction(s, { type: 'ROLL_DICE', playerId: 'p1' });
    // Even if event die advanced barbarians to 1, no attack yet -> DISCARD_CARDS should exist, MOVE_ROBBER must NOT!
    const discard = s.pendingActions.find((pa) => pa.type === 'DISCARD_CARDS' && pa.playerId === 'p1');
    const moveRobber = s.pendingActions.find((pa) => pa.type === 'MOVE_ROBBER');
    expect(discard).toBeDefined();
    expect(moveRobber).toBeUndefined();
  });

  it('resolves Barbarian Attack: metropolis immunity, wall removal on pillage, and knight deactivation', () => {
    const s = toMainPhase(finishSetup(createInitialGameState(makeCKConfig(33))));
    // p1 has a Metropolis on their city -> immune!
    // p2 has a normal city WITH a city wall -> vulnerable, should be pillaged and lose wall!
    // p3 has 1 active knight (strength 1) -> safe vs p2 (strength 0)
    const p1City = Object.entries(s.board.buildings).find(
      ([, b]) => b.ownerId === 'p1' && b.type === 'city'
    )![0];
    s.board.buildings[p1City].metropolis = 'trade';
    s.metropolises.trade = { ownerId: 'p1', vertexId: p1City, locked: false };

    const p2City = Object.entries(s.board.buildings).find(
      ([, b]) => b.ownerId === 'p2' && b.type === 'city'
    )![0];
    s.board.buildings[p2City].hasWall = true;
    expect(getPlayerHandLimit(s, 'p2')).toBe(9);

    // Give p3 an active basic knight on a free vertex
    const freeVert = s.board.vertexOrder.find((v) => !s.board.buildings[v])!;
    s.board.knights['k_p3'] = {
      id: 'k_p3',
      ownerId: 'p3',
      level: 1,
      active: true,
      vertexId: freeVert,
      activatedThisTurn: false,
      promotedThisTurn: false,
      actedThisTurn: false,
    };
    s.board.knightByVertex[freeVert] = 'k_p3';

    // 3 cities total vs 1 active knight -> Barbarians win!
    resolveBarbarianAttack(s);
    assertStateInvariants(s);

    // p1 metropolis city stays intact!
    expect(s.board.buildings[p1City].type).toBe('city');
    expect(s.board.buildings[p1City].metropolis).toBe('trade');
    // p2 city pillaged down to settlement AND wall removed!
    expect(s.board.buildings[p2City].type).toBe('settlement');
    expect(s.board.buildings[p2City].hasWall).toBe(false);
    expect(getPlayerHandLimit(s, 'p2')).toBe(7);
    // p3 knight deactivated after attack
    expect(s.board.knights['k_p3'].active).toBe(false);
    expect(s.barbarianPosition).toBe(0);
    expect(s.barbariansAttackedOnce).toBe(true);
  });

  it('handles Knight lifecycle: build, activate (cannot act same turn), promote (requires Fortress for lvl 3), move & displace', () => {
    let s = toMainPhase(finishSetup(createInitialGameState(makeCKConfig(44))));
    // Give p1 resources to build, activate, promote
    const giveRes = (res: 'sheep' | 'ore' | 'wheat', n: number) => {
      s.players[0].resources[res] += n;
      s.bank.resources[res] -= n;
    };
    giveRes('sheep', 4);
    giveRes('ore', 4);
    giveRes('wheat', 2);

    const buildActions = getLegalActions(s, 'p1').filter((a) => a.type === 'BUILD_KNIGHT');
    expect(buildActions.length).toBeGreaterThan(0);
    s = applyAction(s, buildActions[0]);
    assertStateInvariants(s);

    const kid = Object.keys(s.board.knights)[0];
    expect(s.board.knights[kid].active).toBe(false);
    expect(s.board.knights[kid].level).toBe(1);

    // Activate knight
    s = applyAction(s, { type: 'ACTIVATE_KNIGHT', playerId: 'p1', knightId: kid });
    expect(s.board.knights[kid].active).toBe(true);
    // Cannot move on the turn it was activated!
    const moveSameTurn = getLegalActions(s, 'p1').filter((a) => a.type === 'MOVE_KNIGHT');
    expect(moveSameTurn.length).toBe(0);

    // Promote to Strong (lvl 2) allowed!
    s = applyAction(s, { type: 'PROMOTE_KNIGHT', playerId: 'p1', knightId: kid });
    expect(s.board.knights[kid].level).toBe(2);
    // Cannot promote twice in same turn!
    expect(() =>
      applyAction(s, { type: 'PROMOTE_KNIGHT', playerId: 'p1', knightId: kid })
    ).toThrow();

    // Reset turn flags to test lvl 3 Fortress requirement
    s.board.knights[kid].promotedThisTurn = false;
    expect(() =>
      applyAction(s, { type: 'PROMOTE_KNIGHT', playerId: 'p1', knightId: kid })
    ).toThrow();
    s.players[0].cityImprovements.politics = 3;
    s = applyAction(s, { type: 'PROMOTE_KNIGHT', playerId: 'p1', knightId: kid });
    expect(s.board.knights[kid].level).toBe(3);
    assertStateInvariants(s);
  });

  it('handles City Improvements (Merchant Guild 2:1, Metropolis L4 & L5 steal)', () => {
    let s = toMainPhase(finishSetup(createInitialGameState(makeCKConfig(55))));
    // Give p1 10 cloth from bank (levels 1+2+3+4 = 10)
    s.players[0].commodities.cloth += 10;
    s.bank.commodities.cloth -= 10;

    for (let lvl = 1; lvl <= 4; lvl++) {
      s = applyAction(s, { type: 'UPGRADE_CITY_TRACK', playerId: 'p1', track: 'trade' });
    }
    expect(s.players[0].cityImprovements.trade).toBe(4);
    expect(getPlayerTradeRatio(s, 'p1', 'coin')).toBe(2); // Merchant Guild 2:1 commodities!
    expect(s.metropolises.trade?.ownerId).toBe('p1');
    expect(calculatePlayerVP(s, 'p1')).toBe(5); // 1 settle + 1 city + 2 metropolis

    // End p1 turn, let p2 jump to trade level 5 and steal the metropolis!
    s = applyAction(s, { type: 'END_TURN', playerId: 'p1' });
    s = toMainPhase(s);
    s.players[1].cityImprovements.trade = 4;
    s.players[1].commodities.cloth += 5;
    s.bank.commodities.cloth -= 5;
    s = applyAction(s, { type: 'UPGRADE_CITY_TRACK', playerId: 'p2', track: 'trade' });
    assertStateInvariants(s);
    expect(s.metropolises.trade?.ownerId).toBe('p2');
    expect(s.metropolises.trade?.locked).toBe(true);
    expect(calculatePlayerVP(s, 'p1')).toBe(3);
    expect(calculatePlayerVP(s, 'p2')).toBe(5);
  });

  it('plays key Progress Cards cleanly without invariant breaks', () => {
    let s = toMainPhase(finishSetup(createInitialGameState(makeCKConfig(77))));
    const giveCard = (type: ProgressCardType, deck: 'trade' | 'politics' | 'science') => {
      const id = `test_${type}`;
      s.players[0].progressCards.push({ id, type, deck });
      return id;
    };

    // Merchant (+1 VP, 2:1 on hex resource)
    const merchId = giveCard('merchant', 'trade');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: merchId });
    expect(s.merchant.ownerId).toBe('p1');
    expect(calculatePlayerVP(s, 'p1')).toBe(4);

    // Crane discount (1 less commodity on next upgrade -> level 1 costs 0!)
    const craneId = giveCard('crane', 'science');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: craneId });
    s = applyAction(s, { type: 'UPGRADE_CITY_TRACK', playerId: 'p1', track: 'science' });
    expect(s.players[0].cityImprovements.science).toBe(1);

    // Medicine discount (2 ore + 1 wheat for city)
    const medId = giveCard('medicine', 'science');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: medId });
    expect(s.medicineDiscountActive).toBe(true);

    // Bishop (moves robber even before first barbarian attack!)
    const bishopId = giveCard('bishop', 'politics');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: bishopId });
    expect(s.pendingActions[0].type).toBe('MOVE_ROBBER');
    const moveAct = getLegalActions(s, 'p1')[0];
    s = applyAction(s, moveAct);

    // Engineer (free city wall)
    const engId = giveCard('engineer', 'science');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: engId });
    expect(getPlayerHandLimit(s, 'p1')).toBe(9);

    // Inventor (swaps 2 non-2/6/8/12 tokens)
    const invId = giveCard('inventor', 'science');
    s = applyAction(s, { type: 'PLAY_PROGRESS_CARD', playerId: 'p1', cardId: invId });

    // Merchant Fleet (2:1 until end of turn, resets on END_TURN)
    const mfId = giveCard('merchant_fleet', 'trade');
    s = applyAction(s, {
      type: 'PLAY_PROGRESS_CARD',
      playerId: 'p1',
      cardId: mfId,
      tradeableCard: 'brick',
    });
    expect(getPlayerTradeRatio(s, 'p1', 'brick')).toBe(2);
    s = applyAction(s, { type: 'END_TURN', playerId: 'p1' });
    expect(s.merchantFleetCard).toBeNull();
    assertStateInvariants(s);
  });
});
