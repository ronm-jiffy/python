import 'dotenv/config';
import path from 'node:path';
import { CompanyTypes } from 'israeli-bank-scrapers';

export type SupportedProvider =
  | CompanyTypes.hapoalim
  | CompanyTypes.isracard
  | CompanyTypes.amex
  | CompanyTypes.visaCal
  | CompanyTypes.max;

export const SUPPORTED_PROVIDERS: readonly SupportedProvider[] = [
  CompanyTypes.hapoalim,
  CompanyTypes.isracard,
  CompanyTypes.amex,
  CompanyTypes.visaCal,
  CompanyTypes.max,
] as const;

export const PROVIDER_LABELS_HE: Record<SupportedProvider, string> = {
  [CompanyTypes.hapoalim]: 'בנק הפועלים',
  [CompanyTypes.isracard]: 'ישראכרט',
  [CompanyTypes.amex]: 'אמריקן אקספרס',
  [CompanyTypes.visaCal]: 'כאל',
  [CompanyTypes.max]: 'מקס',
};

export type ProviderCredentials =
  | { provider: CompanyTypes.hapoalim; credentials: { userCode: string; password: string } }
  | { provider: CompanyTypes.isracard; credentials: { id: string; card6Digits: string; password: string } }
  | { provider: CompanyTypes.amex; credentials: { id: string; card6Digits: string; password: string } }
  | { provider: CompanyTypes.visaCal; credentials: { username: string; password: string } }
  | { provider: CompanyTypes.max; credentials: { username: string; password: string } };

function envVal(key: string): string | undefined {
  const v = process.env[key]?.trim();
  return v && v.length > 0 ? v : undefined;
}

export function getAppConfig() {
  const monthsRaw = Number(envVal('SCRAPE_MONTHS_BACK') ?? '2');
  const scrapeMonthsBack = Number.isFinite(monthsRaw) && monthsRaw >= 1 && monthsRaw <= 12 ? monthsRaw : 2;

  const dbPath = path.resolve(process.cwd(), envVal('DB_PATH') ?? './data/transactions.db');
  const dataDir = path.dirname(dbPath);

  return {
    dbPath,
    dataDir,
    snapshotsDir: path.join(dataDir, 'snapshots'),
    debugDir: path.join(dataDir, 'debug'),
    scrapeMonthsBack,
    chromeExecutablePath: envVal('CHROME_EXECUTABLE_PATH'),
    showBrowser: envVal('SHOW_BROWSER') === 'true',
  };
}

export function getProviderCredentials(provider: SupportedProvider): ProviderCredentials | null {
  switch (provider) {
    case CompanyTypes.hapoalim: {
      const userCode = envVal('HAPOALIM_USER_CODE');
      const password = envVal('HAPOALIM_PASSWORD');
      if (userCode && password) {
        return { provider, credentials: { userCode, password } };
      }
      return null;
    }
    case CompanyTypes.isracard: {
      const id = envVal('ISRACARD_ID');
      const card6Digits = envVal('ISRACARD_CARD6');
      const password = envVal('ISRACARD_PASSWORD');
      if (id && card6Digits && password) {
        return { provider, credentials: { id, card6Digits, password } };
      }
      return null;
    }
    case CompanyTypes.amex: {
      const id = envVal('AMEX_ID');
      const card6Digits = envVal('AMEX_CARD6');
      const password = envVal('AMEX_PASSWORD');
      if (id && card6Digits && password) {
        return { provider, credentials: { id, card6Digits, password } };
      }
      return null;
    }
    case CompanyTypes.visaCal: {
      const username = envVal('VISACAL_USERNAME');
      const password = envVal('VISACAL_PASSWORD');
      if (username && password) {
        return { provider, credentials: { username, password } };
      }
      return null;
    }
    case CompanyTypes.max: {
      const username = envVal('MAX_USERNAME');
      const password = envVal('MAX_PASSWORD');
      if (username && password) {
        return { provider, credentials: { username, password } };
      }
      return null;
    }
  }
}

export function getConfiguredProviders(): ProviderCredentials[] {
  const configured: ProviderCredentials[] = [];
  for (const p of SUPPORTED_PROVIDERS) {
    const creds = getProviderCredentials(p);
    if (creds) configured.push(creds);
  }
  return configured;
}

export function parseProviderName(input: string): SupportedProvider | null {
  const normalized = input.trim().toLowerCase();
  const map: Record<string, SupportedProvider> = {
    hapoalim: CompanyTypes.hapoalim,
    poalim: CompanyTypes.hapoalim,
    isracard: CompanyTypes.isracard,
    amex: CompanyTypes.amex,
    visacal: CompanyTypes.visaCal,
    cal: CompanyTypes.visaCal,
    max: CompanyTypes.max,
  };
  return map[normalized] ?? null;
}
