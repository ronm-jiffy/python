import React, { Component, useRef, useState } from 'react';
import { BarChart3, Download, Settings, Upload, X } from 'lucide-react';
import type { PlayerStatsRecord, UserSettings } from '../../engine/persistence';
import type { BotSpeed, GameState } from '../../engine/types';
import { TRANSLATIONS, type Lang } from '../i18n/translations';

interface SettingsModalProps {
  settings: UserSettings;
  activeGameState: GameState | null;
  onUpdateSettings: (patch: Partial<UserSettings>) => void;
  onExportSave: () => void;
  onImportSave: (jsonText: string) => boolean;
  onClose: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  activeGameState,
  onUpdateSettings,
  onExportSave,
  onImportSave,
  onClose,
}) => {
  const t = TRANSLATIONS[settings.language];
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [importMsg, setImportMsg] = useState<string | null>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const ok = onImportSave(String(reader.result ?? ''));
      setImportMsg(ok ? t.importSuccess : t.importFailed);
      if (ok) {
        setTimeout(() => onClose(), 650);
      }
    };
    reader.readAsText(file);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm">
      <div className="flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-amber-200/25 bg-[#102b3e] text-stone-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-950/40 px-4 py-3">
          <div className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-amber-300" />
            <h2 className="font-display text-lg font-bold text-amber-100">{t.settings}</h2>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-4 p-4 text-sm">
          {/* Language */}
          <div className="flex items-center justify-between">
            <span className="font-semibold">{t.language}</span>
            <div className="flex gap-1.5">
              {(['he', 'en'] as Lang[]).map((l) => (
                <button
                  key={l}
                  onClick={() => onUpdateSettings({ language: l })}
                  className={`rounded-lg px-3 py-1 text-xs font-bold ${
                    settings.language === l
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-white/10 text-slate-200'
                  }`}
                >
                  {l === 'he' ? 'עברית' : 'English'}
                </button>
              ))}
            </div>
          </div>

          {/* Bot Speed */}
          <div className="flex items-center justify-between">
            <span className="font-semibold">{t.botSpeed}</span>
            <div className="flex gap-1">
              {(
                [
                  ['slow', t.speedSlow],
                  ['normal', t.speedNormal],
                  ['fast', t.speedFast],
                ] as Array<[BotSpeed, string]>
              ).map(([sp, label]) => (
                <button
                  key={sp}
                  onClick={() => onUpdateSettings({ botSpeed: sp })}
                  className={`rounded-lg px-2.5 py-1 text-xs font-bold ${
                    settings.botSpeed === sp
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-white/10 text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Toggles */}
          <label className="flex cursor-pointer items-center justify-between">
            <span className="font-semibold">{t.sound}</span>
            <input
              type="checkbox"
              checked={settings.soundEnabled}
              onChange={(e) => onUpdateSettings({ soundEnabled: e.target.checked })}
              className="h-5 w-5 accent-amber-500"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between">
            <span className="font-semibold">{t.highlightLegal}</span>
            <input
              type="checkbox"
              checked={settings.highlightLegal}
              onChange={(e) => onUpdateSettings({ highlightLegal: e.target.checked })}
              className="h-5 w-5 accent-amber-500"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between">
            <span className="font-semibold">{t.keepScreenAwake}</span>
            <input
              type="checkbox"
              checked={settings.keepScreenAwake}
              onChange={(e) => onUpdateSettings({ keepScreenAwake: e.target.checked })}
              className="h-5 w-5 accent-amber-500"
            />
          </label>

          {/* Export / Import Save JSON */}
          <div className="grid grid-cols-2 gap-2 border-t border-white/10 pt-3">
            <button
              disabled={!activeGameState}
              onClick={onExportSave}
              className="flex items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/10 py-2 text-xs font-bold hover:bg-white/20 disabled:opacity-40"
            >
              <Download className="h-4 w-4" />
              {t.exportSave}
            </button>
            <button
              onClick={() => fileRef.current?.click()}
              className="flex items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-white/10 py-2 text-xs font-bold hover:bg-white/20"
            >
              <Upload className="h-4 w-4" />
              {t.importSave}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json"
              onChange={handleFileChange}
              className="hidden"
            />
          </div>
          {importMsg && (
            <p className="text-center text-xs font-bold text-amber-300">{importMsg}</p>
          )}
        </div>
      </div>
    </div>
  );
};

interface StatsModalProps {
  stats: PlayerStatsRecord;
  lang: Lang;
  onClose: () => void;
}

export const StatsModal: React.FC<StatsModalProps> = ({ stats, lang, onClose }) => {
  const t = TRANSLATIONS[lang];
  const pct = (w: number, p: number) => (p > 0 ? `${Math.round((w / p) * 100)}%` : '—');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 backdrop-blur-sm">
      <div className="flex w-full max-w-md flex-col overflow-hidden rounded-2xl border border-amber-200/25 bg-[#102b3e] text-stone-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 bg-slate-950/40 px-4 py-3">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-5 w-5 text-amber-300" />
            <h2 className="font-display text-lg font-bold text-amber-100">{t.stats}</h2>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-4 text-sm">
          {stats.gamesPlayed === 0 ? (
            <p className="py-6 text-center text-slate-300">{t.noStatsYet}</p>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-xl bg-white/5 p-2.5">
                  <div className="font-mono text-xl font-extrabold text-white">{stats.gamesPlayed}</div>
                  <div className="text-xs text-slate-300">{t.gamesPlayed}</div>
                </div>
                <div className="rounded-xl bg-white/5 p-2.5">
                  <div className="font-mono text-xl font-extrabold text-emerald-300">{stats.wins}</div>
                  <div className="text-xs text-slate-300">{t.wins}</div>
                </div>
                <div className="rounded-xl bg-white/5 p-2.5">
                  <div className="font-mono text-xl font-extrabold text-amber-300">
                    {pct(stats.wins, stats.gamesPlayed)}
                  </div>
                  <div className="text-xs text-slate-300">{t.winRate}</div>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs">
                {(['CLASSIC', 'CITIES_AND_KNIGHTS'] as const).map((m) => (
                  <div key={m} className="flex justify-between py-1">
                    <span className="font-bold">{t.modes[m]}</span>
                    <span className="font-mono" dir="ltr">
                      {stats.byMode[m].wins}/{stats.byMode[m].played} ({pct(stats.byMode[m].wins, stats.byMode[m].played)})
                    </span>
                  </div>
                ))}
              </div>

              <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs">
                {(['easy', 'medium', 'hard'] as const).map((d) => (
                  <div key={d} className="flex justify-between py-1">
                    <span className="font-bold">{t.difficulties[d]}</span>
                    <span className="font-mono" dir="ltr">
                      {stats.byDifficulty[d].wins}/{stats.byDifficulty[d].played} (
                      {pct(stats.byDifficulty[d].wins, stats.byDifficulty[d].played)})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

interface ErrorBoundaryState {
  hasError: boolean;
  errorMsg: string;
}

export class RootErrorBoundary extends Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMsg: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, errorMsg: error.message };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full w-full flex-col items-center justify-center bg-[#0d2436] p-6 text-center text-white">
          <h1 className="font-display text-2xl font-bold text-amber-300">
            אירעה שגיאה בלתי צפויה / Unexpected Error
          </h1>
          <p className="mt-2 max-w-md text-xs text-slate-300">{this.state.errorMsg}</p>
          <button
            onClick={() => window.location.reload()}
            className="mt-5 rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-extrabold text-slate-950"
          >
            חזור לתפריט / Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
