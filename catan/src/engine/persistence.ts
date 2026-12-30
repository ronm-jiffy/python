import { SCHEMA_VERSION } from './constants';
import type { BotDifficulty, GameMode, GameState } from './types';

const SAVE_KEY = 'catan_ck_autosave_v1';
const STATS_KEY = 'catan_ck_stats_v1';
const SETTINGS_KEY = 'catan_ck_settings_v1';

export interface SavedGameEnvelope {
  schemaVersion: number;
  savedAt: string;
  state: GameState;
}

export interface PlayerStatsRecord {
  gamesPlayed: number;
  wins: number;
  byMode: Record<GameMode, { played: number; wins: number }>;
  byDifficulty: Record<BotDifficulty, { played: number; wins: number }>;
}

export interface UserSettings {
  language: 'he' | 'en';
  soundEnabled: boolean;
  botSpeed: 'slow' | 'normal' | 'fast';
  highlightLegal: boolean;
  keepScreenAwake: boolean;
}

export const DEFAULT_SETTINGS: UserSettings = {
  language: 'he',
  soundEnabled: true,
  botSpeed: 'normal',
  highlightLegal: true,
  keepScreenAwake: false,
};

export function emptyStats(): PlayerStatsRecord {
  return {
    gamesPlayed: 0,
    wins: 0,
    byMode: {
      CLASSIC: { played: 0, wins: 0 },
      CITIES_AND_KNIGHTS: { played: 0, wins: 0 },
    },
    byDifficulty: {
      easy: { played: 0, wins: 0 },
      medium: { played: 0, wins: 0 },
      hard: { played: 0, wins: 0 },
    },
  };
}

export function validateSavedEnvelope(raw: unknown): SavedGameEnvelope | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION) return null;
  const st = obj.state as GameState | undefined;
  if (!st || typeof st !== 'object') return null;
  if (!st.board || !Array.isArray(st.players) || st.players.length < 3) return null;
  if (!st.board.hexOrder || st.board.hexOrder.length !== 19) return null;
  return obj as unknown as SavedGameEnvelope;
}

export function saveGameToStorage(state: GameState): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const envelope: SavedGameEnvelope = {
      schemaVersion: SCHEMA_VERSION,
      savedAt: new Date().toISOString(),
      state,
    };
    localStorage.setItem(SAVE_KEY, JSON.stringify(envelope));
  } catch {
    // Ignore quota errors cleanly
  }
}

export function loadGameFromStorage(): SavedGameEnvelope | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const text = localStorage.getItem(SAVE_KEY);
    if (!text) return null;
    const parsed = JSON.parse(text);
    const valid = validateSavedEnvelope(parsed);
    if (!valid) {
      localStorage.removeItem(SAVE_KEY);
      return null;
    }
    return valid;
  } catch {
    try {
      localStorage.removeItem(SAVE_KEY);
    } catch {
      // ignore
    }
    return null;
  }
}

export function clearSavedGame(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(SAVE_KEY);
  } catch {
    // ignore
  }
}

export function exportSaveJson(state: GameState): string {
  const envelope: SavedGameEnvelope = {
    schemaVersion: SCHEMA_VERSION,
    savedAt: new Date().toISOString(),
    state,
  };
  return JSON.stringify(envelope, null, 2);
}

export function importSaveJson(jsonText: string): GameState | null {
  try {
    const parsed = JSON.parse(jsonText);
    const valid = validateSavedEnvelope(parsed);
    return valid ? valid.state : null;
  } catch {
    return null;
  }
}

export function loadStats(): PlayerStatsRecord {
  try {
    if (typeof localStorage === 'undefined') return emptyStats();
    const text = localStorage.getItem(STATS_KEY);
    if (!text) return emptyStats();
    const parsed = JSON.parse(text);
    return { ...emptyStats(), ...parsed };
  } catch {
    return emptyStats();
  }
}

export function recordGameOutcome(
  mode: GameMode,
  highestBotDifficulty: BotDifficulty,
  humanWon: boolean
): PlayerStatsRecord {
  const stats = loadStats();
  stats.gamesPlayed += 1;
  if (humanWon) stats.wins += 1;
  stats.byMode[mode].played += 1;
  if (humanWon) stats.byMode[mode].wins += 1;
  stats.byDifficulty[highestBotDifficulty].played += 1;
  if (humanWon) stats.byDifficulty[highestBotDifficulty].wins += 1;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STATS_KEY, JSON.stringify(stats));
    }
  } catch {
    // ignore
  }
  return stats;
}

export function loadSettings(): UserSettings {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_SETTINGS;
    const text = localStorage.getItem(SETTINGS_KEY);
    if (!text) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...JSON.parse(text) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: UserSettings): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    }
  } catch {
    // ignore
  }
}
