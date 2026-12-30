import React, { useState } from 'react';
import { ArrowLeftRight, Building2, Users, X } from 'lucide-react';
import { ALL_TRADEABLE_CARDS, COLOR_HEX, RESOURCES } from '../../engine/constants';
import {
  getBankCardCount,
  getPlayerCardCount,
  getPlayerTradeRatio,
} from '../../engine/helpers';
import type { GameState, TradeableCard } from '../../engine/types';
import { evaluateTradeOffer } from '../../ai/tradeAI';
import { CARD_EMOJI, TRANSLATIONS, type Lang } from '../i18n/translations';

interface TradeModalProps {
  state: GameState;
  playerId: string;
  lang: Lang;
  onTradeBank: (give: TradeableCard, giveAmount: number, receive: TradeableCard) => void;
  onProposePlayerTrade: (
    toPlayerId: string,
    give: Partial<Record<TradeableCard, number>>,
    want: Partial<Record<TradeableCard, number>>
  ) => void;
  onClose: () => void;
}

export const TradeModal: React.FC<TradeModalProps> = ({
  state,
  playerId,
  lang,
  onTradeBank,
  onProposePlayerTrade,
  onClose,
}) => {
  const t = TRANSLATIONS[lang];
  const player = state.players.find((p) => p.id === playerId)!;
  const cardList: TradeableCard[] =
    state.config.mode === 'CLASSIC' ? RESOURCES : ALL_TRADEABLE_CARDS;

  const [tab, setTab] = useState<'bank' | 'players'>('bank');
  const [bankGive, setBankGive] = useState<TradeableCard>('wood');
  const [bankReceive, setBankReceive] = useState<TradeableCard>('wheat');

  const [giveBag, setGiveBag] = useState<Partial<Record<TradeableCard, number>>>({});
  const [wantBag, setWantBag] = useState<Partial<Record<TradeableCard, number>>>({});

  const ratio = getPlayerTradeRatio(state, playerId, bankGive);
  const canBankTrade =
    bankGive !== bankReceive &&
    getPlayerCardCount(player, bankGive) >= ratio &&
    getBankCardCount(state, bankReceive) > 0;

  const adjustBag = (
    setter: React.Dispatch<React.SetStateAction<Partial<Record<TradeableCard, number>>>>,
    card: TradeableCard,
    delta: number,
    maxVal?: number
  ) => {
    setter((prev) => {
      const next = Math.max(0, (prev[card] ?? 0) + delta);
      const clamped = maxVal !== undefined ? Math.min(maxVal, next) : Math.min(6, next);
      const copy = { ...prev };
      if (clamped === 0) delete copy[card];
      else copy[card] = clamped;
      return copy;
    });
  };

  const giveSum = Object.values(giveBag).reduce((a, b) => a + (b ?? 0), 0);
  const wantSum = Object.values(wantBag).reduce((a, b) => a + (b ?? 0), 0);
  const hasSameCardBothSides = cardList.some(
    (c) => (giveBag[c] ?? 0) > 0 && (wantBag[c] ?? 0) > 0
  );
  const validOffer = giveSum > 0 && wantSum > 0 && !hasSameCardBothSides;

  const opponents = state.players.filter((p) => p.id !== playerId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm">
      <div className="flex max-h-[88dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-amber-200/25 bg-[#102b3e] text-stone-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-950/40 px-4 py-3">
          <div className="flex items-center gap-2">
            <ArrowLeftRight className="h-5 w-5 text-amber-300" />
            <h2 className="font-display text-lg font-bold text-amber-100">{t.trade}</h2>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="grid grid-cols-2 gap-2 border-b border-white/10 bg-slate-950/25 p-2">
          <button
            onClick={() => setTab('bank')}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition ${
              tab === 'bank' ? 'bg-amber-500 text-slate-950' : 'bg-white/5 text-slate-300 hover:bg-white/15'
            }`}
          >
            <Building2 className="h-4 w-4" />
            {t.bank}
          </button>
          <button
            onClick={() => setTab('players')}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition ${
              tab === 'players' ? 'bg-amber-500 text-slate-950' : 'bg-white/5 text-slate-300 hover:bg-white/15'
            }`}
          >
            <Users className="h-4 w-4" />
            {t.players}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {tab === 'bank' ? (
            <div className="flex flex-col gap-4">
              <div>
                <h4 className="mb-2 text-xs font-bold text-amber-200">{t.youGive}</h4>
                <div className="grid grid-cols-4 gap-2">
                  {cardList.map((c) => {
                    const r = getPlayerTradeRatio(state, playerId, c);
                    const owned = getPlayerCardCount(player, c);
                    const selected = bankGive === c;
                    return (
                      <button
                        key={c}
                        onClick={() => setBankGive(c)}
                        className={`flex flex-col items-center rounded-xl border p-2 text-xs transition ${
                          selected
                            ? 'border-amber-400 bg-amber-500/25'
                            : 'border-white/10 bg-white/5 hover:bg-white/10'
                        } ${owned < r ? 'opacity-45' : ''}`}
                      >
                        <span className="text-lg">{CARD_EMOJI[c]}</span>
                        <span className="font-bold">{t.cardNames[c]}</span>
                        <span className="font-mono text-[10px] text-amber-200" dir="ltr">
                          {r}:1 ({owned})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <h4 className="mb-2 text-xs font-bold text-amber-200">{t.youWant} (×1)</h4>
                <div className="grid grid-cols-4 gap-2">
                  {cardList.map((c) => {
                    const bankAvail = getBankCardCount(state, c);
                    const selected = bankReceive === c;
                    return (
                      <button
                        key={c}
                        disabled={c === bankGive || bankAvail <= 0}
                        onClick={() => setBankReceive(c)}
                        className={`flex flex-col items-center rounded-xl border p-2 text-xs transition ${
                          selected
                            ? 'border-emerald-400 bg-emerald-500/25'
                            : 'border-white/10 bg-white/5 hover:bg-white/10'
                        } disabled:opacity-35`}
                      >
                        <span className="text-lg">{CARD_EMOJI[c]}</span>
                        <span className="font-bold">{t.cardNames[c]}</span>
                        <span className="font-mono text-[10px] text-slate-300" dir="ltr">
                          {bankAvail}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                disabled={!canBankTrade}
                onClick={() => {
                  onTradeBank(bankGive, ratio, bankReceive);
                  onClose();
                }}
                className="w-full rounded-xl bg-amber-500 py-3 text-sm font-extrabold text-slate-950 shadow transition hover:bg-amber-400 disabled:opacity-40"
              >
                {t.tradeWithBank}:{' '}
                <span dir="ltr">
                  {ratio} {CARD_EMOJI[bankGive]} → 1 {CARD_EMOJI[bankReceive]}
                </span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {/* Give selector */}
              <div>
                <h4 className="mb-1.5 text-xs font-bold text-amber-200">{t.youGive}</h4>
                <div className="grid grid-cols-4 gap-1.5">
                  {cardList.map((c) => {
                    const owned = getPlayerCardCount(player, c);
                    const cur = giveBag[c] ?? 0;
                    return (
                      <div
                        key={c}
                        className="flex flex-col items-center rounded-xl border border-white/10 bg-white/5 p-1.5 text-xs"
                      >
                        <span>
                          {CARD_EMOJI[c]} {t.cardNames[c]}
                        </span>
                        <div className="mt-1 flex items-center gap-1.5" dir="ltr">
                          <button
                            onClick={() => adjustBag(setGiveBag, c, -1, owned)}
                            className="h-6 w-6 rounded bg-white/10 font-bold hover:bg-white/20"
                          >
                            -
                          </button>
                          <span className="w-4 text-center font-mono font-bold text-amber-200">
                            {cur}
                          </span>
                          <button
                            disabled={cur >= owned}
                            onClick={() => adjustBag(setGiveBag, c, 1, owned)}
                            className="h-6 w-6 rounded bg-white/10 font-bold hover:bg-white/20 disabled:opacity-35"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Want selector */}
              <div>
                <h4 className="mb-1.5 text-xs font-bold text-amber-200">{t.youWant}</h4>
                <div className="grid grid-cols-4 gap-1.5">
                  {cardList.map((c) => {
                    const cur = wantBag[c] ?? 0;
                    return (
                      <div
                        key={c}
                        className="flex flex-col items-center rounded-xl border border-white/10 bg-white/5 p-1.5 text-xs"
                      >
                        <span>
                          {CARD_EMOJI[c]} {t.cardNames[c]}
                        </span>
                        <div className="mt-1 flex items-center gap-1.5" dir="ltr">
                          <button
                            onClick={() => adjustBag(setWantBag, c, -1)}
                            className="h-6 w-6 rounded bg-white/10 font-bold hover:bg-white/20"
                          >
                            -
                          </button>
                          <span className="w-4 text-center font-mono font-bold text-emerald-300">
                            {cur}
                          </span>
                          <button
                            onClick={() => adjustBag(setWantBag, c, 1)}
                            className="h-6 w-6 rounded bg-white/10 font-bold hover:bg-white/20"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Live Bot / Opponent Responses */}
              <div className="flex flex-col gap-2">
                {opponents.map((opp) => {
                  const evalRes =
                    validOffer && opp.isBot
                      ? evaluateTradeOffer(
                          state,
                          opp.id,
                          playerId,
                          giveBag,
                          wantBag,
                          opp.difficulty ?? 'medium'
                        )
                      : null;

                  return (
                    <div
                      key={opp.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/45 px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className="h-3 w-3 rounded-full"
                          style={{ backgroundColor: COLOR_HEX[opp.color].primary }}
                        />
                        <span className="font-bold">{opp.name}</span>
                      </div>

                      {!validOffer ? (
                        <span className="text-slate-400">—</span>
                      ) : opp.isBot ? (
                        evalRes?.accept ? (
                          <button
                            onClick={() => {
                              onProposePlayerTrade(opp.id, giveBag, wantBag);
                              onClose();
                            }}
                            className="rounded-lg bg-emerald-500 px-3 py-1.5 font-extrabold text-slate-950 hover:bg-emerald-400"
                          >
                            ✓ {t.accept}
                          </button>
                        ) : evalRes?.counterOffer ? (
                          <button
                            onClick={() => {
                              // Counter-offer: opponent gives counterOffer.give, wants counterOffer.want
                              onProposePlayerTrade(
                                opp.id,
                                evalRes.counterOffer!.want,
                                evalRes.counterOffer!.give
                              );
                              onClose();
                            }}
                            className="rounded-lg bg-amber-500/25 px-2.5 py-1 font-bold text-amber-200 ring-1 ring-amber-400/50 hover:bg-amber-500/35"
                          >
                            {t.counterOffer}:{' '}
                            <span dir="ltr">
                              {Object.entries(evalRes.counterOffer.want)
                                .map(([k, v]) => `${v}${CARD_EMOJI[k as TradeableCard]}`)
                                .join('')}{' '}
                              →{' '}
                              {Object.entries(evalRes.counterOffer.give)
                                .map(([k, v]) => `${v}${CARD_EMOJI[k as TradeableCard]}`)
                                .join('')}
                            </span>
                          </button>
                        ) : (
                          <span className="text-rose-300/80">✕ {t.decline}</span>
                        )
                      ) : (
                        <button
                          onClick={() => {
                            onProposePlayerTrade(opp.id, giveBag, wantBag);
                            onClose();
                          }}
                          className="rounded-lg bg-sky-500 px-3 py-1.5 font-bold text-slate-950 hover:bg-sky-400"
                        >
                          {t.proposeTrade}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
