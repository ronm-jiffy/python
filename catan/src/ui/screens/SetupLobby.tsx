import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ChevronDown,
  ChevronUp,
  Crown,
  Play,
  Shield,
  User,
  UserMinus,
  UserPlus,
} from 'lucide-react';
import { COLOR_HEX, PLAYER_COLORS } from '../../engine/constants';
import type {
  BotDifficulty,
  BotSpeed,
  GameConfig,
  GameMode,
  MapPreset,
  PlayerColor,
  PlayerSetupConfig,
} from '../../engine/types';
import { TRANSLATIONS, type Lang } from '../i18n/translations';

interface SetupLobbyProps {
  lang: Lang;
  botSpeed: BotSpeed;
  onChangeBotSpeed: (speed: BotSpeed) => void;
  onBack: () => void;
  onStartGame: (config: GameConfig) => void;
}

const DEFAULT_BOT_NAMES_HE = ['אביר הצפון', 'סוחרת החוף', 'חכם ההר'];
const DEFAULT_BOT_NAMES_EN = ['Lord Marcus', 'Lady Clara', 'Master Erik'];

export const SetupLobby: React.FC<SetupLobbyProps> = ({
  lang,
  botSpeed,
  onChangeBotSpeed,
  onBack,
  onStartGame,
}) => {
  const t = TRANSLATIONS[lang];
  const [mode, setMode] = useState<GameMode>('CITIES_AND_KNIGHTS');
  const [mapPreset, setMapPreset] = useState<MapPreset>('BALANCED');
  const [friendlyRobber, setFriendlyRobber] = useState(false);
  const [vpTarget, setVpTarget] = useState<number>(13);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const botNames = lang === 'he' ? DEFAULT_BOT_NAMES_HE : DEFAULT_BOT_NAMES_EN;

  const [players, setPlayers] = useState<PlayerSetupConfig[]>([
    { id: 'p1', name: lang === 'he' ? 'אתה' : 'You', color: 'red', isBot: false },
    { id: 'p2', name: botNames[0], color: 'blue', isBot: true, difficulty: 'medium' },
    { id: 'p3', name: botNames[1], color: 'orange', isBot: true, difficulty: 'medium' },
    { id: 'p4', name: botNames[2], color: 'white', isBot: true, difficulty: 'medium' },
  ]);

  const handleModeChange = (newMode: GameMode) => {
    setMode(newMode);
    setVpTarget(newMode === 'CLASSIC' ? 10 : 13);
  };

  const setColorForSeat = (idx: number, newColor: PlayerColor) => {
    setPlayers((prev) => {
      const next = [...prev];
      const existingIdx = next.findIndex((p, i) => i !== idx && p.color === newColor);
      const oldColor = next[idx].color;
      next[idx] = { ...next[idx], color: newColor };
      if (existingIdx !== -1) {
        next[existingIdx] = { ...next[existingIdx], color: oldColor };
      }
      return next;
    });
  };

  const toggleSeatType = (idx: number) => {
    if (idx === 0) return; // Seat 1 is always human
    setPlayers((prev) =>
      prev.map((p, i) =>
        i === idx
          ? {
              ...p,
              isBot: !p.isBot,
              difficulty: !p.isBot ? p.difficulty ?? 'medium' : undefined,
              name: !p.isBot ? botNames[idx - 1] ?? `Bot ${idx}` : `${t.human} ${idx + 1}`,
            }
          : p
      )
    );
  };

  const setDifficultyForSeat = (idx: number, diff: BotDifficulty) => {
    setPlayers((prev) =>
      prev.map((p, i) => (i === idx ? { ...p, difficulty: diff } : p))
    );
  };

  const setAllBotsDifficulty = (diff: BotDifficulty) => {
    setPlayers((prev) => prev.map((p) => (p.isBot ? { ...p, difficulty: diff } : p)));
  };

  const toggleFourthPlayer = () => {
    if (players.length === 4) {
      setPlayers((prev) => prev.slice(0, 3));
    } else {
      const usedColors = new Set(players.map((p) => p.color));
      const freeColor = PLAYER_COLORS.find((c) => !usedColors.has(c)) ?? 'white';
      setPlayers((prev) => [
        ...prev,
        { id: 'p4', name: botNames[2], color: freeColor, isBot: true, difficulty: 'medium' },
      ]);
    }
  };

  const handleStart = () => {
    const seed = Math.floor(Math.random() * 1_000_000_000) + 1;
    onStartGame({
      mode,
      players,
      mapPreset,
      friendlyRobber,
      victoryPointsTarget: vpTarget,
      seed,
    });
  };

  const BackIcon = lang === 'he' ? ArrowRight : ArrowLeft;

  return (
    <div className="flex h-full w-full flex-col bg-gradient-to-b from-[#13384f] to-[#0c2436] text-stone-100">
      {/* Header */}
      <header className="safe-top flex items-center justify-between border-b border-white/10 bg-slate-950/35 px-4 py-3 backdrop-blur-md">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-bold text-amber-200 transition hover:bg-white/10"
        >
          <BackIcon className="h-4 w-4" />
          {t.back}
        </button>
        <h2 className="font-display text-lg font-bold text-amber-50">{t.newGame}</h2>
        <div className="w-16" />
      </header>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto flex max-w-2xl flex-col gap-5 pb-6">
          {/* 1. Game Mode Cards */}
          <section>
            <h3 className="mb-2.5 text-xs font-bold uppercase tracking-wider text-amber-200/80">
              {t.gameMode}
            </h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button
                onClick={() => handleModeChange('CLASSIC')}
                className={`flex flex-col items-start rounded-2xl border-2 p-4 text-start transition ${
                  mode === 'CLASSIC'
                    ? 'border-amber-400 bg-amber-500/20 shadow-lg shadow-amber-950/40'
                    : 'border-white/15 bg-white/5 hover:bg-white/10'
                }`}
              >
                <div className="flex items-center gap-2 text-base font-extrabold text-amber-100">
                  <Crown className="h-5 w-5 text-amber-400" />
                  {t.classicMode}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-slate-200/85">{t.classicDesc}</p>
              </button>

              <button
                onClick={() => handleModeChange('CITIES_AND_KNIGHTS')}
                className={`flex flex-col items-start rounded-2xl border-2 p-4 text-start transition ${
                  mode === 'CITIES_AND_KNIGHTS'
                    ? 'border-amber-400 bg-amber-500/20 shadow-lg shadow-amber-950/40'
                    : 'border-white/15 bg-white/5 hover:bg-white/10'
                }`}
              >
                <div className="flex items-center gap-2 text-base font-extrabold text-amber-100">
                  <Shield className="h-5 w-5 text-sky-300" />
                  {t.ckMode}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-slate-200/85">{t.ckDesc}</p>
              </button>
            </div>
          </section>

          {/* 2. Players & Bots */}
          <section className="rounded-2xl border border-white/12 bg-slate-950/35 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-amber-200/80">
                {t.playersSetup} ({players.length})
              </h3>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-slate-300">{t.setAllBots}</span>
                {(['easy', 'medium', 'hard'] as BotDifficulty[]).map((d) => (
                  <button
                    key={d}
                    onClick={() => setAllBotsDifficulty(d)}
                    className="rounded-md border border-white/15 bg-white/10 px-2 py-0.5 text-[11px] font-bold text-amber-100 hover:bg-amber-500/30"
                  >
                    {t.difficulties[d]}
                  </button>
                ))}
                <button
                  onClick={toggleFourthPlayer}
                  className="ms-1 flex items-center gap-1 rounded-md border border-sky-400/40 bg-sky-500/20 px-2 py-0.5 text-[11px] font-bold text-sky-100 hover:bg-sky-500/35"
                >
                  {players.length === 4 ? (
                    <>
                      <UserMinus className="h-3.5 w-3.5" />
                      {t.removeBot}
                    </>
                  ) : (
                    <>
                      <UserPlus className="h-3.5 w-3.5" />
                      {t.addBot}
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-2.5">
              {players.map((p, idx) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/5 px-3 py-2.5"
                >
                  <div className="flex items-center gap-2.5">
                    {/* Color Swatches */}
                    <div className="flex items-center gap-1">
                      {PLAYER_COLORS.map((col) => (
                        <button
                          key={col}
                          onClick={() => setColorForSeat(idx, col)}
                          aria-label={t.colors[col]}
                          style={{ backgroundColor: COLOR_HEX[col].primary }}
                          className={`h-5 w-5 rounded-full border-2 transition ${
                            p.color === col
                              ? 'scale-110 border-amber-300 ring-2 ring-amber-300/60'
                              : 'border-black/40 opacity-50 hover:opacity-100'
                          }`}
                        />
                      ))}
                    </div>

                    {/* Player Name */}
                    <input
                      type="text"
                      value={p.name}
                      maxLength={18}
                      onChange={(e) =>
                        setPlayers((prev) =>
                          prev.map((pl, i) => (i === idx ? { ...pl, name: e.target.value } : pl))
                        )
                      }
                      className="w-28 rounded-lg border border-white/15 bg-slate-900/70 px-2 py-1 text-sm font-semibold text-white outline-none focus:border-amber-400 sm:w-36"
                    />
                  </div>

                  <div className="flex items-center gap-2">
                    {/* Human / Bot toggle (for seats 2-4) */}
                    <button
                      onClick={() => toggleSeatType(idx)}
                      disabled={idx === 0}
                      className={`flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-bold ${
                        p.isBot
                          ? 'bg-sky-600/35 text-sky-100 hover:bg-sky-600/50'
                          : 'bg-emerald-600/40 text-emerald-100'
                      } disabled:opacity-80`}
                    >
                      {p.isBot ? <Bot className="h-3.5 w-3.5" /> : <User className="h-3.5 w-3.5" />}
                      {p.isBot ? t.bot : t.human}
                    </button>

                    {/* Bot difficulty selector */}
                    {p.isBot && (
                      <div className="flex overflow-hidden rounded-lg border border-white/15 bg-slate-900/70">
                        {(['easy', 'medium', 'hard'] as BotDifficulty[]).map((d) => (
                          <button
                            key={d}
                            onClick={() => setDifficultyForSeat(idx, d)}
                            className={`px-2 py-1 text-xs font-bold transition ${
                              p.difficulty === d
                                ? 'bg-amber-500 text-slate-950'
                                : 'text-slate-300 hover:bg-white/10'
                            }`}
                          >
                            {t.difficulties[d]}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* 3. Advanced Settings Accordion */}
          <section className="rounded-2xl border border-white/12 bg-slate-950/35">
            <button
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex w-full items-center justify-between px-4 py-3 text-sm font-bold text-amber-100"
            >
              <span>{t.advancedSettings}</span>
              {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>

            {showAdvanced && (
              <div className="flex flex-col gap-4 border-t border-white/10 px-4 py-4 text-sm">
                {/* Map Preset */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">{t.mapPreset}</span>
                  <div className="flex flex-wrap gap-1.5">
                    {(['BALANCED', 'RANDOM', 'CLASSIC_BEGINNER'] as MapPreset[]).map((mp) => (
                      <button
                        key={mp}
                        onClick={() => setMapPreset(mp)}
                        className={`rounded-lg px-2.5 py-1 text-xs font-bold transition ${
                          mapPreset === mp
                            ? 'bg-amber-500 text-slate-950'
                            : 'bg-white/10 text-slate-200 hover:bg-white/20'
                        }`}
                      >
                        {t.mapPresets[mp]}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Friendly Robber */}
                <label className="flex cursor-pointer items-center justify-between gap-3">
                  <div>
                    <div className="font-semibold text-slate-200">{t.friendlyRobber}</div>
                    <div className="text-xs text-slate-400">{t.friendlyRobberDesc}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={friendlyRobber}
                    onChange={(e) => setFriendlyRobber(e.target.checked)}
                    className="h-5 w-5 accent-amber-500"
                  />
                </label>

                {/* VP Target */}
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">{t.vpTarget}</span>
                  <div className="flex items-center gap-2" dir="ltr">
                    <button
                      onClick={() => setVpTarget((v) => Math.max(6, v - 1))}
                      className="h-8 w-8 rounded-lg bg-white/10 font-bold hover:bg-white/20"
                    >
                      -
                    </button>
                    <span className="w-8 text-center font-mono text-base font-extrabold text-amber-300">
                      {vpTarget}
                    </span>
                    <button
                      onClick={() => setVpTarget((v) => Math.min(20, v + 1))}
                      className="h-8 w-8 rounded-lg bg-white/10 font-bold hover:bg-white/20"
                    >
                      +
                    </button>
                  </div>
                </div>

                {/* Bot Speed */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">{t.botSpeed}</span>
                  <div className="flex gap-1.5">
                    {(
                      [
                        ['slow', t.speedSlow],
                        ['normal', t.speedNormal],
                        ['fast', t.speedFast],
                      ] as Array<[BotSpeed, string]>
                    ).map(([sp, label]) => (
                      <button
                        key={sp}
                        onClick={() => onChangeBotSpeed(sp)}
                        className={`rounded-lg px-3 py-1 text-xs font-bold transition ${
                          botSpeed === sp
                            ? 'bg-amber-500 text-slate-950'
                            : 'bg-white/10 text-slate-200 hover:bg-white/20'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Bottom Sticky Start Button */}
      <footer className="safe-bottom border-t border-white/10 bg-slate-950/60 px-4 py-3 backdrop-blur-md">
        <div className="mx-auto max-w-2xl">
          <button
            onClick={handleStart}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-amber-500 to-amber-700 px-6 py-3.5 text-lg font-extrabold text-white shadow-lg shadow-amber-950/50 transition hover:from-amber-400 hover:to-amber-600 active:scale-[0.99]"
          >
            <Play className="h-5 w-5 fill-current" />
            {t.startGame}
          </button>
        </div>
      </footer>
    </div>
  );
};
