import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export class EconomyDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath?: string) {
    const resolved =
      dbPath ||
      process.env.DB_PATH ||
      path.join(process.cwd(), 'server', 'data', 'penfight.sqlite');
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        auth_provider TEXT NOT NULL,
        google_sub TEXT UNIQUE,
        display_name TEXT NOT NULL,
        token TEXT UNIQUE NOT NULL,
        rs INTEGER NOT NULL DEFAULT 10 CHECK (rs >= 0),
        diamonds INTEGER NOT NULL DEFAULT 0 CHECK (diamonds >= 0),
        daily_streak INTEGER NOT NULL DEFAULT 0,
        last_login_date TEXT,
        last_bailout_at INTEGER NOT NULL DEFAULT 0,
        cpu_wins_today INTEGER NOT NULL DEFAULT 0,
        cpu_wins_date TEXT,
        win_streak INTEGER NOT NULL DEFAULT 0,
        achievements TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ownership (
        user_id TEXT NOT NULL,
        pen_id TEXT NOT NULL,
        unlocked_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, pen_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        tier INTEGER NOT NULL,
        status TEXT NOT NULL,
        p1_id TEXT NOT NULL,
        p2_id TEXT NOT NULL,
        p1_pen_id TEXT NOT NULL,
        p2_pen_id TEXT NOT NULL,
        pot_rs INTEGER NOT NULL DEFAULT 0,
        fee_rs INTEGER NOT NULL DEFAULT 0,
        winner_id TEXT,
        settled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        settled_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS escrow (
        match_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        amount_rs INTEGER NOT NULL CHECK (amount_rs >= 0),
        status TEXT NOT NULL,
        PRIMARY KEY (match_id, user_id),
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        delta_rs INTEGER NOT NULL,
        delta_diamonds INTEGER NOT NULL,
        reason TEXT NOT NULL,
        match_id TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS custom_pens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
    `);
  }

  public transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err;
    }
  }

  public close(): void {
    this.db.close();
  }
}
