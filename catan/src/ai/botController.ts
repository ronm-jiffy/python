import { getLegalActions } from '../engine/legalActions';
import type { BotDifficulty, GameAction, GameState } from '../engine/types';
import { chooseBotAction } from './bots';
import { sanitizeStateForPlayer } from './sanitize';
import type { BotWorkerRequest, BotWorkerResponse } from './worker';

const WATCHDOG_TIMEOUT_MS = 850;

/**
 * Manages a persistent Web Worker for bot computations with:
 * - Strict Information Boundary (sanitizeStateForPlayer)
 * - Race-Condition Guard ({ gameId, actionSeq })
 * - Hard 850ms Watchdog Timeout with immediate legal fallback
 */
export class BotWorkerController {
  private worker: Worker | null = null;

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (!this.worker) {
      try {
        this.worker = new Worker(new URL('./worker.ts', import.meta.url), {
          type: 'module',
        });
      } catch {
        this.worker = null;
      }
    }
    return this.worker;
  }

  public computeMove(
    state: GameState,
    botId: string,
    difficulty: BotDifficulty
  ): Promise<{ gameId: string; actionSeq: number; action: GameAction }> {
    const view = sanitizeStateForPlayer(state, botId);
    const { gameId, actionSeq } = state;
    const budgetMs = difficulty === 'hard' ? 500 : 120;

    const worker = this.ensureWorker();
    if (!worker) {
      // Fallback synchronous execution (e.g. non-worker environments)
      const action = this.safeFallback(view, state, botId, difficulty);
      return Promise.resolve({ gameId, actionSeq, action });
    }

    return new Promise((resolve) => {
      let settled = false;

      const finish = (action: GameAction) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
        resolve({ gameId, actionSeq, action });
      };

      const onMessage = (ev: MessageEvent<BotWorkerResponse>) => {
        const data = ev.data;
        if (data.gameId !== gameId || data.actionSeq !== actionSeq) return;
        if (data.action) {
          finish(data.action);
        } else {
          finish(this.safeFallback(view, state, botId, difficulty));
        }
      };

      const onError = () => {
        finish(this.safeFallback(view, state, botId, difficulty));
      };

      const timer = setTimeout(() => {
        // Hard watchdog expired -> terminate sluggish worker & fallback immediately!
        this.terminate();
        finish(this.safeFallback(view, state, botId, difficulty));
      }, WATCHDOG_TIMEOUT_MS);

      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);

      const req: BotWorkerRequest = { gameId, actionSeq, view, difficulty, budgetMs };
      worker.postMessage(req);
    });
  }

  private safeFallback(
    view: ReturnType<typeof sanitizeStateForPlayer>,
    realState: GameState,
    botId: string,
    difficulty: BotDifficulty
  ): GameAction {
    try {
      return chooseBotAction(view, difficulty === 'hard' ? 'medium' : difficulty, 100);
    } catch {
      const legal = getLegalActions(realState, botId);
      if (legal.length === 0) {
        throw new Error(`No legal fallback action for bot ${botId}`);
      }
      return legal[0];
    }
  }

  public terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }
}
