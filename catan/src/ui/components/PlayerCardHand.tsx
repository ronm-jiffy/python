import React, { useEffect, useRef, useState } from 'react';
import { COMMODITIES, RESOURCES } from '../../engine/constants';
import type { CommodityType, ResourceType, TerrainType, TradeableCard } from '../../engine/types';
import { tileAsset } from '../assets';
import { CARD_EMOJI } from '../i18n/translations';

interface PlayerCardHandProps {
  resources: Record<ResourceType, number>;
  commodities: Record<CommodityType, number>;
  isCK: boolean;
  cardNames: Record<TradeableCard, string>;
}

const RESOURCE_TERRAIN: Record<ResourceType, TerrainType> = {
  wood: 'forest',
  brick: 'hills',
  sheep: 'pasture',
  wheat: 'fields',
  ore: 'mountains',
};

const CARD_THEME: Record<
  TradeableCard,
  { bg: string; accent: string; badgeBg: string; isCommodity?: boolean }
> = {
  wood: {
    bg: 'linear-gradient(160deg, #2d6a3e 0%, #1b4328 100%)',
    accent: '#4ade80',
    badgeBg: '#14532d',
  },
  brick: {
    bg: 'linear-gradient(160deg, #b84a2a 0%, #7c2d12 100%)',
    accent: '#fb923c',
    badgeBg: '#7c2d12',
  },
  sheep: {
    bg: 'linear-gradient(160deg, #6ba836 0%, #3f6d1b 100%)',
    accent: '#bef264',
    badgeBg: '#365314',
  },
  wheat: {
    bg: 'linear-gradient(160deg, #d4961a 0%, #8f5e0c 100%)',
    accent: '#fde047',
    badgeBg: '#78350f',
  },
  ore: {
    bg: 'linear-gradient(160deg, #64748b 0%, #334155 100%)',
    accent: '#cbd5e1',
    badgeBg: '#1e293b',
  },
  cloth: {
    bg: 'linear-gradient(160deg, #d97706 0%, #78350f 100%)',
    accent: '#fcd34d',
    badgeBg: '#92400e',
    isCommodity: true,
  },
  coin: {
    bg: 'linear-gradient(160deg, #2563eb 0%, #1e3a8a 100%)',
    accent: '#93c5fd',
    badgeBg: '#1e3a8a',
    isCommodity: true,
  },
  paper: {
    bg: 'linear-gradient(160deg, #16a34a 0%, #14532d 100%)',
    accent: '#86efac',
    badgeBg: '#14532d',
    isCommodity: true,
  },
};

export const PlayerCardHand: React.FC<PlayerCardHandProps> = ({
  resources,
  commodities,
  isCK,
  cardNames,
}) => {
  const prevCountsRef = useRef<Record<TradeableCard, number>>({
    wood: resources.wood,
    brick: resources.brick,
    sheep: resources.sheep,
    wheat: resources.wheat,
    ore: resources.ore,
    cloth: commodities.cloth,
    coin: commodities.coin,
    paper: commodities.paper,
  });

  const [gainedCards, setGainedCards] = useState<Partial<Record<TradeableCard, boolean>>>({});

  useEffect(() => {
    const curr: Record<TradeableCard, number> = {
      wood: resources.wood,
      brick: resources.brick,
      sheep: resources.sheep,
      wheat: resources.wheat,
      ore: resources.ore,
      cloth: commodities.cloth,
      coin: commodities.coin,
      paper: commodities.paper,
    };
    const newlyGained: Partial<Record<TradeableCard, boolean>> = {};
    let any = false;
    for (const k of [...RESOURCES, ...COMMODITIES] as TradeableCard[]) {
      if (curr[k] > prevCountsRef.current[k]) {
        newlyGained[k] = true;
        any = true;
      }
    }
    prevCountsRef.current = curr;

    if (any) {
      setGainedCards(newlyGained);
      const timer = setTimeout(() => setGainedCards({}), 800);
      return () => clearTimeout(timer);
    }
  }, [
    resources.wood,
    resources.brick,
    resources.sheep,
    resources.wheat,
    resources.ore,
    commodities.cloth,
    commodities.coin,
    commodities.paper,
  ]);

  const renderCard = (card: TradeableCard, count: number, isCommodity: boolean) => {
    const theme = CARD_THEME[card];
    const hasCards = count > 0;
    const isGained = Boolean(gainedCards[card]);
    const terrain = !isCommodity ? RESOURCE_TERRAIN[card as ResourceType] : null;

    // Responsive sizing:
    // Classic (5 cards) gets slightly wider cards on mobile & desktop; C&K (8 cards) fits all 8 cleanly with no scrollbar.
    const sizeClasses = isCK
      ? 'hand-card-wrap flex-1 min-w-[40px] max-w-[64px] h-[74px] sm:flex-initial sm:w-[62px] sm:h-[86px] md:w-[70px] md:h-[96px]'
      : 'hand-card-wrap flex-1 min-w-[56px] max-w-[74px] h-[84px] sm:flex-initial sm:w-[72px] sm:h-[96px] md:w-[80px] md:h-[106px]';

    return (
      <div
        key={card}
        title={`${cardNames[card]}: ${count}`}
        className={`relative select-none transition-transform duration-200 ${sizeClasses} ${
          hasCards ? 'hover:-translate-y-1.5' : 'opacity-45 grayscale-[35%]'
        } ${isGained ? 'animate-card-gain z-10' : ''}`}
      >
        {/* Stacked card depth layers when holding 2+ of this card */}
        {count >= 3 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 translate-x-[3px] -translate-y-[3px] rounded-xl border border-[#d8c398] bg-[#e6d5b1] shadow-sm"
          />
        )}
        {count >= 2 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 translate-x-[1.5px] -translate-y-[1.5px] rounded-xl border border-[#e5d4ae] bg-[#f0e3c6] shadow-sm"
          />
        )}

        {/* Main Playing Card */}
        <div
          style={{ background: theme.bg }}
          className={`relative flex h-full w-full flex-col overflow-hidden rounded-xl border-2 shadow-md transition-shadow ${
            isCommodity
              ? hasCards
                ? 'border-amber-300 shadow-amber-950/50'
                : 'border-amber-200/40'
              : hasCards
                ? 'border-[#f4e5c3] shadow-slate-950/60'
                : 'border-[#f4e5c3]/40'
          }`}
        >
          {/* Inner decorative card frame */}
          <div className="pointer-events-none absolute inset-[2px] rounded-[9px] border border-white/25" />

          {/* Illustrated Art Area */}
          <div className="relative flex flex-1 items-center justify-center overflow-hidden">
            {terrain ? (
              <>
                <img
                  src={tileAsset(terrain)}
                  alt=""
                  draggable={false}
                  className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover opacity-55"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/15 via-transparent to-black/45" />
              </>
            ) : (
              /* Ornate heraldic sheen for C&K Commodity cards */
              <div
                className="pointer-events-none absolute inset-0 opacity-30"
                style={{
                  backgroundImage:
                    'radial-gradient(circle at 50% 42%, rgba(255,255,255,0.55) 0%, transparent 62%)',
                }}
              />
            )}

            {/* Center Emblem Medallion */}
            <div
              className={`relative z-10 flex items-center justify-center rounded-full border shadow-inner ${
                isCK
                  ? 'h-8 w-8 sm:h-10 sm:w-10'
                  : 'h-9 w-9 sm:h-11 sm:w-11'
              } ${
                isCommodity
                  ? 'border-amber-200/80 bg-slate-950/45'
                  : 'border-[#f6e8c8]/85 bg-[#fdf5e0]/88'
              }`}
            >
              <span className={isCK ? 'text-base sm:text-xl' : 'text-lg sm:text-2xl'}>
                {CARD_EMOJI[card]}
              </span>
            </div>

            {/* Count Badge (top-end corner) */}
            <div
              dir="ltr"
              className={`absolute end-1 top-1 z-20 flex h-5 min-w-[20px] items-center justify-center rounded-full px-1 font-mono text-[11px] font-black leading-none shadow-sm sm:h-[22px] sm:min-w-[22px] sm:text-xs ${
                hasCards
                  ? isCommodity
                    ? 'bg-amber-300 text-slate-950 ring-1 ring-amber-900/40'
                    : 'bg-[#fef3c7] text-slate-950 ring-1 ring-amber-900/40'
                  : 'bg-slate-950/70 text-slate-400'
              }`}
            >
              {count}
            </div>
          </div>

          {/* Card Name Parchment Footer */}
          <div
            className={`hand-card-label relative z-10 truncate px-0.5 py-0.5 text-center text-[9px] font-extrabold leading-tight sm:text-[10px] ${
              isCommodity
                ? 'bg-amber-200/95 text-amber-950'
                : 'bg-[#f6ead0]/95 text-[#2b1a0c]'
            }`}
          >
            {cardNames[card]}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex items-end justify-center gap-1 pt-0.5 sm:gap-2">
      {RESOURCES.map((r) => renderCard(r, resources[r], false))}
      {isCK && (
        <>
          <div className="mx-0.5 mb-2 h-10 w-px shrink-0 bg-amber-300/35 sm:mx-1" />
          {COMMODITIES.map((c) => renderCard(c, commodities[c], true))}
        </>
      )}
    </div>
  );
};
