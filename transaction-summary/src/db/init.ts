import { getAppConfig } from '../config/env.js';
import { closeDb, getDb } from './index.js';

const config = getAppConfig();
const db = getDb(config.dbPath);

const tables = db
  .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
  .all() as Array<{ name: string }>;

const categoriesCount = db.prepare(`SELECT COUNT(*) AS count FROM categories`).get() as { count: number };

console.log(`✅ SQLite initialized at: ${config.dbPath}`);
console.log(`📦 Tables: ${tables.map((t) => t.name).join(', ')}`);
console.log(`🏷️  Default categories seeded: ${categoriesCount.count}`);

closeDb();
