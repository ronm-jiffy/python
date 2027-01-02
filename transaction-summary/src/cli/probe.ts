import {
  getConfiguredProviders,
  getProviderCredentials,
  parseProviderName,
  PROVIDER_LABELS_HE,
  SUPPORTED_PROVIDERS,
  type ProviderCredentials,
} from '../config/env.js';
import { closeDb } from '../db/index.js';
import { isBankProvider, type PaymentChannel } from '../scraper/analyzer.js';
import { runProviderScrape, type ScrapeRunSummary } from '../scraper/runner.js';

interface CliArgs {
  provider?: string;
  months?: number;
  noDb: boolean;
  raw: boolean;
  extraInfo: boolean;
  combineInstallments: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    noDb: false,
    raw: false,
    extraInfo: false,
    combineInstallments: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--no-db') {
      args.noDb = true;
    } else if (token === '--raw') {
      args.raw = true;
    } else if (token === '--extra-info') {
      args.extraInfo = true;
    } else if (token === '--combine-installments') {
      args.combineInstallments = true;
    } else if ((token === '--provider' || token === '-p') && argv[i + 1]) {
      args.provider = argv[++i];
    } else if ((token === '--months' || token === '-m') && argv[i + 1]) {
      const m = Number(argv[++i]);
      if (Number.isFinite(m) && m >= 1 && m <= 12) {
        args.months = m;
      }
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`
שימוש: pnpm scrape:probe [אפשרויות]

אפשרויות:
  -p, --provider <name>     בדיקת מוסד בודד: hapoalim | isracard | amex | cal | max
  -m, --months <n>          כמה חודשים אחורה למשוך (ברירת מחדל: SCRAPE_MONTHS_BACK או 2)
      --no-db               בדיקה בלבד ללא שמירה ב-SQLite
      --extra-info          משיכת מידע מורחב לכל תנועה (איטי יותר, כולל פירוט נוסף)
      --raw                 שמירת אובייקט ה-rawTransaction בצילום המצב
      --combine-installments איחוד תשלומים לתאריך העסקה (ברירת מחדל: מפוצל לפי תשלום)
  -h, --help                הצגת עזרה זו
`);
}

function formatILS(amount: number): string {
  const sign = amount > 0 ? '+' : '';
  return `${sign}${amount.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₪`;
}

const CHANNEL_LABELS_HE: Record<PaymentChannel, string> = {
  credit_card: 'כרטיס אשראי',
  bit: 'ביט (Bit)',
  paybox: 'פייבוקס (PayBox)',
  cash_withdrawal: 'משיכת מזומן',
  bank_transfer: 'העברה בנקאית',
  standing_order: 'הוראת קבע',
  check: 'שיק',
  manual: 'ידני',
  other: 'אחר',
};

function printSummary(summary: ScrapeRunSummary): void {
  console.log('\n' + '='.repeat(72));
  console.log(`🏦 ${summary.providerLabel} (${summary.provider}) — ${(summary.durationMs / 1000).toFixed(1)}s`);
  console.log('='.repeat(72));

  if (!summary.success) {
    console.log(`❌ נכשל: [${summary.errorType ?? 'UNKNOWN'}] ${summary.errorMessage ?? 'ללא פירוט'}`);
    if (summary.failureScreenshotPath) {
      console.log(`📸 צילום מסך לדיבאג נשמר ב: ${summary.failureScreenshotPath}`);
    }
    return;
  }

  console.log(`✅ הצליח! נמצאו ${summary.accounts.length} חשבונות/כרטיסים.`);
  if (summary.snapshotPath) {
    console.log(`💾 צילום מצב גולמי (לוקאלי, מחוץ ל-Git): ${summary.snapshotPath}`);
  }

  const isBank = isBankProvider(summary.provider);

  for (const acct of summary.accounts) {
    console.log('\n' + '-'.repeat(60));
    const balanceStr = acct.balance != null ? ` | יתרה: ${formatILS(acct.balance)}` : '';
    const cardTypeStr = acct.cardType ? ` | סוג: ${acct.cardType}` : '';
    console.log(`📌 חשבון/כרטיס: ${acct.accountNumber}${balanceStr}${cardTypeStr}`);
    console.log(`   סה"כ תנועות שנמשכו: ${acct.totalTxns} (חדשות שנשמרו ל-DB: ${acct.insertedTxns})`);

    if (acct.analyzedTxns.length === 0) continue;

    const dates = acct.analyzedTxns.map((t) => t.transactionDate).sort();
    console.log(`   טווח תאריכים: ${dates[0]} עד ${dates[dates.length - 1]}`);

    // Group by channel
    const byChannel = new Map<PaymentChannel, { count: number; total: number }>();
    for (const t of acct.analyzedTxns) {
      const entry = byChannel.get(t.paymentChannel) ?? { count: 0, total: 0 };
      entry.count++;
      entry.total += t.amount;
      byChannel.set(t.paymentChannel, entry);
    }

    console.log('   פילוח לפי ערוץ שזוהה:');
    for (const [channel, stats] of byChannel.entries()) {
      console.log(`     • ${CHANNEL_LABELS_HE[channel]}: ${stats.count} תנועות (${formatILS(stats.total)})`);
    }

    // For Hapoalim checking account: highlight credit card lump-sum charges so we know which cards are billed!
    if (isBank) {
      const cardSettlements = acct.analyzedTxns.filter((t) => t.isExcluded && t.paymentChannel === 'credit_card');
      if (cardSettlements.length > 0) {
        console.log('\n   💳 חיובי חברות אשראי שזוהו בעו"ש (יוחרגו אוטומטית למניעת כפילות):');
        for (const t of cardSettlements) {
          console.log(`     - ${t.transactionDate} | ${formatILS(t.amount)} | ${t.description}${t.memo ? ` (${t.memo})` : ''}`);
        }
      } else {
        console.log('\n   💳 לא זוהו חיובי אשראי מרוכזים בעו"ש בטווח התאריכים שנמשך.');
      }

      const bitPaybox = acct.analyzedTxns.filter((t) => t.paymentChannel === 'bit' || t.paymentChannel === 'paybox');
      if (bitPaybox.length > 0) {
        console.log(`\n   📱 תנועות ביט/פייבוקס שזוהו (${bitPaybox.length}, מוצגות עד 10):`);
        for (const t of bitPaybox.slice(0, 10)) {
          console.log(`     - ${t.transactionDate} | ${formatILS(t.amount)} | ${t.description}${t.memo ? ` | ${t.memo}` : ''}`);
        }
      }

      const cashTxns = acct.analyzedTxns.filter((t) => t.paymentChannel === 'cash_withdrawal');
      if (cashTxns.length > 0) {
        console.log(`\n   💵 משיכות מזומן שזוהו (ישויכו לקטגוריית "מזומן"):`);
        for (const t of cashTxns) {
          console.log(`     - ${t.transactionDate} | ${formatILS(t.amount)} | ${t.description}`);
        }
      }
    } else {
      // For credit card providers: show installment counts and sample transactions
      const installments = acct.analyzedTxns.filter((t) => t.txnType === 'installments');
      console.log(`   עסקאות בתשלומים: ${installments.length}`);

      const withProviderCat = acct.analyzedTxns.filter((t) => t.providerCategory);
      if (withProviderCat.length > 0) {
        const cats = [...new Set(withProviderCat.map((t) => t.providerCategory!))];
        console.log(`   קטגוריות מהחברה (${cats.length}): ${cats.slice(0, 8).join(', ')}${cats.length > 8 ? '...' : ''}`);
      }
    }

    console.log('\n   דוגמת 5 תנועות אחרונות:');
    const recent = [...acct.analyzedTxns]
      .sort((a, b) => b.transactionDate.localeCompare(a.transactionDate))
      .slice(0, 5);
    for (const t of recent) {
      const inst = t.installmentNumber ? ` [תשלום ${t.installmentNumber}/${t.installmentTotal}]` : '';
      const excl = t.isExcluded ? ' [מוחרג]' : '';
      console.log(
        `     - ${t.transactionDate} | ${formatILS(t.amount)} | ${t.description}${inst}${excl}`,
      );
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  let targets: ProviderCredentials[] = [];

  if (args.provider) {
    const parsed = parseProviderName(args.provider);
    if (!parsed) {
      console.error(`❌ מוסד לא מוכר: "${args.provider}". אפשרויות: ${SUPPORTED_PROVIDERS.join(', ')}`);
      process.exitCode = 1;
      return;
    }
    const creds = getProviderCredentials(parsed);
    if (!creds) {
      console.error(`❌ חסרים פרטי התחברות ב-.env עבור ${PROVIDER_LABELS_HE[parsed]} (${parsed}).`);
      console.error(`   העתק את .env.example אל .env ומלא את המשתנים המתאימים.`);
      process.exitCode = 1;
      return;
    }
    targets = [creds];
  } else {
    targets = getConfiguredProviders();
    if (targets.length === 0) {
      console.log('⚠️  לא נמצאו פרטי התחברות מוגדרים בקובץ .env.');
      console.log('   1. העתק את הקובץ: cp .env.example .env');
      console.log('   2. מלא בשלב ראשון את HAPOALIM_USER_CODE ו-HAPOALIM_PASSWORD');
      console.log('   3. הרץ: pnpm scrape:probe --provider hapoalim');
      process.exitCode = 1;
      return;
    }
  }

  console.log(`🚀 מתחיל בדיקת משיכה עבור: ${targets.map((t) => PROVIDER_LABELS_HE[t.provider]).join(', ')}`);

  for (const target of targets) {
    const label = PROVIDER_LABELS_HE[target.provider];
    const summary = await runProviderScrape(target, {
      monthsBack: args.months,
      saveToDb: !args.noDb,
      saveSnapshot: true,
      includeRawTransaction: args.raw,
      additionalTransactionInformation: args.extraInfo,
      combineInstallments: args.combineInstallments,
      onProgress: (stage) => {
        console.log(`   [${label}] -> ${stage}`);
      },
    });
    printSummary(summary);
  }
}

main()
  .catch((err) => {
    console.error('❌ שגיאה לא צפויה:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    closeDb();
  });
