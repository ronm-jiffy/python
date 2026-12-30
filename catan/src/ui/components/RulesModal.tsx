import React, { useState } from 'react';
import { BookOpen, Search, X } from 'lucide-react';
import { CLASSIC_DEV_DECK_COUNTS, PROGRESS_CARD_SPECS } from '../../engine/constants';
import type { ClassicDevCardType, GameMode, ImprovementTrack, ProgressCardType } from '../../engine/types';
import { CARD_EMOJI, TRANSLATIONS, type Lang } from '../i18n/translations';

interface RulesModalProps {
  lang: Lang;
  mode: GameMode;
  onClose: () => void;
}

type TabKey = 'quickstart' | 'costs' | 'barbarians' | 'upgrades' | 'glossary';

export const RulesModal: React.FC<RulesModalProps> = ({ lang, mode, onClose }) => {
  const t = TRANSLATIONS[lang];
  const [tab, setTab] = useState<TabKey>('quickstart');
  const [deckFilter, setDeckFilter] = useState<'all' | ImprovementTrack>('all');
  const [search, setSearch] = useState('');

  const isCK = mode === 'CITIES_AND_KNIGHTS';

  const tabs: TabKey[] = isCK
    ? ['quickstart', 'costs', 'barbarians', 'upgrades', 'glossary']
    : ['quickstart', 'costs', 'glossary'];

  const progressEntries = (Object.keys(PROGRESS_CARD_SPECS) as ProgressCardType[]).filter((key) => {
    const spec = PROGRESS_CARD_SPECS[key];
    if (deckFilter !== 'all' && spec.deck !== deckFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const info = t.progressCards[key];
      return info.name.toLowerCase().includes(q) || info.desc.toLowerCase().includes(q);
    }
    return true;
  });

  const deckColorClass: Record<ImprovementTrack, string> = {
    trade: 'border-amber-400/50 bg-amber-500/15 text-amber-200',
    politics: 'border-sky-400/50 bg-sky-500/15 text-sky-200',
    science: 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200',
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm">
      <div className="flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-amber-200/25 bg-[#102b3e] text-stone-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-950/40 px-4 py-3">
          <div className="flex items-center gap-2">
            <BookOpen className="h-5 w-5 text-amber-300" />
            <h2 className="font-display text-lg font-bold text-amber-100">
              {t.howToPlay} • {t.modes[mode]}
            </h2>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 overflow-x-auto border-b border-white/10 bg-slate-950/25 px-3 py-2">
          {tabs.map((tk) => (
            <button
              key={tk}
              onClick={() => setTab(tk)}
              className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                tab === tk
                  ? 'bg-amber-500 text-slate-950'
                  : 'bg-white/5 text-slate-300 hover:bg-white/15'
              }`}
            >
              {t.rulesTabs[tk]}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4 text-sm leading-relaxed">
          {tab === 'quickstart' && (
            <div className="flex flex-col gap-3">
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="font-bold text-amber-200">
                  {lang === 'he' ? 'מטרת המשחק וניצחון' : 'Goal & Victory'}
                </h4>
                <p className="mt-1 text-xs text-slate-200">
                  {lang === 'he'
                    ? isCK
                      ? 'הראשון שמגיע ל-13 נקודות ניצחון בתורו מנצח! מקורות ניקוד: כפר (1), עיר (2), מטרופולין (+2), הדרך הארוכה (+2), מגן קטאן (+1), סוחר (+1), חוקה/דפוס (+1).'
                      : 'הראשון שמגיע ל-10 נקודות ניצחון בתורו מנצח! מקורות ניקוד: כפר (1), עיר (2), הדרך הארוכה (+2), הצבא הגדול (+2), קלפי נקודת ניצחון (+1).'
                    : isCK
                      ? 'First player to reach 13 VP on their turn wins! VP sources: Settlement (1), City (2), Metropolis (+2), Longest Road (+2), Defender of Catan (+1), Merchant (+1), Constitution/Printer (+1).'
                      : 'First player to reach 10 VP on their turn wins! VP sources: Settlement (1), City (2), Longest Road (+2), Largest Army (+2), Victory Point dev cards (+1).'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="font-bold text-amber-200">
                  {lang === 'he' ? 'הצבת פתיחה (Snake Draft)' : 'Setup (Snake Draft)'}
                </h4>
                <p className="mt-1 text-xs text-slate-200">
                  {lang === 'he'
                    ? isCK
                      ? 'סבב 1 (קדימה): כפר + דרך. סבב 2 (אחורה): עיר + דרך + משאב 1 מכל משושה סמוך (משאבים בלבד, ללא סחורות).'
                      : 'סבב 1 (קדימה): כפר + דרך. סבב 2 (אחורה): כפר שני + דרך + משאב 1 מכל משושה סמוך.'
                    : isCK
                      ? 'Round 1 (forward): Settlement + Road. Round 2 (reverse): City + Road + 1 resource per adjacent hex (resources only, no commodities).'
                      : 'Round 1 (forward): Settlement + Road. Round 2 (reverse): 2nd Settlement + Road + 1 resource per adjacent hex.'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="font-bold text-amber-200">
                  {lang === 'he' ? 'מבנה התור' : 'Turn Order'}
                </h4>
                <p className="mt-1 text-xs text-slate-200">
                  {lang === 'he'
                    ? isCK
                      ? '1. (אופציונלי) שחק אלכימאי לפני ההטלה. 2. הטל 3 קוביות – קודם נפתרת קוביית האירועים (קלפי פיתוח או תזוזת ברברים), ואז חלוקת משאבים/סחורות או 7. 3. סחר, בנה, שדרג, הפעל אבירים ושחק קלפי פיתוח.'
                      : '1. הטל 2 קוביות (או שחק אביר לפני ההטלה). 2. קבל משאבים (או פתור 7 ושודד). 3. סחר עם הבנק/נמלים/שחקנים, בנה ושחק עד קלף פיתוח אחד בתור.'
                    : isCK
                      ? '1. (Optional) Play Alchemist before rolling. 2. Roll 3 dice — Event die resolves first (Progress Cards or Barbarian ship), then resources/commodities or 7. 3. Trade, build, upgrade, use knights, and play Progress Cards.'
                      : '1. Roll 2 dice (or play a Knight first). 2. Collect resources (or resolve 7 & Robber). 3. Trade, build, and play up to 1 Dev Card per turn.'}
                </p>
              </div>
            </div>
          )}

          {tab === 'costs' && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {[
                { name: t.road, cost: `${CARD_EMOJI.wood} 1  ${CARD_EMOJI.brick} 1`, vp: '—' },
                {
                  name: t.settlement,
                  cost: `${CARD_EMOJI.wood} 1  ${CARD_EMOJI.brick} 1  ${CARD_EMOJI.sheep} 1  ${CARD_EMOJI.wheat} 1`,
                  vp: '+1 VP',
                },
                { name: t.city, cost: `${CARD_EMOJI.wheat} 2  ${CARD_EMOJI.ore} 3`, vp: '+1 VP' },
                ...(!isCK
                  ? [
                      {
                        name: t.devCard,
                        cost: `${CARD_EMOJI.sheep} 1  ${CARD_EMOJI.wheat} 1  ${CARD_EMOJI.ore} 1`,
                        vp: '?',
                      },
                    ]
                  : [
                      { name: t.cityWall, cost: `${CARD_EMOJI.brick} 2`, vp: '+2 Hand' },
                      {
                        name: t.basicKnight,
                        cost: `${CARD_EMOJI.sheep} 1  ${CARD_EMOJI.ore} 1`,
                        vp: 'Lv.1',
                      },
                      { name: t.activateKnight, cost: `${CARD_EMOJI.wheat} 1`, vp: 'Active' },
                      {
                        name: t.promoteKnight,
                        cost: `${CARD_EMOJI.sheep} 1  ${CARD_EMOJI.ore} 1`,
                        vp: '+1 Lv',
                      },
                    ]),
              ].map((item) => (
                <div
                  key={item.name}
                  className="flex items-center justify-between rounded-xl border border-white/10 bg-white/5 px-3 py-2.5"
                >
                  <div>
                    <div className="font-bold text-amber-100">{item.name}</div>
                    <div className="mt-0.5 text-xs text-slate-200" dir="ltr">
                      {item.cost}
                    </div>
                  </div>
                  <span className="rounded-md bg-amber-500/20 px-2 py-0.5 font-mono text-xs font-bold text-amber-200" dir="ltr">
                    {item.vp}
                  </span>
                </div>
              ))}
            </div>
          )}

          {tab === 'barbarians' && isCK && (
            <div className="flex flex-col gap-3 text-xs text-slate-200">
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="mb-1 text-sm font-bold text-amber-200">
                  {lang === 'he' ? 'התקפת הברברים (תחנה 7)' : 'Barbarian Attack (Space 7)'}
                </h4>
                <p>
                  {lang === 'he'
                    ? 'כוח הברברים שווה לסך כל הערים על הלוח (כולל מטרופולינים). כוח קטאן שווה לסך רמות האבירים הפעילים. אם קטאן מנצחת – המוביל מקבל מגן קטאן (+1 נק׳), ובתיקו כל השותפים שולפים קלף פיתוח. אם הברברים מנצחים – בעלי התרומה הנמוכה ביותר (שיש להם עיר רגילה) מאבדים עיר (מטרופולין חסין!). לאחר כל התקפה כל האבירים נכבים.'
                    : 'Barbarian strength = total cities on board (including metropolises). Catan strength = total active knight levels. If Catan wins, sole leader gets Defender of Catan (+1 VP); on a tie, tied players each draw 1 Progress Card. If Barbarians win, lowest contributors with a non-metropolis city lose 1 city (and its wall). Afterward, all knights deactivate.'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="mb-1 text-sm font-bold text-amber-200">
                  {lang === 'he' ? 'חוק 7 לפני התקפת הברברים הראשונה' : 'Rolling 7 Before 1st Attack'}
                </h4>
                <p>
                  {lang === 'he'
                    ? 'שחקנים עם יותר מ-7 קלפים (+2 לכל חומת עיר) כן חייבים לזרוק חצי מקלפיהם, אך השודד אינו זז ואינו גונב עד לאחר ההתקפה הראשונה (קלף Bishop מותר תמיד).'
                    : 'Players over 7 cards (+2 per city wall) still discard half, but the Robber does not move or steal until after the first Barbarian Attack (Bishop still moves the robber anytime).'}
                </p>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/5 p-3">
                <h4 className="mb-1 text-sm font-bold text-amber-200">
                  {lang === 'he' ? 'אבירים (רמות 1–3)' : 'Knights (Levels 1–3)'}
                </h4>
                <p>
                  {lang === 'he'
                    ? 'אביר לא יכול לפעול (לזוז/לעקור/לגרש שודד) באותו תור שבו הופעל. רמה 3 (Mighty) דורשת מצודה (פוליטיקה רמה 3). פעולת אביר מכבה אותו.'
                    : 'A knight cannot move, displace, or chase the robber on the same turn it was activated. Level 3 (Mighty) requires Politics Level 3 (Fortress). Acting deactivates the knight.'}
                </p>
              </div>
            </div>
          )}

          {tab === 'upgrades' && isCK && (
            <div className="flex flex-col gap-3 text-xs text-slate-200">
              {(['trade', 'politics', 'science'] as ImprovementTrack[]).map((tr) => {
                const emoji = tr === 'trade' ? CARD_EMOJI.cloth : tr === 'politics' ? CARD_EMOJI.coin : CARD_EMOJI.paper;
                return (
                  <div key={tr} className={`rounded-xl border p-3 ${deckColorClass[tr]}`}>
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-extrabold">
                        {emoji} {t.tracks[tr]}
                      </span>
                      <span className="font-mono text-[11px]" dir="ltr">
                        1 → 5 {emoji}
                      </span>
                    </div>
                    <div className="mt-2 grid grid-cols-5 gap-1 text-center text-[11px]">
                      {[1, 2, 3, 4, 5].map((lvl) => (
                        <div key={lvl} className="rounded-lg bg-slate-950/40 p-1.5">
                          <div className="font-mono font-bold">L{lvl}</div>
                          <div className="mt-0.5 leading-tight">{t.trackLevels[tr][lvl]}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
              <p className="text-slate-300">
                {lang === 'he'
                  ? 'שליפת קלף פיתוח: כשיצאה קוביית אירועים בצבע המסלול והקובייה האדומה ≤ רמת המסלול + 1. מטרופולין (+2 נק׳, חסין מברברים): ראשון ברמה 4 מקבל; הגעה לרמה 5 גונבת ונועלת לצמיתות.'
                  : 'Progress Card draw: when Event Die matches the track and Red Die <= Track Level + 1. Metropolis (+2 VP, barbarian-immune): first to Level 4 claims it; reaching Level 5 steals and locks it permanently.'}
              </p>
            </div>
          )}

          {tab === 'glossary' && (
            <div className="flex flex-col gap-3">
              {isCK ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute start-2.5 top-2.5 h-4 w-4 text-slate-400" />
                      <input
                        type="text"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder={t.searchCards}
                        className="w-full rounded-xl border border-white/15 bg-slate-950/50 py-2 pe-3 ps-8 text-xs text-white outline-none focus:border-amber-400"
                      />
                    </div>
                    <div className="flex gap-1">
                      {(['all', 'trade', 'politics', 'science'] as const).map((f) => (
                        <button
                          key={f}
                          onClick={() => setDeckFilter(f)}
                          className={`rounded-lg px-2.5 py-1.5 text-xs font-bold ${
                            deckFilter === f
                              ? 'bg-amber-500 text-slate-950'
                              : 'bg-white/10 text-slate-200 hover:bg-white/20'
                          }`}
                        >
                          {f === 'all' ? t.all : t.tracks[f]}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {progressEntries.map((key) => {
                      const spec = PROGRESS_CARD_SPECS[key];
                      const info = t.progressCards[key];
                      return (
                        <div
                          key={key}
                          className={`rounded-xl border p-2.5 ${deckColorClass[spec.deck]}`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-bold">{info.name}</span>
                            <span className="rounded bg-slate-950/50 px-1.5 py-0.5 font-mono text-[10px]" dir="ltr">
                              ×{spec.copies}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-slate-100/90">{info.desc}</p>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {(Object.keys(CLASSIC_DEV_DECK_COUNTS) as ClassicDevCardType[]).map((key) => (
                    <div key={key} className="rounded-xl border border-amber-300/30 bg-amber-500/10 p-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-amber-100">{t.classicCards[key].name}</span>
                        <span className="rounded bg-slate-950/50 px-1.5 py-0.5 font-mono text-xs" dir="ltr">
                          ×{CLASSIC_DEV_DECK_COUNTS[key]}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-200">{t.classicCards[key].desc}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
