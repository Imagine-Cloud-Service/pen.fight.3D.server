import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import cors from 'cors';
import { Server, Socket } from 'socket.io';
import { EconomyDatabase } from './db.ts';
import { EconomyService, VALID_BET_TIERS, type BetTier, type UserProfile } from './economy.ts';
import { AuthoritativeMatchRoom, ensureServerRapier, type FlickIntent } from './physicsRoom.ts';

interface QueueEntry {
  socketId: string;
  userId: string;
  displayName: string;
  penId: string;
  tier: BetTier;
}

interface PendingConfirm {
  matchId: string;
  tier: BetTier;
  potRs: number;
  feeRs: number;
  p1: QueueEntry;
  p2: QueueEntry;
  accepted: Set<string>;
}

interface ActiveRoomState {
  room: AuthoritativeMatchRoom;
  p1SocketId: string;
  p2SocketId: string;
  interval: NodeJS.Timeout;
}

export async function createServerApp(dbPath?: string, port = Number(process.env.PORT || 3001)) {
  await ensureServerRapier();

  const app = express();
  app.use(cors());
  app.use(express.json());

  const economyDb = new EconomyDatabase(dbPath);
  const economy = new EconomyService(economyDb);

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: '*' },
  });

  // Rate limiting per socket (max 20 events / second)
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();
  function checkRateLimit(socketId: string): boolean {
    const now = Date.now();
    const bucket = rateBuckets.get(socketId);
    if (!bucket || now > bucket.resetAt) {
      rateBuckets.set(socketId, { count: 1, resetAt: now + 1000 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= 20;
  }

  // Session & matchmaking maps
  const socketToUser = new Map<string, string>();
  const userToSocket = new Map<string, string>();
  const queuesByTier = new Map<BetTier, QueueEntry[]>();
  for (const t of VALID_BET_TIERS) queuesByTier.set(t, []);

  const pendingConfirms = new Map<string, PendingConfirm>();
  const activeRooms = new Map<string, ActiveRoomState>();
  const userToMatch = new Map<string, string>();

  function getAuthUser(req: express.Request): UserProfile | null {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    return economy.getUserByToken(token);
  }

  // REST Endpoints
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Proxy GitHub Release graphics packs to avoid browser CORS on github.com 302 redirects
  const GFX_RELEASE_BASE = (
    process.env.GFX_RELEASE_BASE ||
    'https://github.com/Imagine-Cloud-Service/desk.pen.fight.graphics/releases/download/v1.0.0'
  ).replace(/\/$/, '');

  app.get('/api/gfx/:tier', async (req, res) => {
    const tier = String(req.params.tier || '').toLowerCase();
    if (!['medium', 'high', 'ultra'].includes(tier)) {
      return res.status(400).json({ error: 'Invalid graphics tier' });
    }
    const targetUrl = `${GFX_RELEASE_BASE}/penfight-gfx-${tier}.json`;
    try {
      const upstream = await fetch(targetUrl, { redirect: 'follow' });
      if (!upstream.ok) {
        return res.status(upstream.status).json({ error: `Upstream HTTP ${upstream.status}` });
      }
      const body = await upstream.text();
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Length', Buffer.byteLength(body, 'utf8'));
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(body);
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  app.post('/api/auth/guest', (req, res) => {
    try {
      const existingToken = String(req.body?.token || '');
      if (existingToken) {
        const existing = economy.getUserByToken(existingToken);
        if (existing) {
          const daily = economy.claimDailyLogin(existing.id);
          return res.json({ user: economy.getUserProfile(existing.id), daily });
        }
      }
      const user = economy.createGuestUser(req.body?.displayName);
      const daily = economy.claimDailyLogin(user.id);
      res.json({ user: economy.getUserProfile(user.id), daily });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/auth/google', (req, res) => {
    try {
      const { googleSub, displayName } = req.body || {};
      if (!googleSub || typeof googleSub !== 'string') {
        return res.status(400).json({ error: 'Missing googleSub' });
      }
      const user = economy.loginOrCreateGoogle(googleSub, String(displayName || 'Google Player'));
      const daily = economy.claimDailyLogin(user.id);
      res.json({ user: economy.getUserProfile(user.id), daily });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/me', (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    res.json({ user, ledger: economy.getLedger(user.id, 15) });
  });

  app.post('/api/economy/bailout', (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const result = economy.claimBailout(user.id);
      res.json({ ...result, user: economy.getUserProfile(user.id) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/economy/cpu-win', (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const result = economy.recordCpuWin(user.id);
      res.json({ ...result, user: economy.getUserProfile(user.id) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/shop/buy', (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const penId = String(req.body?.penId || '');
      const updated = economy.buyPen(user.id, penId);
      res.json({ user: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/pen-lab/create', (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const result = economy.forgeCustomPen(user.id, req.body?.pen || {});
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Socket.IO Real-time Matchmaking & Authoritative Physics
  io.on('connection', (socket: Socket) => {
    socket.on('authenticate', ({ token }: { token: string }, ack?: (res: unknown) => void) => {
      if (!checkRateLimit(socket.id)) return ack?.({ error: 'Rate limit exceeded' });
      const user = economy.getUserByToken(String(token || ''));
      if (!user) return ack?.({ error: 'Invalid session token' });

      socketToUser.set(socket.id, user.id);
      userToSocket.set(user.id, socket.id);
      ack?.({ ok: true, user });
    });

    socket.on(
      'queue_match',
      ({ tier, penId }: { tier: number; penId: string }, ack?: (res: unknown) => void) => {
        if (!checkRateLimit(socket.id)) return ack?.({ error: 'Rate limit exceeded' });
        const userId = socketToUser.get(socket.id);
        if (!userId) return ack?.({ error: 'Not authenticated' });

        try {
          if (userToMatch.has(userId)) throw new Error('Already in a match');
          const validTier = economy.validateBetTier(userId, Number(tier));
          if (!economy.userOwnsPen(userId, penId)) {
            throw new Error('You do not own the selected pen');
          }
          const user = economy.getUserProfile(userId)!;

          // Remove from any old queues first
          removeFromQueues(userId);

          const queue = queuesByTier.get(validTier)!;
          const entry: QueueEntry = {
            socketId: socket.id,
            userId,
            displayName: user.displayName,
            penId,
            tier: validTier,
          };

          if (queue.length > 0) {
            const opp = queue.shift()!;
            if (opp.userId === userId) {
              queue.push(entry);
              return ack?.({ ok: true, queued: true });
            }

            const matchId = `m_${crypto.randomUUID()}`;
            const potRs = validTier * 2;
            const feeRs = validTier > 0 ? Math.floor(potRs * 0.05) : 0;
            const payoutRs = potRs - feeRs;

            const pending: PendingConfirm = {
              matchId,
              tier: validTier,
              potRs,
              feeRs,
              p1: opp,
              p2: entry,
              accepted: new Set(),
            };
            pendingConfirms.set(matchId, pending);

            io.to(opp.socketId).emit('match_found', {
              matchId,
              tier: validTier,
              potRs,
              feeRs,
              payoutRs,
              playerNum: 1,
              opponentName: entry.displayName,
              opponentPenId: entry.penId,
            });
            io.to(entry.socketId).emit('match_found', {
              matchId,
              tier: validTier,
              potRs,
              feeRs,
              payoutRs,
              playerNum: 2,
              opponentName: opp.displayName,
              opponentPenId: opp.penId,
            });
            ack?.({ ok: true, matched: true, matchId });
          } else {
            queue.push(entry);
            ack?.({ ok: true, queued: true });
          }
        } catch (err) {
          ack?.({ error: (err as Error).message });
        }
      }
    );

    socket.on('cancel_queue', () => {
      const userId = socketToUser.get(socket.id);
      if (userId) removeFromQueues(userId);
    });

    socket.on('confirm_match', ({ matchId }: { matchId: string }, ack?: (res: unknown) => void) => {
      if (!checkRateLimit(socket.id)) return ack?.({ error: 'Rate limit exceeded' });
      const userId = socketToUser.get(socket.id);
      if (!userId) return ack?.({ error: 'Not authenticated' });

      const pending = pendingConfirms.get(matchId);
      if (!pending) return ack?.({ error: 'Pending match expired' });
      if (pending.p1.userId !== userId && pending.p2.userId !== userId) {
        return ack?.({ error: 'Not a participant' });
      }

      pending.accepted.add(userId);
      ack?.({ ok: true, waitingOpponent: pending.accepted.size < 2 });

      if (pending.accepted.size === 2) {
        pendingConfirms.delete(matchId);
        try {
          const { potRs, feeRs } = economy.createAndLockMatch(
            matchId,
            pending.p1.userId,
            pending.p2.userId,
            pending.p1.penId,
            pending.p2.penId,
            pending.tier
          );

          const p1Config = economy.getPen(pending.p1.penId)!;
          const p2Config = economy.getPen(pending.p2.penId)!;

          const room = new AuthoritativeMatchRoom(
            matchId,
            pending.p1.userId,
            pending.p2.userId,
            p1Config,
            p2Config,
            pending.tier,
            potRs,
            feeRs
          );

          userToMatch.set(pending.p1.userId, matchId);
          userToMatch.set(pending.p2.userId, matchId);

          const interval = setInterval(() => tickRoom(matchId), 1000 / 30);
          activeRooms.set(matchId, {
            room,
            p1SocketId: pending.p1.socketId,
            p2SocketId: pending.p2.socketId,
            interval,
          });

          const p1User = economy.getUserProfile(pending.p1.userId);
          const p2User = economy.getUserProfile(pending.p2.userId);

          io.to(pending.p1.socketId).emit('match_started', {
            matchId,
            playerNum: 1,
            tier: pending.tier,
            potRs,
            feeRs,
            payoutRs: potRs - feeRs,
            p1PenId: pending.p1.penId,
            p2PenId: pending.p2.penId,
            transforms: room.getTransforms(),
            user: p1User,
          });
          io.to(pending.p2.socketId).emit('match_started', {
            matchId,
            playerNum: 2,
            tier: pending.tier,
            potRs,
            feeRs,
            payoutRs: potRs - feeRs,
            p1PenId: pending.p1.penId,
            p2PenId: pending.p2.penId,
            transforms: room.getTransforms(),
            user: p2User,
          });
        } catch (err) {
          io.to(pending.p1.socketId).emit('match_cancelled', { error: (err as Error).message });
          io.to(pending.p2.socketId).emit('match_cancelled', { error: (err as Error).message });
        }
      }
    });

    socket.on(
      'flick_intent',
      ({ matchId, intent }: { matchId: string; intent: FlickIntent }, ack?: (res: unknown) => void) => {
        if (!checkRateLimit(socket.id)) return ack?.({ error: 'Rate limit exceeded' });
        const userId = socketToUser.get(socket.id);
        if (!userId) return ack?.({ error: 'Not authenticated' });

        const active = activeRooms.get(matchId);
        if (!active) return ack?.({ error: 'Match not active' });

        try {
          active.room.applyFlick(userId, intent);
          ack?.({ ok: true });
        } catch (err) {
          ack?.({ error: (err as Error).message });
        }
      }
    );

    socket.on('forfeit_match', ({ matchId }: { matchId: string }) => {
      const userId = socketToUser.get(socket.id);
      if (!userId) return;
      handleForfeit(matchId, userId, 'forfeit_quit');
    });

    socket.on('disconnect', () => {
      rateBuckets.delete(socket.id);
      const userId = socketToUser.get(socket.id);
      socketToUser.delete(socket.id);
      if (!userId) return;

      if (userToSocket.get(userId) === socket.id) {
        userToSocket.delete(userId);
      }
      removeFromQueues(userId);

      // Cancel any pending confirm
      for (const [mId, p] of pendingConfirms.entries()) {
        if (p.p1.userId === userId || p.p2.userId === userId) {
          pendingConfirms.delete(mId);
          const otherSocket = p.p1.userId === userId ? p.p2.socketId : p.p1.socketId;
          io.to(otherSocket).emit('match_cancelled', { error: 'Opponent disconnected before start' });
        }
      }

      // Forfeit active match
      const matchId = userToMatch.get(userId);
      if (matchId) {
        handleForfeit(matchId, userId, 'forfeit_disconnect');
      }
    });
  });

  function removeFromQueues(userId: string): void {
    for (const q of queuesByTier.values()) {
      const idx = q.findIndex((e) => e.userId === userId);
      if (idx >= 0) q.splice(idx, 1);
    }
  }

  function tickRoom(matchId: string): void {
    const active = activeRooms.get(matchId);
    if (!active) return;

    const stepRes = active.room.stepFrame(1 / 30);
    if (active.room.phase === 'settling' || stepRes.turnSwitchedTo || stepRes.roundWinnerNum) {
      io.to(active.p1SocketId).to(active.p2SocketId).emit('room_state', {
        matchId,
        phase: active.room.phase,
        activePlayer: active.room.activePlayer,
        round: active.room.round,
        scores: active.room.scores,
        transforms: stepRes.transforms,
        reason: stepRes.reason,
      });
    }

    if (stepRes.matchWinnerId) {
      finalizeRoom(matchId, stepRes.matchWinnerId, 'knockout', stepRes.reason || 'Match complete');
    }
  }

  function handleForfeit(
    matchId: string,
    quitterId: string,
    reason: 'forfeit_disconnect' | 'forfeit_quit'
  ): void {
    const active = activeRooms.get(matchId);
    if (!active) return;
    const winnerId = active.room.p1Id === quitterId ? active.room.p2Id : active.room.p1Id;
    finalizeRoom(matchId, winnerId, reason, 'Opponent forfeited the match');
  }

  function finalizeRoom(
    matchId: string,
    winnerId: string,
    reason: 'knockout' | 'forfeit_disconnect' | 'forfeit_quit',
    message: string
  ): void {
    const active = activeRooms.get(matchId);
    if (!active) return;

    clearInterval(active.interval);
    activeRooms.delete(matchId);
    userToMatch.delete(active.room.p1Id);
    userToMatch.delete(active.room.p2Id);
    active.room.dispose();

    try {
      const settlement = economy.settleMatch(matchId, winnerId, reason);
      const p1User = economy.getUserProfile(active.room.p1Id);
      const p2User = economy.getUserProfile(active.room.p2Id);

      io.to(active.p1SocketId).emit('match_settled', {
        settlement,
        message,
        user: p1User,
      });
      io.to(active.p2SocketId).emit('match_settled', {
        settlement,
        message,
        user: p2User,
      });
    } catch (err) {
      console.error('[Server] Settlement error:', err);
    }
  }

  await new Promise<void>((resolve) => server.listen(port, resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    app,
    server,
    io,
    economyDb,
    economy,
    port: actualPort,
    close: async () => {
      for (const a of activeRooms.values()) {
        clearInterval(a.interval);
        a.room.dispose();
      }
      activeRooms.clear();
      io.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      economyDb.close();
    },
  };
}

// Start directly when run as CLI entry
const isMain = process.argv[1] && process.argv[1].endsWith('index.ts');
if (isMain) {
  createServerApp().then((s) => {
    console.log(`[PenFight Server] Authoritative economy & Socket.IO listening on http://localhost:${s.port}`);
  });
}
