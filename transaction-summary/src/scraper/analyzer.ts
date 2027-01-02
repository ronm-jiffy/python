import crypto from 'node:crypto';
import { CompanyTypes, type ScraperScrapingResult } from 'israeli-bank-scrapers';
import type { SupportedProvider } from '../config/env.js';

export type ScrapedAccount = NonNullable<ScraperScrapingResult['accounts']>[number];
export type ScrapedTransaction = ScrapedAccount['txns'][number];

export type PaymentChannel =
  | 'bank_transfer'
  | 'credit_card'
  | 'bit'
  | 'paybox'
  | 'cash_withdrawal'
  | 'standing_order'
  | 'check'
  | 'manual'
  | 'other';

export interface AnalyzedTransaction {
  dedupHash: string;
  transactionDate: string; // YYYY-MM-DD in Asia/Jerusalem
  processedDate: string; // YYYY-MM-DD in Asia/Jerusalem
  reportMonth: string; // YYYY-MM derived from transactionDate
  amount: number;
  originalAmount: number;
  originalCurrency: string;
  description: string;
  memo: string | null;
  providerCategory: string | null;
  paymentChannel: PaymentChannel;
  status: 'completed' | 'pending';
  txnType: 'normal' | 'installments';
  installmentNumber: number | null;
  installmentTotal: number | null;
  isExcluded: boolean;
  excludeReason: string | null;
  suggestedCategoryName: string | null;
}

const ISRAEL_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jerusalem',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Converts an ISO timestamp from israeli-bank-scrapers into YYYY-MM-DD in Israel local time.
 * Prevents midnight-UTC off-by-one-day bugs (e.g. 2026-12-31T22:00:00Z -> 2027-01-01).
 */
export function toIsraelDate(isoDate: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    return isoDate.slice(0, 10);
  }
  return ISRAEL_DATE_FMT.format(parsed);
}

const CREDIT_CARD_SETTLEMENT_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'ישראכרט', regex: /ישראכרט|isracard/i },
  { label: 'אמריקן אקספרס', regex: /אמריקן|אמקס|amex|american\s*express/i },
  { label: 'כאל', regex: /כ\.?א\.?ל|ויזה\s*כאל|visa\s*cal|cal\b/i },
  { label: 'מקס', regex: /\bmax\b|מקס\s*איט|מקס\b|לאומי\s*קארד/i },
  { label: 'דיינרס', regex: /דיינרס|diners/i },
  { label: 'חיוב כרטיס אשראי', regex: /חיוב\s*כרטיס|כרטיס\s*אשראי|חיוב\s*אשראי/i },
];

const BIT_REGEX = /(?:^|[\s\-/])(ביט|bit)(?:$|[\s\-/.])|העברה\s*ב?ביט|bit\s*transfer/i;
const PAYBOX_REGEX = /פייבוקס|פיי\s*בוקס|paybox/i;
const CASH_REGEX = /משיכת\s*מזומן|כספומט|בנקט|מכשיר\s*אוטומטי|atm\b/i;
const SALARY_REGEX = /משכורת|שכר\s*עבודה/i;
const STANDING_ORDER_REGEX = /הוראת\s*קבע|הו"ק|הרשאה\s*לחיוב/i;
const TRANSFER_REGEX = /העברה|העב'\s|זכוי\s*העברה|הע\.\s*בנק/i;
const CHECK_REGEX = /שיק|צ'ק|המחאה/i;

export function detectCardSettlementMatch(text: string): string | null {
  for (const { label, regex } of CREDIT_CARD_SETTLEMENT_PATTERNS) {
    if (regex.test(text)) {
      return label;
    }
  }
  return null;
}

export function isBankProvider(provider: SupportedProvider): boolean {
  return provider === CompanyTypes.hapoalim;
}

export function computeDedupHash(params: {
  provider: string;
  accountNumber: string;
  transactionDate: string;
  processedDate: string;
  amount: number;
  description: string;
  identifier?: string | number;
  installmentNumber?: number | null;
  installmentTotal?: number | null;
}): string {
  const parts = [
    params.provider,
    params.accountNumber,
    params.transactionDate,
    params.processedDate,
    params.amount.toFixed(2),
    params.description.trim().replace(/\s+/g, ' '),
    params.identifier != null ? String(params.identifier) : '',
    params.installmentNumber != null ? `${params.installmentNumber}/${params.installmentTotal ?? ''}` : '',
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}

export function analyzeTransaction(
  provider: SupportedProvider,
  accountNumber: string,
  txn: ScrapedTransaction,
): AnalyzedTransaction {
  const transactionDate = toIsraelDate(txn.date);
  const processedDate = toIsraelDate(txn.processedDate || txn.date);
  const reportMonth = transactionDate.slice(0, 7);

  const description = (txn.description ?? '').trim();
  const memo = txn.memo?.trim() ? txn.memo.trim() : null;
  const combinedText = `${description} ${memo ?? ''}`;

  const isBank = isBankProvider(provider);
  let paymentChannel: PaymentChannel = isBank ? 'other' : 'credit_card';
  let isExcluded = false;
  let excludeReason: string | null = null;
  let suggestedCategoryName: string | null = null;

  if (isBank) {
    const cardMatch = detectCardSettlementMatch(combinedText);
    if (cardMatch && txn.chargedAmount < 0) {
      paymentChannel = 'credit_card';
      isExcluded = true;
      excludeReason = `חיוב חודשי מרוכז (${cardMatch}) - מוחרג למניעת כפילות מול פירוט האשראי`;
    } else if (BIT_REGEX.test(combinedText)) {
      paymentChannel = 'bit';
      suggestedCategoryName = txn.chargedAmount >= 0 ? 'העברות נכנסות' : 'העברות וביט/פייבוקס';
    } else if (PAYBOX_REGEX.test(combinedText)) {
      paymentChannel = 'paybox';
      suggestedCategoryName = txn.chargedAmount >= 0 ? 'העברות נכנסות' : 'העברות וביט/פייבוקס';
    } else if (CASH_REGEX.test(combinedText)) {
      paymentChannel = 'cash_withdrawal';
      suggestedCategoryName = 'מזומן';
    } else if (SALARY_REGEX.test(combinedText) && txn.chargedAmount > 0) {
      paymentChannel = 'bank_transfer';
      suggestedCategoryName = 'משכורת';
    } else if (STANDING_ORDER_REGEX.test(combinedText)) {
      paymentChannel = 'standing_order';
    } else if (CHECK_REGEX.test(combinedText)) {
      paymentChannel = 'check';
    } else if (TRANSFER_REGEX.test(combinedText)) {
      paymentChannel = 'bank_transfer';
      if (txn.chargedAmount > 0) {
        suggestedCategoryName = 'העברות נכנסות';
      }
    }
  } else {
    // Credit card transaction
    if (BIT_REGEX.test(combinedText)) {
      paymentChannel = 'bit';
      suggestedCategoryName = txn.chargedAmount >= 0 ? 'החזרים וזיכויים' : 'העברות וביט/פייבוקס';
    } else if (PAYBOX_REGEX.test(combinedText)) {
      paymentChannel = 'paybox';
      suggestedCategoryName = txn.chargedAmount >= 0 ? 'החזרים וזיכויים' : 'העברות וביט/פייבוקס';
    } else if (CASH_REGEX.test(combinedText)) {
      paymentChannel = 'cash_withdrawal';
      suggestedCategoryName = 'מזומן';
    }
  }

  const installmentNumber = txn.installments?.number ?? null;
  const installmentTotal = txn.installments?.total ?? null;

  const dedupHash = computeDedupHash({
    provider,
    accountNumber,
    transactionDate,
    processedDate,
    amount: txn.chargedAmount,
    description,
    identifier: txn.identifier,
    installmentNumber,
    installmentTotal,
  });

  return {
    dedupHash,
    transactionDate,
    processedDate,
    reportMonth,
    amount: txn.chargedAmount,
    originalAmount: txn.originalAmount,
    originalCurrency: txn.originalCurrency || 'ILS',
    description,
    memo,
    providerCategory: txn.category?.trim() ? txn.category.trim() : null,
    paymentChannel,
    status: txn.status === 'pending' ? 'pending' : 'completed',
    txnType: txn.type === 'installments' ? 'installments' : 'normal',
    installmentNumber,
    installmentTotal,
    isExcluded,
    excludeReason,
    suggestedCategoryName,
  };
}
