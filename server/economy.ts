import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EconomyDatabase } from './db.ts';

export const VALID_BET_TIERS = [0, 10, 20, 50, 100] as const;
export type BetTier = (typeof VALID_BET_TIERS)[number];

export const STARTER_PEN_ID = 'flair-hauser-xo';
export const STARTER_RS = 10;
export const CPU_WIN_REWARD_RS = 5;
export const CPU_DAILY_CAP_RS = 50;
export const DAILY_LOGIN_RS = 10;
export const BAILOUT_RS = 10;
export const BAILOUT_COOLDOWN_MS = 30 * 60 * 1000;
export const FEE_RATE = 0.05;
export const PEN_LAB_COST_DIAMONDS = 50;

export interface PenCatalogEntry {
  id: string;
  brand: string;
  model: string;
  type: string;
  priceRs: number;
  priceDiamonds: number;
  lengthMm: number;
  diameterMm: number;
  massGrams: number;
  centerOfMassOffset: number;
  friction: number;
  restitution: number;
  rollDamping?: number;
  angularDamping?: number;
  shape?: string;
}

export interface UserProfile {
  id: string;
  authProvider: 'guest' | 'google';
  displayName: string;
  token: string;
  rs: number;
  diamonds: number;
  dailyStreak: number;
  winStreak: number;
  cpuWinsToday: number;
  lastBailoutAt: number;
  ownedPens: string[];
  customPens: PenCatalogEntry[];
  achievements: string[];
}

export interface MatchSettlementResult {
  matchId: string;
  winnerId: string;
  loserId: string;
  potRs: number;
  feeRs: number;
  payoutRs: number;
  bonusDiamonds: number;
}

export class EconomyService {
  private readonly economyDb: EconomyDatabase;
  private readonly pensById = new Map<string, PenCatalogEntry>();

  constructor(economyDb: EconomyDatabase, pensJsonPath?: string) {
    this.economyDb = economyDb;
    const resolvedPens =
      pensJsonPath || path.join(process.cwd(), 'public', 'pens.json');
    const raw = JSON.parse(fs.readFileSync(resolvedPens, 'utf8')) as PenCatalogEntry[];
    for (const p of raw) {
      this.pensById.set(p.id, {
        ...p,
        priceRs: p.priceRs ?? 0,
        priceDiamonds: p.priceDiamonds ?? 0,
      });
    }
  }

  public getPen(penId: string): PenCatalogEntry | undefined {
    const builtIn = this.pensById.get(penId);
    if (builtIn) return builtIn;
    const customRow = this.economyDb.db
      .prepare(`SELECT config_json FROM custom_pens WHERE id = ?`)
      .get(penId) as { config_json: string } | undefined;
    if (customRow) {
      return JSON.parse(customRow.config_json) as PenCatalogEntry;
    }
    return undefined;
  }

  public getTodayStr(nowMs = Date.now()): string {
    return new Date(nowMs).toISOString().slice(0, 10);
  }

  public getYesterdayStr(nowMs = Date.now()): string {
    return new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
  }

  public createGuestUser(displayName?: string): UserProfile {
    const id = `usr_${crypto.randomUUID()}`;
    const token = crypto.randomBytes(24).toString('hex');
    const name = (displayName || `Player_${id.slice(4, 8).toUpperCase()}`).slice(0, 24);
    const now = Date.now();

    return this.economyDb.transaction(() => {
      this.economyDb.db
        .prepare(
          `INSERT INTO users (id, auth_provider, display_name, token, rs, diamonds, created_at)
           VALUES (?, 'guest', ?, ?, ?, 0, ?)`
        )
        .run(id, name, token, STARTER_RS, now);

      this.economyDb.db
        .prepare(`INSERT INTO ownership (user_id, pen_id, unlocked_at) VALUES (?, ?, ?)`)
        .run(id, STARTER_PEN_ID, now);

      this.logLedger(id, STARTER_RS, 0, 'starter_grant', null, now);
      return this.getUserProfile(id)!;
    });
  }

  public loginOrCreateGoogle(googleSub: string, displayName: string): UserProfile {
    const cleanSub = googleSub.trim();
    if (!cleanSub) throw new Error('Invalid Google subject');

    const existing = this.economyDb.db
      .prepare(`SELECT id FROM users WHERE google_sub = ?`)
      .get(cleanSub) as { id: string } | undefined;

    if (existing) {
      return this.getUserProfile(existing.id)!;
    }

    const id = `usr_${crypto.randomUUID()}`;
    const token = crypto.randomBytes(24).toString('hex');
    const name = (displayName || 'Google Player').slice(0, 24);
    const now = Date.now();

    return this.economyDb.transaction(() => {
      this.economyDb.db
        .prepare(
          `INSERT INTO users (id, auth_provider, google_sub, display_name, token, rs, diamonds, created_at)
           VALUES (?, 'google', ?, ?, ?, ?, 0, ?)`
        )
        .run(id, cleanSub, name, token, STARTER_RS, now);

      this.economyDb.db
        .prepare(`INSERT INTO ownership (user_id, pen_id, unlocked_at) VALUES (?, ?, ?)`)
        .run(id, STARTER_PEN_ID, now);

      this.logLedger(id, STARTER_RS, 0, 'starter_grant', null, now);
      return this.getUserProfile(id)!;
    });
  }

  public getUserByToken(token: string): UserProfile | null {
    if (!token) return null;
    const row = this.economyDb.db
      .prepare(`SELECT id FROM users WHERE token = ?`)
      .get(token) as { id: string } | undefined;
    if (!row) return null;
    return this.getUserProfile(row.id);
  }

  public getUserProfile(userId: string): UserProfile | null {
    const row = this.economyDb.db
      .prepare(`SELECT * FROM users WHERE id = ?`)
      .get(userId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const ownedRows = this.economyDb.db
      .prepare(`SELECT pen_id FROM ownership WHERE user_id = ?`)
      .all(userId) as { pen_id: string }[];

    const customRows = this.economyDb.db
      .prepare(`SELECT config_json FROM custom_pens WHERE user_id = ?`)
      .all(userId) as { config_json: string }[];

    const today = this.getTodayStr();
    const cpuWinsToday = row.cpu_wins_date === today ? Number(row.cpu_wins_today) : 0;

    return {
      id: String(row.id),
      authProvider: row.auth_provider as 'guest' | 'google',
      displayName: String(row.display_name),
      token: String(row.token),
      rs: Number(row.rs),
      diamonds: Number(row.diamonds),
      dailyStreak: Number(row.daily_streak),
      winStreak: Number(row.win_streak),
      cpuWinsToday,
      lastBailoutAt: Number(row.last_bailout_at),
      ownedPens: ownedRows.map((r) => r.pen_id),
      customPens: customRows.map((r) => JSON.parse(r.config_json) as PenCatalogEntry),
      achievements: JSON.parse(String(row.achievements || '[]')),
    };
  }

  public userOwnsPen(userId: string, penId: string): boolean {
    const row = this.economyDb.db
      .prepare(`SELECT 1 FROM ownership WHERE user_id = ? AND pen_id = ?`)
      .get(userId, penId);
    return Boolean(row);
  }

  public claimDailyLogin(userId: string, nowMs = Date.now()): {
    grantedRs: number;
    grantedDiamonds: number;
    streak: number;
    alreadyClaimed: boolean;
  } {
    const today = this.getTodayStr(nowMs);
    const yesterday = this.getYesterdayStr(nowMs);

    return this.economyDb.transaction(() => {
      const user = this.economyDb.db
        .prepare(`SELECT rs, diamonds, daily_streak, last_login_date FROM users WHERE id = ?`)
        .get(userId) as { rs: number; diamonds: number; daily_streak: number; last_login_date: string | null } | undefined;

      if (!user) throw new Error('User not found');
      if (user.last_login_date === today) {
        return { grantedRs: 0, grantedDiamonds: 0, streak: user.daily_streak, alreadyClaimed: true };
      }

      const nextStreak = user.last_login_date === yesterday ? user.daily_streak + 1 : 1;
      const bonusDiamond = nextStreak % 7 === 0 ? 1 : 0;

      this.economyDb.db
        .prepare(
          `UPDATE users SET rs = rs + ?, diamonds = diamonds + ?, daily_streak = ?, last_login_date = ? WHERE id = ?`
        )
        .run(DAILY_LOGIN_RS, bonusDiamond, nextStreak, today, userId);

      this.logLedger(userId, DAILY_LOGIN_RS, 0, 'daily_login', null, nowMs);
      if (bonusDiamond > 0) {
        this.logLedger(userId, 0, bonusDiamond, 'daily_streak_7', null, nowMs);
      }

      return {
        grantedRs: DAILY_LOGIN_RS,
        grantedDiamonds: bonusDiamond,
        streak: nextStreak,
        alreadyClaimed: false,
      };
    });
  }

  public claimBailout(userId: string, nowMs = Date.now()): { grantedRs: number } {
    return this.economyDb.transaction(() => {
      const user = this.economyDb.db
        .prepare(`SELECT rs, last_bailout_at FROM users WHERE id = ?`)
        .get(userId) as { rs: number; last_bailout_at: number } | undefined;

      if (!user) throw new Error('User not found');
      if (user.rs >= 10) {
        throw new Error('Bailout only available when balance is below 10 Rs');
      }
      const elapsed = nowMs - user.last_bailout_at;
      if (user.last_bailout_at > 0 && elapsed < BAILOUT_COOLDOWN_MS) {
        const minsLeft = Math.ceil((BAILOUT_COOLDOWN_MS - elapsed) / 60000);
        throw new Error(`Bailout on cooldown (${minsLeft}m remaining)`);
      }

      this.economyDb.db
        .prepare(`UPDATE users SET rs = rs + ?, last_bailout_at = ? WHERE id = ?`)
        .run(BAILOUT_RS, nowMs, userId);
      this.logLedger(userId, BAILOUT_RS, 0, 'broke_bailout', null, nowMs);
      return { grantedRs: BAILOUT_RS };
    });
  }

  public recordCpuWin(userId: string, nowMs = Date.now()): { grantedRs: number; capped: boolean } {
    const today = this.getTodayStr(nowMs);
    return this.economyDb.transaction(() => {
      const user = this.economyDb.db
        .prepare(`SELECT cpu_wins_today, cpu_wins_date FROM users WHERE id = ?`)
        .get(userId) as { cpu_wins_today: number; cpu_wins_date: string | null } | undefined;

      if (!user) throw new Error('User not found');
      const currentWins = user.cpu_wins_date === today ? user.cpu_wins_today : 0;
      if (currentWins * CPU_WIN_REWARD_RS >= CPU_DAILY_CAP_RS) {
        return { grantedRs: 0, capped: true };
      }

      this.economyDb.db
        .prepare(`UPDATE users SET rs = rs + ?, cpu_wins_today = ?, cpu_wins_date = ? WHERE id = ?`)
        .run(CPU_WIN_REWARD_RS, currentWins + 1, today, userId);

      this.logLedger(userId, CPU_WIN_REWARD_RS, 0, 'cpu_win', null, nowMs);
      return { grantedRs: CPU_WIN_REWARD_RS, capped: false };
    });
  }

  public buyPen(userId: string, penId: string, nowMs = Date.now()): UserProfile {
    const pen = this.pensById.get(penId);
    if (!pen) throw new Error('Unknown pen');

    return this.economyDb.transaction(() => {
      if (this.userOwnsPen(userId, penId)) {
        throw new Error('Pen already owned');
      }

      const user = this.economyDb.db
        .prepare(`SELECT rs, diamonds FROM users WHERE id = ?`)
        .get(userId) as { rs: number; diamonds: number } | undefined;

      if (!user) throw new Error('User not found');
      if (user.rs < pen.priceRs) throw new Error('Insufficient Rs balance');
      if (user.diamonds < pen.priceDiamonds) throw new Error('Insufficient Diamonds balance');

      this.economyDb.db
        .prepare(`UPDATE users SET rs = rs - ?, diamonds = diamonds - ? WHERE id = ?`)
        .run(pen.priceRs, pen.priceDiamonds, userId);

      this.economyDb.db
        .prepare(`INSERT INTO ownership (user_id, pen_id, unlocked_at) VALUES (?, ?, ?)`)
        .run(userId, penId, nowMs);

      this.logLedger(userId, -pen.priceRs, -pen.priceDiamonds, `shop_purchase:${penId}`, null, nowMs);
      return this.getUserProfile(userId)!;
    });
  }

  public forgeCustomPen(
    userId: string,
    draft: Partial<PenCatalogEntry>,
    nowMs = Date.now()
  ): { user: UserProfile; pen: PenCatalogEntry } {
    const brand = String(draft.brand || 'Custom').trim().slice(0, 24) || 'Custom';
    const model = String(draft.model || 'Lab Pen').trim().slice(0, 32) || 'Lab Pen';
    const type = ['ball', 'gel', 'fountain', 'roller', 'pencil', 'marker'].includes(String(draft.type))
      ? String(draft.type)
      : 'ball';
    const lengthMm = Math.min(200, Math.max(80, Number(draft.lengthMm) || 142));
    const diameterMm = Math.min(20, Math.max(5, Number(draft.diameterMm) || 9.4));
    const massGrams = Math.min(35, Math.max(3, Number(draft.massGrams) || 10));

    const slug = `${brand}-${model}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom';
    const penId = `lab-${slug}-${crypto.randomBytes(3).toString('hex')}`;

    const isHex = draft.shape === 'hexagonal';
    const penEntry: PenCatalogEntry = {
      ...(draft as PenCatalogEntry),
      id: penId,
      brand,
      model,
      type,
      shape: isHex ? 'hexagonal' : 'round',
      lengthMm,
      diameterMm,
      massGrams,
      centerOfMassOffset: -0.04,
      friction: isHex ? 0.64 : 0.56,
      restitution: isHex ? 0.08 : 0.1,
      rollDamping: isHex ? 0.91 : 0.95,
      angularDamping: isHex ? 3.5 : 2.4,
      priceRs: 0,
      priceDiamonds: PEN_LAB_COST_DIAMONDS,
    };

    return this.economyDb.transaction(() => {
      const user = this.economyDb.db
        .prepare(`SELECT diamonds FROM users WHERE id = ?`)
        .get(userId) as { diamonds: number } | undefined;

      if (!user) throw new Error('User not found');
      if (user.diamonds < PEN_LAB_COST_DIAMONDS) {
        throw new Error(`Need ${PEN_LAB_COST_DIAMONDS} Diamonds to forge a Pen Lab pen (have ${user.diamonds})`);
      }

      this.economyDb.db
        .prepare(`UPDATE users SET diamonds = diamonds - ? WHERE id = ?`)
        .run(PEN_LAB_COST_DIAMONDS, userId);

      this.economyDb.db
        .prepare(`INSERT INTO custom_pens (id, user_id, config_json, created_at) VALUES (?, ?, ?, ?)`)
        .run(penId, userId, JSON.stringify(penEntry), nowMs);

      this.economyDb.db
        .prepare(`INSERT INTO ownership (user_id, pen_id, unlocked_at) VALUES (?, ?, ?)`)
        .run(userId, penId, nowMs);

      this.logLedger(userId, 0, -PEN_LAB_COST_DIAMONDS, `pen_lab_forge:${penId}`, null, nowMs);
      return { user: this.getUserProfile(userId)!, pen: penEntry };
    });
  }

  public validateBetTier(userId: string, tier: number): BetTier {
    if (!VALID_BET_TIERS.includes(tier as BetTier)) {
      throw new Error(`Invalid bet tier: ${tier}`);
    }
    const user = this.getUserProfile(userId);
    if (!user) throw new Error('User not found');
    if (tier > 0 && user.rs < tier) {
      throw new Error(`Insufficient balance (${user.rs} Rs) for ${tier} Rs bet`);
    }
    return tier as BetTier;
  }

  public createAndLockMatch(
    matchId: string,
    p1Id: string,
    p2Id: string,
    p1PenId: string,
    p2PenId: string,
    tier: BetTier,
    nowMs = Date.now()
  ): { potRs: number; feeRs: number } {
    if (!VALID_BET_TIERS.includes(tier)) {
      throw new Error(`Invalid bet tier: ${tier}`);
    }
    if (p1Id === p2Id) throw new Error('Cannot match player against themselves');

    return this.economyDb.transaction(() => {
      if (!this.userOwnsPen(p1Id, p1PenId)) throw new Error('Player 1 does not own selected pen');
      if (!this.userOwnsPen(p2Id, p2PenId)) throw new Error('Player 2 does not own selected pen');

      const u1 = this.economyDb.db.prepare(`SELECT rs FROM users WHERE id = ?`).get(p1Id) as { rs: number } | undefined;
      const u2 = this.economyDb.db.prepare(`SELECT rs FROM users WHERE id = ?`).get(p2Id) as { rs: number } | undefined;
      if (!u1 || !u2) throw new Error('Player not found');

      if (tier > 0) {
        if (u1.rs < tier) throw new Error('Player 1 has insufficient Rs for bet');
        if (u2.rs < tier) throw new Error('Player 2 has insufficient Rs for bet');
      }

      const potRs = tier * 2;
      const feeRs = tier > 0 ? Math.floor(potRs * FEE_RATE) : 0;

      this.economyDb.db
        .prepare(
          `INSERT INTO matches (id, tier, status, p1_id, p2_id, p1_pen_id, p2_pen_id, pot_rs, fee_rs, settled, created_at)
           VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, 0, ?)`
        )
        .run(matchId, tier, p1Id, p2Id, p1PenId, p2PenId, potRs, feeRs, nowMs);

      if (tier > 0) {
        this.economyDb.db.prepare(`UPDATE users SET rs = rs - ? WHERE id = ?`).run(tier, p1Id);
        this.economyDb.db.prepare(`UPDATE users SET rs = rs - ? WHERE id = ?`).run(tier, p2Id);

        this.economyDb.db
          .prepare(`INSERT INTO escrow (match_id, user_id, amount_rs, status) VALUES (?, ?, ?, 'held')`)
          .run(matchId, p1Id, tier);
        this.economyDb.db
          .prepare(`INSERT INTO escrow (match_id, user_id, amount_rs, status) VALUES (?, ?, ?, 'held')`)
          .run(matchId, p2Id, tier);

        this.logLedger(p1Id, -tier, 0, 'bet_escrow', matchId, nowMs);
        this.logLedger(p2Id, -tier, 0, 'bet_escrow', matchId, nowMs);
      }

      return { potRs, feeRs };
    });
  }

  public settleMatch(
    matchId: string,
    winnerId: string,
    reason: 'knockout' | 'forfeit_disconnect' | 'forfeit_quit',
    nowMs = Date.now()
  ): MatchSettlementResult {
    return this.economyDb.transaction(() => {
      const match = this.economyDb.db
        .prepare(`SELECT * FROM matches WHERE id = ?`)
        .get(matchId) as {
          id: string;
          tier: number;
          p1_id: string;
          p2_id: string;
          pot_rs: number;
          fee_rs: number;
          settled: number;
        } | undefined;

      if (!match) throw new Error('Match not found');
      if (match.settled === 1) throw new Error('Match already settled');
      if (winnerId !== match.p1_id && winnerId !== match.p2_id) {
        throw new Error('Winner is not a participant of this match');
      }

      const loserId = winnerId === match.p1_id ? match.p2_id : match.p1_id;
      const payoutRs = match.pot_rs - match.fee_rs;

      this.economyDb.db
        .prepare(`UPDATE matches SET status = 'settled', winner_id = ?, settled = 1, settled_at = ? WHERE id = ?`)
        .run(winnerId, nowMs, matchId);

      if (match.pot_rs > 0) {
        this.economyDb.db
          .prepare(`UPDATE escrow SET status = 'released' WHERE match_id = ?`)
          .run(matchId);

        this.economyDb.db
          .prepare(`UPDATE users SET rs = rs + ? WHERE id = ?`)
          .run(payoutRs, winnerId);

        this.logLedger(winnerId, payoutRs, 0, `match_win:${reason}`, matchId, nowMs);
      }

      // Win streak & achievement diamonds
      const winnerRow = this.economyDb.db
        .prepare(`SELECT win_streak, achievements FROM users WHERE id = ?`)
        .get(winnerId) as { win_streak: number; achievements: string };

      const nextStreak = winnerRow.win_streak + 1;
      const achievements = JSON.parse(winnerRow.achievements || '[]') as string[];
      let bonusDiamonds = 0;

      if (!achievements.includes('first_online_win')) {
        achievements.push('first_online_win');
        bonusDiamonds += 1;
        this.logLedger(winnerId, 0, 1, 'achievement:first_online_win', matchId, nowMs);
      }

      if (nextStreak > 0 && nextStreak % 3 === 0) {
        bonusDiamonds += 1;
        this.logLedger(winnerId, 0, 1, `win_streak_${nextStreak}`, matchId, nowMs);
      }

      this.economyDb.db
        .prepare(`UPDATE users SET win_streak = ?, diamonds = diamonds + ?, achievements = ? WHERE id = ?`)
        .run(nextStreak, bonusDiamonds, JSON.stringify(achievements), winnerId);

      this.economyDb.db
        .prepare(`UPDATE users SET win_streak = 0 WHERE id = ?`)
        .run(loserId);

      return {
        matchId,
        winnerId,
        loserId,
        potRs: match.pot_rs,
        feeRs: match.fee_rs,
        payoutRs,
        bonusDiamonds,
      };
    });
  }

  public getLedger(userId: string, limit = 25): unknown[] {
    return this.economyDb.db
      .prepare(`SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?`)
      .all(userId, limit);
  }

  private logLedger(
    userId: string,
    deltaRs: number,
    deltaDiamonds: number,
    reason: string,
    matchId: string | null,
    createdAt: number
  ): void {
    this.economyDb.db
      .prepare(
        `INSERT INTO ledger (user_id, delta_rs, delta_diamonds, reason, match_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(userId, deltaRs, deltaDiamonds, reason, matchId, createdAt);
  }
}
