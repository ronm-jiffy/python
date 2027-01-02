import fs from 'node:fs';
import path from 'node:path';
import {
  CompanyTypes,
  createScraper,
  type ScraperOptions,
  type ScraperScrapingResult,
} from 'israeli-bank-scrapers';
import {
  getAppConfig,
  PROVIDER_LABELS_HE,
  type ProviderCredentials,
  type SupportedProvider,
} from '../config/env.js';
import { getDb } from '../db/index.js';
import {
  analyzeTransaction,
  isBankProvider,
  type AnalyzedTransaction,
  type ScrapedAccount,
} from './analyzer.js';

export interface ScrapeRunOptions {
  monthsBack?: number;
  saveToDb?: boolean;
  saveSnapshot?: boolean;
  includeRawTransaction?: boolean;
  additionalTransactionInformation?: boolean;
  combineInstallments?: boolean;
  onProgress?: (stage: string) => void;
}

export interface ScrapeRunSummary {
  provider: SupportedProvider;
  providerLabel: string;
  success: boolean;
  errorType?: string;
  errorMessage?: string;
  failureScreenshotPath?: string;
  snapshotPath?: string;
  durationMs: number;
  accounts: Array<{
    accountNumber: string;
    balance?: number;
    cardType?: string;
    currency?: string;
    totalTxns: number;
    insertedTxns: number;
    analyzedTxns: AnalyzedTransaction[];
  }>;
}

export async function runProviderScrape(
  providerConfig: ProviderCredentials,
  options: ScrapeRunOptions = {},
): Promise<ScrapeRunSummary> {
  const appConfig = getAppConfig();
  const { provider, credentials } = providerConfig;
  const providerLabel = PROVIDER_LABELS_HE[provider];
  const monthsBack = options.monthsBack ?? appConfig.scrapeMonthsBack;
  const saveToDb = options.saveToDb ?? true;
  const saveSnapshot = options.saveSnapshot ?? true;

  fs.mkdirSync(appConfig.snapshotsDir, { recursive: true });
  fs.mkdirSync(appConfig.debugDir, { recursive: true });

  const startDate = new Date();
  startDate.setMonth(startDate.getMonth() - monthsBack);

  const failureScreenshotPath = path.join(appConfig.debugDir, `${provider}-failure.png`);

  const scraperOptions: ScraperOptions = {
    companyId: provider,
    startDate,
    combineInstallments: options.combineInstallments ?? false,
    showBrowser: appConfig.showBrowser,
    additionalTransactionInformation: options.additionalTransactionInformation ?? false,
    includeRawTransaction: options.includeRawTransaction ?? false,
    storeFailureScreenShotPath: failureScreenshotPath,
    defaultTimeout: 45_000,
    timeout: 60_000,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    ...(appConfig.chromeExecutablePath ? { executablePath: appConfig.chromeExecutablePath } : {}),
  };

  const db = saveToDb ? getDb() : null;
  let syncRunId: number | bigint | null = null;
  if (db) {
    const res = db
      .prepare(`INSERT INTO sync_runs (provider, status) VALUES (?, 'running')`)
      .run(provider);
    syncRunId = res.lastInsertRowid;
  }

  const startedAt = Date.now();
  const scraper = createScraper(scraperOptions);

  if (options.onProgress) {
    scraper.onProgress((_companyId, payload) => {
      options.onProgress?.(payload.type);
    });
  }

  let result: ScraperScrapingResult;
  try {
    result = await scraper.scrape(credentials);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (db && syncRunId != null) {
      db.prepare(
        `UPDATE sync_runs SET finished_at = datetime('now'), status = 'error', error_type = 'EXCEPTION', error_message = ? WHERE id = ?`,
      ).run(errorMessage, syncRunId);
    }
    return {
      provider,
      providerLabel,
      success: false,
      errorType: 'EXCEPTION',
      errorMessage,
      failureScreenshotPath: fs.existsSync(failureScreenshotPath) ? failureScreenshotPath : undefined,
      durationMs: Date.now() - startedAt,
      accounts: [],
    };
  }

  const durationMs = Date.now() - startedAt;

  if (!result.success) {
    if (db && syncRunId != null) {
      db.prepare(
        `UPDATE sync_runs SET finished_at = datetime('now'), status = 'error', error_type = ?, error_message = ? WHERE id = ?`,
      ).run(result.errorType ?? 'UNKNOWN', result.errorMessage ?? '', syncRunId);
    }
    return {
      provider,
      providerLabel,
      success: false,
      errorType: result.errorType,
      errorMessage: result.errorMessage,
      failureScreenshotPath: fs.existsSync(failureScreenshotPath) ? failureScreenshotPath : undefined,
      durationMs,
      accounts: [],
    };
  }

  let snapshotPath: string | undefined;
  if (saveSnapshot) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    snapshotPath = path.join(appConfig.snapshotsDir, `${provider}-${stamp}.json`);
    fs.writeFileSync(snapshotPath, JSON.stringify(result, null, 2), 'utf8');
  }

  const rawAccounts: ScrapedAccount[] = result.accounts ?? [];
  const accountSummaries: ScrapeRunSummary['accounts'] = [];
  let totalFetched = 0;
  let totalInserted = 0;

  // Build category name -> id lookup for suggested system categories
  const categoryIdByName = new Map<string, number>();
  if (db) {
    const rows = db.prepare(`SELECT id, name FROM categories`).all() as Array<{ id: number; name: string }>;
    for (const r of rows) {
      categoryIdByName.set(r.name, r.id);
    }
  }

  for (const acct of rawAccounts) {
    const analyzedTxns = acct.txns.map((txn) => analyzeTransaction(provider, acct.accountNumber, txn));
    totalFetched += analyzedTxns.length;

    let insertedForAccount = 0;
    if (db) {
      const accountType = isBankProvider(provider) ? 'bank' : 'credit_card';
      const displayName = buildDisplayName(provider, acct.accountNumber);

      db.prepare(`
        INSERT INTO accounts (provider, account_number, display_name, account_type, card_type, currency, balance, last_synced_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(provider, account_number) DO UPDATE SET
          card_type = COALESCE(excluded.card_type, accounts.card_type),
          currency = COALESCE(excluded.currency, accounts.currency),
          balance = COALESCE(excluded.balance, accounts.balance),
          last_synced_at = datetime('now')
      `).run(
        provider,
        acct.accountNumber,
        displayName,
        accountType,
        acct.cardType ?? null,
        acct.currency ?? 'ILS',
        acct.balance ?? null,
      );

      const accountRow = db
        .prepare(`SELECT id FROM accounts WHERE provider = ? AND account_number = ?`)
        .get(provider, acct.accountNumber) as { id: number };

      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO transactions (
          dedup_hash, account_id, provider, external_id,
          transaction_date, processed_date, report_month,
          amount, original_amount, original_currency,
          description, memo, provider_category, category_id,
          payment_channel, status, txn_type,
          installment_number, installment_total,
          is_excluded, exclude_reason, is_manual, raw_json
        ) VALUES (
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?,
          ?, ?, 0, ?
        )
      `);

      for (let i = 0; i < analyzedTxns.length; i++) {
        const a = analyzedTxns[i]!;
        const raw = acct.txns[i]!;
        const categoryId = a.suggestedCategoryName ? (categoryIdByName.get(a.suggestedCategoryName) ?? null) : null;

        const info = insertStmt.run(
          a.dedupHash,
          accountRow.id,
          provider,
          raw.identifier != null ? String(raw.identifier) : null,
          a.transactionDate,
          a.processedDate,
          a.reportMonth,
          a.amount,
          a.originalAmount,
          a.originalCurrency,
          a.description,
          a.memo,
          a.providerCategory,
          categoryId,
          a.paymentChannel,
          a.status,
          a.txnType,
          a.installmentNumber,
          a.installmentTotal,
          a.isExcluded ? 1 : 0,
          a.excludeReason,
          options.includeRawTransaction && raw.rawTransaction ? JSON.stringify(raw.rawTransaction) : null,
        );
        if (Number(info.changes) > 0) {
          insertedForAccount++;
        }
      }
      totalInserted += insertedForAccount;
    }

    accountSummaries.push({
      accountNumber: acct.accountNumber,
      balance: acct.balance,
      cardType: acct.cardType,
      currency: acct.currency,
      totalTxns: analyzedTxns.length,
      insertedTxns: insertedForAccount,
      analyzedTxns,
    });
  }

  if (db && syncRunId != null) {
    db.prepare(`
      UPDATE sync_runs
      SET finished_at = datetime('now'),
          status = 'success',
          accounts_count = ?,
          transactions_fetched = ?,
          transactions_inserted = ?
      WHERE id = ?
    `).run(rawAccounts.length, totalFetched, totalInserted, syncRunId);
  }

  return {
    provider,
    providerLabel,
    success: true,
    snapshotPath,
    durationMs,
    accounts: accountSummaries,
  };
}

function buildDisplayName(provider: SupportedProvider, accountNumber: string): string {
  const label = PROVIDER_LABELS_HE[provider];
  if (provider === CompanyTypes.hapoalim) {
    return `${label} (${accountNumber})`;
  }
  const tail = accountNumber.length > 4 ? accountNumber.slice(-4) : accountNumber;
  return `${label} *${tail}`;
}
