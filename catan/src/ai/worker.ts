import type { BotDifficulty, GameAction } from '../engine/types';
import { chooseBotAction } from './bots';
import type { PlayerViewState } from './sanitize';

export interface BotWorkerRequest {
  gameId: string;
  actionSeq: number;
  view: PlayerViewState;
  difficulty: BotDifficulty;
  budgetMs: number;
}

export interface BotWorkerResponse {
  gameId: string;
  actionSeq: number;
  action?: GameAction;
  error?: string;
}

self.onmessage = (e: MessageEvent<BotWorkerRequest>) => {
  const { gameId, actionSeq, view, difficulty, budgetMs } = e.data;
  try {
    const action = chooseBotAction(view, difficulty, budgetMs);
    const resp: BotWorkerResponse = { gameId, actionSeq, action };
    self.postMessage(resp);
  } catch (err) {
    const resp: BotWorkerResponse = {
      gameId,
      actionSeq,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(resp);
  }
};
