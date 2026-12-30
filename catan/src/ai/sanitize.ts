import { emptyCommodityMap, emptyResourceMap } from '../engine/constants';
import { getTotalHandCards } from '../engine/helpers';
import type { GameState } from '../engine/types';

export interface PlayerViewState {
  state: GameState;
  viewerId: string;
  opponentHandCounts: Record<string, number>;
  opponentDevCounts: Record<string, number>;
  opponentProgressCounts: Record<string, number>;
}

/**
 * Strict Information Boundary: strips all hidden information belonging to opponents
 * and hidden decks/RNG before handing state to any BotAgent or Web Worker.
 */
export function sanitizeStateForPlayer(state: GameState, viewerId: string): PlayerViewState {
  const opponentHandCounts: Record<string, number> = {};
  const opponentDevCounts: Record<string, number> = {};
  const opponentProgressCounts: Record<string, number> = {};

  const players = state.players.map((p) => {
    if (p.id === viewerId) return p;
    opponentHandCounts[p.id] = getTotalHandCards(p);
    opponentDevCounts[p.id] = p.classicDevCards.length;
    opponentProgressCounts[p.id] = p.progressCards.length;
    return {
      ...p,
      resources: emptyResourceMap(),
      commodities: emptyCommodityMap(),
      classicDevCards: [],
      progressCards: [],
    };
  });

  const copy: GameState = {
    ...state,
    seed: 0,
    rngState: 0,
    classicDevDeck: state.classicDevDeck.map(() => 'knight'),
    progressDecks: {
      trade: state.progressDecks.trade.map(() => 'merchant'),
      politics: state.progressDecks.politics.map(() => 'spy'),
      science: state.progressDecks.science.map(() => 'crane'),
    },
    players,
  };

  return {
    state: copy,
    viewerId,
    opponentHandCounts,
    opponentDevCounts,
    opponentProgressCounts,
  };
}
