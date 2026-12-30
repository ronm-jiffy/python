import React from 'react';
import { Home, RotateCcw, Trophy } from 'lucide-react';
import { COLOR_HEX } from '../../engine/constants';
import { calculatePlayerVP } from '../../engine/helpers';
import type { GameState } from '../../engine/types';
import { TRANSLATIONS, type Lang } from '../i18n/translations';

interface VictoryScreenProps {
  state: GameState;
  lang: Lang;
  onPlayAgain: () => void;
  onMainMenu: () => void;
}

export const VictoryScreen: React.FC<VictoryScreenProps> = ({
  state,
  lang,
  onPlayAgain,
  onMainMenu,
}) => {
  const t = TRANSLATIONS[lang];
  const winner = state.players.find((p) => p.id === state.winnerId) ?? state.players[0];

  const sortedPlayers = [...state.players].sort(
    (a, b) => calculatePlayerVP(state, b.id, true) - calculatePlayerVP(state, a.id, true)
  );

  const maxDiceCount = Math.max(1, ...Object.values(state.diceStats));

  return (
    <div className="flex h-full w-full flex-col items-center justify-center overflow-y-auto bg-gradient-to-b from-[#13384f] via-[#0e2a3d] to-[#081926] p-4 text-stone-100">
      <div className="w-full max-w-2xl rounded-3xl border border-amber-300/35 bg-slate-950/75 p-5 shadow-2xl backdrop-blur-md sm:p-6">
        {/* Banner */}
        <div className="flex flex-col items-center text-center">
          <div className="mb-2 flex h-16 w-16 items-center justify-center rounded-full bg-amber-500/20 ring-4 ring-amber-400/50">
            <Trophy className="h-9 w-9 text-amber-300" />
          </div>
          <h1 className="font-display text-3xl font-extrabold text-amber-200">{t.victoryTitle}</h1>
          <div className="mt-1 flex items-center gap-2 text-lg font-bold text-white">
            <span
              className="h-4 w-4 rounded-full border border-white/50"
              style={{ backgroundColor: COLOR_HEX[winner.color].primary }}
            />
            <span>{winner.name}</span>
            <span className="text-amber-300">
              ({calculatePlayerVP(state, winner.id, true)} {t.vp})
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            {t.modes[state.config.mode]} • {t.turn} {state.turnNumber}
          </p>
        </div>

        {/* VP Breakdown */}
        <div className="mt-5">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-amber-200/80">
            {t.vpBreakdown}
          </h3>
          <div className="flex flex-col gap-2">
            {sortedPlayers.map((p, idx) => {
              const vp = calculatePlayerVP(state, p.id, true);
              const settlements = Object.values(state.board.buildings).filter(
                (b) => b.ownerId === p.id && b.type === 'settlement'
              ).length;
              const cities = Object.values(state.board.buildings).filter(
                (b) => b.ownerId === p.id && b.type === 'city'
              ).length;
              const metros = Object.values(state.board.buildings).filter(
                (b) => b.ownerId === p.id && b.metropolis !== null
              ).length;
              return (
                <div
                  key={p.id}
                  className={`flex items-center justify-between rounded-xl border px-3 py-2 text-sm ${
                    idx === 0
                      ? 'border-amber-400/50 bg-amber-500/15'
                      : 'border-white/10 bg-white/5'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="h-3.5 w-3.5 rounded-full"
                      style={{ backgroundColor: COLOR_HEX[p.color].primary }}
                    />
                    <span className="font-bold">{p.name}</span>
                    <span className="text-xs text-slate-300">
                      🏠{settlements} • 🏰{cities}
                      {metros > 0 ? ` • 👑${metros}` : ''}
                      {state.longestRoad.ownerId === p.id ? ' • 🛣️+2' : ''}
                      {state.largestArmy.ownerId === p.id ? ' • ⚔️+2' : ''}
                      {p.defenderOfCatanPoints > 0 ? ` • 🛡️+${p.defenderOfCatanPoints}` : ''}
                    </span>
                  </div>
                  <span className="font-mono text-base font-extrabold text-amber-300">
                    {vp} {t.vp}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Dice Distribution Histogram (2..12) */}
        <div className="mt-5">
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wider text-amber-200/80">
            {t.diceDistribution}
          </h3>
          <div className="flex h-28 items-end justify-between gap-1 rounded-xl border border-white/10 bg-white/5 px-3 pb-2 pt-4" dir="ltr">
            {[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((num) => {
              const cnt = state.diceStats[num] ?? 0;
              const pct = Math.round((cnt / maxDiceCount) * 100);
              const isHot = num === 6 || num === 8;
              return (
                <div key={num} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                  <span className="font-mono text-[10px] text-slate-300">{cnt}</span>
                  <div className="flex w-full flex-1 items-end justify-center">
                    <div
                      style={{ height: `${Math.max(4, pct)}%` }}
                      className={`w-full max-w-[22px] rounded-t-md transition-all ${
                        isHot
                          ? 'bg-rose-500'
                          : num === 7
                            ? 'bg-amber-400'
                            : 'bg-sky-400/80'
                      }`}
                    />
                  </div>
                  <span
                    className={`font-mono text-[11px] font-bold ${
                      isHot ? 'text-rose-300' : 'text-slate-200'
                    }`}
                  >
                    {num}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Actions */}
        <div className="mt-6 grid grid-cols-2 gap-3">
          <button
            onClick={onPlayAgain}
            className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-b from-amber-500 to-amber-700 py-3 font-extrabold text-white shadow hover:from-amber-400 hover:to-amber-600"
          >
            <RotateCcw className="h-4 w-4" />
            {t.playAgain}
          </button>
          <button
            onClick={onMainMenu}
            className="flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/10 py-3 font-bold text-white hover:bg-white/20"
          >
            <Home className="h-4 w-4" />
            {t.mainMenu}
          </button>
        </div>
      </div>
    </div>
  );
};
