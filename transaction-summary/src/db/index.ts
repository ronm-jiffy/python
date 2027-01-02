import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAppConfig } from '../config/env.js';
import { DEFAULT_CATEGORIES, SCHEMA_SQL } from './schema.js';

let cachedDb: DatabaseSync | null = null;

export function getDb(customPath?: string): DatabaseSync {
  if (cachedDb && !customPath) {
    return cachedDb;
  }

  const dbPath = customPath ?? getAppConfig().dbPath;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  seedDefaultCategories(db);

  if (!customPath) {
    cachedDb = db;
  }
  return db;
}

export function seedDefaultCategories(db: DatabaseSync): void {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO categories (name, kind, color, is_system)
    VALUES (?, ?, ?, 1)
  `);
  for (const cat of DEFAULT_CATEGORIES) {
    stmt.run(cat.name, cat.kind, cat.color);
  }
}

export function closeDb(): void {
  if (cachedDb) {
    cachedDb.close();
    cachedDb = null;
  }
}
