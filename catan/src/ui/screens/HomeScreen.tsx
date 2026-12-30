import React, { useState } from 'react';
import {
  BookOpen,
  BarChart3,
  Download,
  Play,
  RotateCcw,
  Settings,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { SavedGameEnvelope } from '../../engine/persistence';
import { calculatePlayerVP } from '../../engine/helpers';
import { SPECIAL_ASSETS } from '../assets';
import { TRANSLATIONS, type Lang } from '../i18n/translations';

interface HomeScreenProps {
  lang: Lang;
  soundEnabled: boolean;
  savedGame: SavedGameEnvelope | null;
  canInstallPwa: boolean;
  onToggleLang: () => void;
  onToggleSound: () => void;
  onContinueGame: () => void;
  onDeleteSave: () => void;
  onNewGame: () => void;
  onOpenRules: () => void;
  onOpenStats: () => void;
  onOpenSettings: () => void;
  onInstallPwa: () => void;
}

export const HomeScreen: React.FC<HomeScreenProps> = ({
  lang,
  soundEnabled,
  savedGame,
  canInstallPwa,
  onToggleLang,
  onToggleSound,
  onContinueGame,
  onDeleteSave,
  onNewGame,
  onOpenRules,
  onOpenStats,
  onOpenSettings,
  onInstallPwa,
}) => {
  const t = TRANSLATIONS[lang];
  const [confirmDelete, setConfirmDelete] = useState(false);

  const savedSummary = savedGame
    ? (() => {
        const st = savedGame.state;
        const human = st.players.find((p) => !p.isBot) ?? st.players[0];
        const vp = calculatePlayerVP(st, human.id, true);
        return `${t.modes[st.config.mode]} • ${t.turn} ${st.turnNumber} • ${vp} ${t.vp}`;
      })()
    : null;

  return (
    <div className="relative flex h-full w-full flex-col justify-between overflow-hidden bg-[#143a52]">
      {/* Illustrated Hero Background */}
      <img
        src={SPECIAL_ASSETS.heroBg}
        alt=""
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center"
      />
      {/* Subtle scrim over upper-center sky/sea for razor-sharp contrast */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-slate-950/55 via-slate-950/25 to-slate-950/65" />

      {/* Top Utility Strip */}
      <header className="safe-top relative z-10 flex items-center justify-end gap-2 px-4 pt-3">
        <button
          onClick={onToggleLang}
          className="rounded-full border border-amber-200/35 bg-slate-950/55 px-3 py-1.5 text-xs font-bold text-amber-100 backdrop-blur-md transition hover:bg-slate-900/75 active:scale-95"
        >
          {lang === 'he' ? 'EN' : 'עב'}
        </button>
        <button
          onClick={onToggleSound}
          aria-label={t.sound}
          className="flex h-9 w-9 items-center justify-center rounded-full border border-amber-200/35 bg-slate-950/55 text-amber-100 backdrop-blur-md transition hover:bg-slate-900/75 active:scale-95"
        >
          {soundEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4 text-rose-300" />}
        </button>
      </header>

      {/* Center Logo & Parchment/Glass Menu Card */}
      <main className="relative z-10 mx-auto flex w-full max-w-md flex-col items-center px-4">
        {/* Hexagon Crest + Title */}
        <div className="mb-5 flex flex-col items-center text-center">
          <div className="mb-2 flex h-14 w-14 items-center justify-center rounded-2xl border-2 border-amber-300/70 bg-gradient-to-br from-amber-500/90 to-amber-800/90 shadow-lg shadow-amber-950/50">
            <svg viewBox="0 0 64 64" className="h-10 w-10">
              <polygon
                points="32,4 56,18 56,46 32,60 8,46 8,18"
                fill="#fef3c7"
                stroke="#78350f"
                strokeWidth="3.5"
              />
              <path
                d="M20 44 V26 L26 20 L32 26 L38 20 L44 26 V44 Z"
                fill="#b91c1c"
                stroke="#451a03"
                strokeWidth="2.5"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h1 className="font-display text-3xl font-extrabold tracking-wide text-amber-50 drop-shadow-[0_3px_8px_rgba(0,0,0,0.75)] sm:text-4xl">
            {t.appTitle}
          </h1>
          <p className="mt-1 rounded-full bg-slate-950/45 px-3 py-0.5 text-xs font-semibold tracking-wider text-amber-200 backdrop-blur-sm">
            {t.appSubtitle}
          </p>
        </div>

        {/* Main Menu Card */}
        <div className="w-full rounded-2xl border border-amber-200/35 bg-[#fdf6e7]/92 p-4 text-stone-900 shadow-2xl shadow-slate-950/60 backdrop-blur-md">
          <div className="flex flex-col gap-2.5">
            {savedGame && savedSummary && (
              <div className="flex items-stretch gap-2">
                <button
                  onClick={onContinueGame}
                  className="flex flex-1 flex-col items-start rounded-xl border-2 border-emerald-700/40 bg-emerald-50/90 px-4 py-2.5 text-start transition hover:bg-emerald-100 active:scale-[0.99]"
                >
                  <span className="flex items-center gap-2 text-base font-bold text-emerald-900">
                    <RotateCcw className="h-4 w-4" />
                    {t.continueGame}
                  </span>
                  <span className="mt-0.5 text-xs font-medium text-emerald-800/85">
                    {savedSummary}
                  </span>
                </button>
                {confirmDelete ? (
                  <button
                    onClick={() => {
                      onDeleteSave();
                      setConfirmDelete(false);
                    }}
                    className="flex items-center justify-center rounded-xl bg-rose-600 px-3 text-xs font-bold text-white transition hover:bg-rose-700"
                  >
                    {t.confirm}
                  </button>
                ) : (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    title={t.deleteSaveConfirm}
                    className="flex w-11 items-center justify-center rounded-xl border border-rose-300 bg-rose-50 text-rose-700 transition hover:bg-rose-100"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                )}
              </div>
            )}

            <button
              onClick={onNewGame}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-amber-500 to-amber-700 px-5 py-3.5 text-lg font-extrabold text-white shadow-md shadow-amber-900/35 transition hover:from-amber-400 hover:to-amber-600 active:scale-[0.99]"
            >
              <Play className="h-5 w-5 fill-current" />
              {t.newGame}
            </button>

            <div className="grid grid-cols-3 gap-2 pt-1">
              <button
                onClick={onOpenRules}
                className="flex flex-col items-center justify-center gap-1 rounded-xl border border-amber-900/15 bg-amber-100/75 px-2 py-2.5 text-xs font-bold text-amber-950 transition hover:bg-amber-200/80 active:scale-95"
              >
                <BookOpen className="h-4 w-4 text-amber-800" />
                <span>{t.howToPlay}</span>
              </button>
              <button
                onClick={onOpenStats}
                className="flex flex-col items-center justify-center gap-1 rounded-xl border border-amber-900/15 bg-amber-100/75 px-2 py-2.5 text-xs font-bold text-amber-950 transition hover:bg-amber-200/80 active:scale-95"
              >
                <BarChart3 className="h-4 w-4 text-amber-800" />
                <span>{t.stats}</span>
              </button>
              <button
                onClick={onOpenSettings}
                className="flex flex-col items-center justify-center gap-1 rounded-xl border border-amber-900/15 bg-amber-100/75 px-2 py-2.5 text-xs font-bold text-amber-950 transition hover:bg-amber-200/80 active:scale-95"
              >
                <Settings className="h-4 w-4 text-amber-800" />
                <span>{t.settings}</span>
              </button>
            </div>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="safe-bottom relative z-10 flex items-center justify-between px-4 pb-3 text-xs text-amber-100/85">
        <span className="rounded-full bg-slate-950/45 px-2.5 py-1 font-mono" dir="ltr">
          v1.0.0
        </span>
        {canInstallPwa && (
          <button
            onClick={onInstallPwa}
            className="flex items-center gap-1.5 rounded-full border border-amber-300/50 bg-amber-600/85 px-3 py-1 font-bold text-white shadow backdrop-blur-md transition hover:bg-amber-500"
          >
            <Download className="h-3.5 w-3.5" />
            {t.installApp}
          </button>
        )}
      </footer>
    </div>
  );
};
