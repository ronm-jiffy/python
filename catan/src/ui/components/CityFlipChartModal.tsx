import React from 'react';
import { Crown, Lock, Sparkles, X } from 'lucide-react';
import { COLOR_HEX, TRACK_COMMODITY, TRACKS } from '../../engine/constants';
import { getFreeCityVerticesForMetropolis } from '../../engine/helpers';
import type { GameState, ImprovementTrack } from '../../engine/types';
import { CARD_EMOJI, TRANSLATIONS, type Lang } from '../i18n/translations';

interface CityFlipChartModalProps {
  state: GameState;
  playerId: string;
  lang: Lang;
  canAct: boolean;
  onUpgrade: (track: ImprovementTrack, metropolisVertexId?: string) => void;
  onClose: () => void;
}

const TRACK_STYLE: Record<ImprovementTrack, { border: string; bg: string; accent: string }> = {
  trade: { border: 'border-amber-400/50', bg: 'bg-amber-500/10', accent: 'bg-amber-500' },
  politics: { border: 'border-sky-400/50', bg: 'bg-sky-500/10', accent: 'bg-sky-500' },
  science: { border: 'border-emerald-400/50', bg: 'bg-emerald-500/10', accent: 'bg-emerald-500' },
};

export const CityFlipChartModal: React.FC<CityFlipChartModalProps> = ({
  state,
  playerId,
  lang,
  canAct,
  onUpgrade,
  onClose,
}) => {
  const t = TRANSLATIONS[lang];
  const player = state.players.find((p) => p.id === playerId)!;
  const hasCity = Object.values(state.board.buildings).some(
    (b) => b.ownerId === playerId && b.type === 'city'
  );
  const freeMetroVerts = getFreeCityVerticesForMetropolis(state.board, playerId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm">
      <div className="flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-amber-200/25 bg-[#102b3e] text-stone-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-950/40 px-4 py-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-amber-300" />
            <h2 className="font-display text-lg font-bold text-amber-100">{t.upgrades}</h2>
            {state.craneDiscountActive && (
              <span className="rounded-full bg-emerald-500/25 px-2 py-0.5 text-xs font-bold text-emerald-200">
                Crane -1!
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
          {TRACKS.map((track) => {
            const curLvl = player.cityImprovements[track];
            const commodity = TRACK_COMMODITY[track];
            const owned = player.commodities[commodity];
            const nextLvl = curLvl + 1;
            const cost = curLvl >= 5 ? 0 : state.craneDiscountActive ? Math.max(0, nextLvl - 1) : nextLvl;
            const canUpgrade =
              canAct &&
              state.phase === 'MAIN' &&
              state.pendingActions.length === 0 &&
              hasCity &&
              curLvl < 5 &&
              owned >= cost;

            const metro = state.metropolises[track];
            const metroOwner = metro ? state.players.find((p) => p.id === metro.ownerId) : null;
            const st = TRACK_STYLE[track];

            return (
              <div key={track} className={`rounded-2xl border p-3.5 ${st.border} ${st.bg}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xl">{CARD_EMOJI[commodity]}</span>
                    <div>
                      <div className="text-base font-extrabold text-white">
                        {t.tracks[track]}{' '}
                        <span className="font-mono text-xs text-amber-200" dir="ltr">
                          ({curLvl}/5)
                        </span>
                      </div>
                      <div className="text-xs text-slate-300">
                        {t.cardNames[commodity]}: <strong className="text-white">{owned}</strong>
                      </div>
                    </div>
                  </div>

                  {/* Metropolis holder badge */}
                  <div className="flex items-center gap-2">
                    {metro && metroOwner && (
                      <span className="flex items-center gap-1 rounded-full border border-white/20 bg-slate-950/60 px-2.5 py-1 text-xs font-bold">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{ backgroundColor: COLOR_HEX[metroOwner.color].primary }}
                        />
                        <Crown className="h-3.5 w-3.5 text-amber-300" />
                        <span>{metroOwner.name}</span>
                        {metro.locked && <Lock className="h-3 w-3 text-amber-400" />}
                      </span>
                    )}

                    {curLvl < 5 ? (
                      <button
                        disabled={!canUpgrade}
                        onClick={() => onUpgrade(track, freeMetroVerts[0])}
                        className="rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-extrabold text-slate-950 shadow transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {lang === 'he' ? 'שדרג' : 'Upgrade'} ({cost} {CARD_EMOJI[commodity]})
                      </button>
                    ) : (
                      <span className="rounded-lg bg-white/10 px-2.5 py-1 text-xs font-bold text-amber-200">
                        MAX
                      </span>
                    )}
                  </div>
                </div>

                {/* 5-step visual progress bar */}
                <div className="mt-3 grid grid-cols-5 gap-1.5">
                  {[1, 2, 3, 4, 5].map((lvl) => {
                    const unlocked = curLvl >= lvl;
                    return (
                      <div
                        key={lvl}
                        className={`rounded-xl border px-1.5 py-2 text-center text-[11px] transition ${
                          unlocked
                            ? `${st.accent} border-white/40 font-bold text-slate-950`
                            : 'border-white/10 bg-slate-950/40 text-slate-300'
                        }`}
                      >
                        <div className="font-mono text-[10px] opacity-85" dir="ltr">
                          L{lvl} • 🎲1-{lvl + 1}
                        </div>
                        <div className="mt-0.5 leading-tight">{t.trackLevels[track][lvl]}</div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
