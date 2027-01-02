export const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  account_number TEXT NOT NULL,
  display_name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('bank', 'credit_card', 'manual')),
  card_type TEXT,
  currency TEXT NOT NULL DEFAULT 'ILS',
  balance REAL,
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(provider, account_number)
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'expense')),
  color TEXT NOT NULL DEFAULT '#64748b',
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedup_hash TEXT NOT NULL UNIQUE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT,
  transaction_date TEXT NOT NULL,
  processed_date TEXT NOT NULL,
  report_month TEXT NOT NULL,
  amount REAL NOT NULL,
  original_amount REAL NOT NULL,
  original_currency TEXT NOT NULL DEFAULT 'ILS',
  description TEXT NOT NULL,
  memo TEXT,
  provider_category TEXT,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  payment_channel TEXT NOT NULL DEFAULT 'other' CHECK (
    payment_channel IN (
      'bank_transfer',
      'credit_card',
      'bit',
      'paybox',
      'cash_withdrawal',
      'standing_order',
      'check',
      'manual',
      'other'
    )
  ),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'pending')),
  txn_type TEXT NOT NULL DEFAULT 'normal' CHECK (txn_type IN ('normal', 'installments')),
  installment_number INTEGER,
  installment_total INTEGER,
  is_excluded INTEGER NOT NULL DEFAULT 0,
  exclude_reason TEXT,
  is_manual INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  raw_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_report_month ON transactions(report_month);
CREATE INDEX IF NOT EXISTS idx_transactions_account_id ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_transactions_category_id ON transactions(category_id);
CREATE INDEX IF NOT EXISTS idx_transactions_excluded ON transactions(is_excluded);

CREATE TABLE IF NOT EXISTS categorization_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_pattern TEXT NOT NULL,
  match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('contains', 'exact', 'regex')),
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  priority INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(match_pattern, match_type)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'error')),
  accounts_count INTEGER NOT NULL DEFAULT 0,
  transactions_fetched INTEGER NOT NULL DEFAULT 0,
  transactions_inserted INTEGER NOT NULL DEFAULT 0,
  error_type TEXT,
  error_message TEXT
);
`;

export interface DefaultCategory {
  name: string;
  kind: 'income' | 'expense';
  color: string;
}

export const DEFAULT_CATEGORIES: readonly DefaultCategory[] = [
  // Income
  { name: 'משכורת', kind: 'income', color: '#16a34a' },
  { name: 'העברות נכנסות', kind: 'income', color: '#22c55e' },
  { name: 'החזרים וזיכויים', kind: 'income', color: '#10b981' },
  { name: 'הכנסה אחרת', kind: 'income', color: '#059669' },

  // Expenses
  { name: 'דיור ומשכנתא', kind: 'expense', color: '#ef4444' },
  { name: 'מזון וסופר', kind: 'expense', color: '#f97316' },
  { name: 'מסעדות ובתי קפה', kind: 'expense', color: '#f59e0b' },
  { name: 'תחבורה ודלק', kind: 'expense', color: '#eab308' },
  { name: 'חשבונות ותקשורת', kind: 'expense', color: '#3b82f6' },
  { name: 'בריאות וביטוחים', kind: 'expense', color: '#06b6d4' },
  { name: 'קניות וביגוד', kind: 'expense', color: '#8b5cf6' },
  { name: 'בילויים ופנאי', kind: 'expense', color: '#ec4899' },
  { name: 'חינוך וילדים', kind: 'expense', color: '#6366f1' },
  { name: 'מזומן', kind: 'expense', color: '#14b8a6' },
  { name: 'העברות וביט/פייבוקס', kind: 'expense', color: '#a855f7' },
  { name: 'עמלות ובנק', kind: 'expense', color: '#64748b' },
  { name: 'אחר', kind: 'expense', color: '#94a3b8' },
];
