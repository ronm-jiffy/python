import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearSavedGame,
  exportSaveJson,
  importSaveJson,
  loadGameFromStorage,
  loadSettings,
  loadStats,
  recordGameOutcome,
  saveGameToStorage,
  saveSettings,
  type PlayerStatsRecord,
  type SavedGameEnvelope,
  type UserSettings,
} from './engine/persistence';
import { applyAction, createInitialGameState } from './engine/reducer';
import type { BotDifficulty, GameAction, GameConfig, GameState } from './engine/types';
import { preloadGameAssets } from './ui/assets';
import { playSfx, setSoundEnabled } from './ui/audio/sfx';
import { RulesModal } from './ui/components/RulesModal';
import { SettingsModal, StatsModal } from './ui/components/SettingsAndStatsModals';
import { GameScreen } from './ui/screens/GameScreen';
import { HomeScreen } from './ui/screens/HomeScreen';
import { SetupLobby } from './ui/screens/SetupLobby';
import { VictoryScreen } from './ui/screens/VictoryScreen';

type Screen = 'HOME' | 'SETUP' | 'GAME' | 'VICTORY';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export const App: React.FC = () => {
  const [assetsReady, setAssetsReady] = useState(false);
  const [screen, setScreen] = useState<Screen>('HOME');
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings());
  const [stats, setStats] = useState<PlayerStatsRecord>(() => loadStats());
  const [savedGame, setSavedGame] = useState<SavedGameEnvelope | null>(() =>
    loadGameFromStorage()
  );

  const [gameState, setGameState] = useState<GameState | null>(null);
  const [undoStack, setUndoStack] = useState<GameState[]>([]);
  const [lastConfig, setLastConfig] = useState<GameConfig | null>(null);

  const [showRules, setShowRules] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showStats, setShowStats] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  const recordedVictoryGameIdRef = useRef<string | null>(null);

  // Preload sprites & register Service Worker
  useEffect(() => {
    preloadGameAssets().finally(() => setAssetsReady(true));

    if ('serviceWorker' in navigator && import.meta.env.PROD) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    return () => window.removeEventListener('beforeinstallprompt', onBeforeInstall);
  }, []);

  // Sync HTML lang & dir (RTL / LTR) and sound state
  useEffect(() => {
    document.documentElement.lang = settings.language;
    document.documentElement.dir = settings.language === 'he' ? 'rtl' : 'ltr';
    setSoundEnabled(settings.soundEnabled);
  }, [settings.language, settings.soundEnabled]);

  // Screen Wake Lock API when enabled during active game
  useEffect(() => {
    if (!settings.keepScreenAwake || screen !== 'GAME') return;
    let lock: { release: () => Promise<void> } | null = null;
    const nav = navigator as unknown as {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    nav.wakeLock
      ?.request('screen')
      .then((wl) => {
        lock = wl;
      })
      .catch(() => {});
    return () => {
      lock?.release().catch(() => {});
    };
  }, [settings.keepScreenAwake, screen]);

  // Gentle beforeunload guard while playing
  useEffect(() => {
    if (screen !== 'GAME') return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [screen]);

  const updateSettings = useCallback((patch: Partial<UserSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const startNewGame = useCallback((config: GameConfig) => {
    const initial = createInitialGameState(config);
    setLastConfig(config);
    setGameState(initial);
    setUndoStack([]);
    saveGameToStorage(initial);
    setSavedGame(loadGameFromStorage());
    setScreen('GAME');
  }, []);

  const handleDispatch = useCallback((action: GameAction, clearUndo = false) => {
    setGameState((prev) => {
      if (!prev) return prev;
      try {
        const next = applyAction(prev, action);

        // Trigger contextual SFX
        if (next.phase === 'GAME_OVER' && prev.phase !== 'GAME_OVER') {
          playSfx('victory');
        } else if (next.barbarianPosition > prev.barbarianPosition) {
          playSfx('barbarianMove');
        } else if (prev.barbarianPosition === 6 && next.barbarianPosition === 0 && next.barbariansAttackedOnce) {
          playSfx('barbarianAttack');
        } else if (
          next.lastYields.length > 0 &&
          (action.type === 'ROLL_DICE' || action.type === 'SETUP_PLACE_SETTLEMENT')
        ) {
          playSfx('yield');
        }

        if (clearUndo) {
          setUndoStack([]);
        } else {
          setUndoStack((st) => [...st.slice(-15), prev]);
        }

        if (next.phase === 'GAME_OVER') {
          clearSavedGame();
          setSavedGame(null);
          if (recordedVictoryGameIdRef.current !== next.gameId) {
            recordedVictoryGameIdRef.current = next.gameId;
            const winner = next.players.find((p) => p.id === next.winnerId);
            const humanWon = Boolean(winner && !winner.isBot);
            const botDiffs = next.players
              .filter((p) => p.isBot)
              .map((p) => p.difficulty ?? 'medium');
            const highestDiff: BotDifficulty = botDiffs.includes('hard')
              ? 'hard'
              : botDiffs.includes('medium')
                ? 'medium'
                : 'easy';
            setStats(recordGameOutcome(next.config.mode, highestDiff, humanWon));
          }
          setScreen('VICTORY');
        } else {
          saveGameToStorage(next);
        }

        return next;
      } catch (err) {
        console.warn('Ignored illegal action:', action, err);
        return prev;
      }
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const prev = stack[stack.length - 1];
      setGameState(prev);
      saveGameToStorage(prev);
      return stack.slice(0, -1);
    });
  }, []);

  const handleExportSave = () => {
    if (!gameState) return;
    const json = exportSaveJson(gameState);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `catan-save-turn-${gameState.turnNumber}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSave = (jsonText: string): boolean => {
    const loaded = importSaveJson(jsonText);
    if (!loaded) return false;
    setGameState(loaded);
    setUndoStack([]);
    setLastConfig(loaded.config);
    saveGameToStorage(loaded);
    setSavedGame(loadGameFromStorage());
    setScreen(loaded.phase === 'GAME_OVER' ? 'VICTORY' : 'GAME');
    return true;
  };

  const handleExitToMenu = () => {
    if (gameState && gameState.phase !== 'GAME_OVER') {
      saveGameToStorage(gameState);
      setSavedGame(loadGameFromStorage());
    }
    setScreen('HOME');
  };

  const handleInstallPwa = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    setInstallPrompt(null);
  };

  if (!assetsReady) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center bg-[#143a52] text-amber-100">
        <div className="h-12 w-12 animate-spin rounded-full border-4 border-amber-400/30 border-t-amber-400" />
        <p className="mt-3 font-display text-sm font-bold tracking-wider">Loading Catan...</p>
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-hidden">
      {screen === 'HOME' && (
        <HomeScreen
          lang={settings.language}
          soundEnabled={settings.soundEnabled}
          savedGame={savedGame}
          canInstallPwa={Boolean(installPrompt)}
          onToggleLang={() =>
            updateSettings({ language: settings.language === 'he' ? 'en' : 'he' })
          }
          onToggleSound={() => updateSettings({ soundEnabled: !settings.soundEnabled })}
          onContinueGame={() => {
            if (!savedGame) return;
            setGameState(savedGame.state);
            setLastConfig(savedGame.state.config);
            setUndoStack([]);
            setScreen('GAME');
          }}
          onDeleteSave={() => {
            clearSavedGame();
            setSavedGame(null);
          }}
          onNewGame={() => setScreen('SETUP')}
          onOpenRules={() => setShowRules(true)}
          onOpenStats={() => setShowStats(true)}
          onOpenSettings={() => setShowSettings(true)}
          onInstallPwa={handleInstallPwa}
        />
      )}

      {screen === 'SETUP' && (
        <SetupLobby
          lang={settings.language}
          botSpeed={settings.botSpeed}
          onChangeBotSpeed={(sp) => updateSettings({ botSpeed: sp })}
          onBack={() => setScreen('HOME')}
          onStartGame={startNewGame}
        />
      )}

      {screen === 'GAME' && gameState && (
        <GameScreen
          state={gameState}
          lang={settings.language}
          botSpeed={settings.botSpeed}
          highlightLegal={settings.highlightLegal}
          canUndo={undoStack.length > 0}
          onDispatch={handleDispatch}
          onUndo={handleUndo}
          onOpenRules={() => setShowRules(true)}
          onOpenSettings={() => setShowSettings(true)}
          onExitToMenu={handleExitToMenu}
        />
      )}

      {screen === 'VICTORY' && gameState && (
        <VictoryScreen
          state={gameState}
          lang={settings.language}
          onPlayAgain={() => {
            const cfg = lastConfig ?? gameState.config;
            startNewGame({ ...cfg, seed: Math.floor(Math.random() * 1_000_000_000) + 1 });
          }}
          onMainMenu={() => setScreen('HOME')}
        />
      )}

      {showRules && (
        <RulesModal
          lang={settings.language}
          mode={gameState?.config.mode ?? 'CITIES_AND_KNIGHTS'}
          onClose={() => setShowRules(false)}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          activeGameState={gameState}
          onUpdateSettings={updateSettings}
          onExportSave={handleExportSave}
          onImportSave={handleImportSave}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showStats && (
        <StatsModal
          stats={stats}
          lang={settings.language}
          onClose={() => setShowStats(false)}
        />
      )}
    </div>
  );
};
