import RAPIER from '@dimforge/rapier3d-compat';
import type { PenCatalogEntry } from './economy.ts';

const DESK_WIDTH = 6.4;
const DESK_DEPTH = 4.6;
const DESK_THICKNESS = 0.24;
const MM_TO_UNITS = 0.01;
const GRAVITY = 98.1;

let rapierReady = false;
export async function ensureServerRapier(): Promise<void> {
  if (!rapierReady) {
    await RAPIER.init();
    rapierReady = true;
  }
}

export interface PenTransform {
  x: number;
  y: number;
  z: number;
  qx: number;
  qy: number;
  qz: number;
  qw: number;
}

export interface FlickIntent {
  dirX: number;
  dirZ: number;
  power01: number;
  grabOffsetNorm: number; // -0.5 to 0.5 along pen axis
}

interface ServerPen {
  playerNum: 1 | 2;
  userId: string;
  config: PenCatalogEntry;
  body: RAPIER.RigidBody;
  lengthUnits: number;
  radiusUnits: number;
  rollDamping: number;
  settleTimer: number;
}

export class AuthoritativeMatchRoom {
  public readonly matchId: string;
  public readonly p1Id: string;
  public readonly p2Id: string;
  public readonly tier: number;
  public readonly potRs: number;
  public readonly feeRs: number;

  public activePlayer: 1 | 2 = 1;
  public round = 1;
  public scores: { 1: number; 2: number } = { 1: 0, 2: 0 };
  public phase: 'aiming' | 'settling' | 'settled' = 'aiming';

  private world: RAPIER.World;
  private pens: { 1: ServerPen; 2: ServerPen };
  private settleElapsed = 0;

  constructor(
    matchId: string,
    p1Id: string,
    p2Id: string,
    p1Config: PenCatalogEntry,
    p2Config: PenCatalogEntry,
    tier: number,
    potRs: number,
    feeRs: number
  ) {
    this.matchId = matchId;
    this.p1Id = p1Id;
    this.p2Id = p2Id;
    this.tier = tier;
    this.potRs = potRs;
    this.feeRs = feeRs;

    this.world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
    this.world.integrationParameters.dt = 1 / 120;
    this.world.integrationParameters.numSolverIterations = 8;

    const deskBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const deskCollider = RAPIER.ColliderDesc.cuboid(DESK_WIDTH / 2, DESK_THICKNESS / 2, DESK_DEPTH / 2)
      .setTranslation(0, -DESK_THICKNESS / 2, 0)
      .setFriction(0.6)
      .setRestitution(0.1)
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
    this.world.createCollider(deskCollider, deskBody);

    this.pens = {
      1: this.createPen(1, p1Id, p1Config, 0, 1.45, 0),
      2: this.createPen(2, p2Id, p2Config, 0, -1.45, Math.PI),
    };
  }

  private createPen(
    playerNum: 1 | 2,
    userId: string,
    config: PenCatalogEntry,
    x: number,
    z: number,
    yaw: number
  ): ServerPen {
    const lengthUnits = (config.lengthMm || 142) * MM_TO_UNITS;
    const radiusUnits = ((config.diameterMm || 9.2) * MM_TO_UNITS) / 2;
    const isHex = config.shape === 'hexagonal';
    const rollDamping = config.rollDamping ?? (isHex ? 0.91 : 0.95);
    const angularDamping = config.angularDamping ?? (isHex ? 3.5 : 2.4);

    const halfY = Math.sin(yaw / 2);
    const halfW = Math.cos(yaw / 2);

    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, radiusUnits + 0.004, z)
        .setRotation({ x: 0, y: halfY, z: 0, w: halfW })
        .setCcdEnabled(true)
        .setLinearDamping(0.45)
        .setAngularDamping(angularDamping)
    );

    const halfLen = lengthUnits / 2;
    const bodyHalf = halfLen * 0.86;
    const verts: number[] = [];
    const sides = isHex ? 6 : 12;
    const flatBottomY = -radiusUnits * 0.88;

    for (const xSign of [-1, 1]) {
      const px = xSign * bodyHalf;
      for (let i = 0; i < sides; i++) {
        const ang = (i / sides) * Math.PI * 2;
        const py = isHex ? Math.sin(ang) * radiusUnits : Math.max(Math.sin(ang) * radiusUnits, flatBottomY);
        const pz = Math.cos(ang) * radiusUnits;
        verts.push(px, py, pz);
      }
    }
    verts.push(halfLen, 0, 0, -halfLen, 0, 0);

    const hull = RAPIER.ColliderDesc.convexHull(new Float32Array(verts))!
      .setMass(Math.max(0.2, (config.massGrams || 10) / 10))
      .setFriction(Math.min(0.8, Math.max(0.5, config.friction || 0.56)))
      .setRestitution(Math.min(0.15, Math.max(0.05, config.restitution || 0.1)))
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
      .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);

    this.world.createCollider(hull, body);

    return {
      playerNum,
      userId,
      config,
      body,
      lengthUnits,
      radiusUnits,
      rollDamping,
      settleTimer: 0,
    };
  }

  public applyFlick(userId: string, intent: FlickIntent): void {
    if (this.phase !== 'aiming') throw new Error('Not in aiming phase');
    const active = this.pens[this.activePlayer];
    if (active.userId !== userId) throw new Error('Not your turn');

    if (
      !Number.isFinite(intent.dirX) ||
      !Number.isFinite(intent.dirZ) ||
      !Number.isFinite(intent.power01) ||
      !Number.isFinite(intent.grabOffsetNorm)
    ) {
      throw new Error('Invalid flick numbers');
    }
    if (intent.power01 < 0.05 || intent.power01 > 1.0) {
      throw new Error('Flick power out of range [0.05, 1.0]');
    }
    if (intent.grabOffsetNorm < -0.5 || intent.grabOffsetNorm > 0.5) {
      throw new Error('Grab offset out of range');
    }

    const len = Math.hypot(intent.dirX, intent.dirZ);
    if (len < 1e-4) throw new Error('Zero flick direction');
    const nx = intent.dirX / len;
    const nz = intent.dirZ / len;

    const massScale = Math.max(0.4, (active.config.massGrams || 10) / 10);
    const impulseMag = intent.power01 * 16.5 * Math.pow(massScale, 0.85);
    const impulse = {
      x: nx * impulseMag,
      y: intent.power01 * 0.25 * massScale,
      z: nz * impulseMag,
    };

    const pos = active.body.translation();
    const rot = active.body.rotation();
    // Rotate (1,0,0) by quaternion
    const qx = rot.x;
    const qy = rot.y;
    const qz = rot.z;
    const qw = rot.w;
    const ax = 1 - 2 * (qy * qy + qz * qz);
    const ay = 2 * (qx * qy + qw * qz);
    const az = 2 * (qx * qz - qw * qy);

    const offset = intent.grabOffsetNorm * active.lengthUnits;
    const grabWorld = {
      x: pos.x + ax * offset,
      y: pos.y + ay * offset,
      z: pos.z + az * offset,
    };

    active.settleTimer = 0;
    active.body.wakeUp();
    active.body.applyImpulseAtPoint(impulse, grabWorld, true);

    this.phase = 'settling';
    this.settleElapsed = 0;
  }

  public stepFrame(dtSec = 1 / 60): {
    transforms: { 1: PenTransform; 2: PenTransform };
    roundWinnerNum?: 1 | 2;
    matchWinnerId?: string;
    turnSwitchedTo?: 1 | 2;
    reason?: string;
  } {
    if (this.phase === 'settling') {
      const substeps = 2;
      const subDt = 1 / 120;
      for (let s = 0; s < substeps; s++) {
        this.world.step();
        this.applySubstepDamping(this.pens[1], subDt);
        this.applySubstepDamping(this.pens[2], subDt);
      }
      this.settleElapsed += dtSec;

      const bothStill = this.pens[1].settleTimer >= 0.35 && this.pens[2].settleTimer >= 0.35;
      if ((bothStill && this.settleElapsed > 0.45) || this.settleElapsed > 6.5) {
        return {
          transforms: this.getTransforms(),
          ...this.evaluateTurn(),
        };
      }
    }

    return { transforms: this.getTransforms() };
  }

  private applySubstepDamping(pen: ServerPen, subDt: number): void {
    if (pen.body.isSleeping()) {
      pen.settleTimer += subDt;
      return;
    }

    const w = pen.body.angvel();
    const wSq = w.x * w.x + w.y * w.y + w.z * w.z;
    if (wSq > 1e-6) {
      const r = pen.body.rotation();
      const ax = 1 - 2 * (r.y * r.y + r.z * r.z);
      const ay = 2 * (r.x * r.y + r.w * r.z);
      const az = 2 * (r.x * r.z - r.w * r.y);
      const aLen = Math.hypot(ax, ay, az) || 1;
      const ux = ax / aLen;
      const uy = ay / aLen;
      const uz = az / aLen;

      const roll = w.x * ux + w.y * uy + w.z * uz;
      const rx = ux * roll;
      const ry = uy * roll;
      const rz = uz * roll;

      const restX = (w.x - rx) * 0.99;
      const restY = (w.y - ry) * 0.99;
      const restZ = (w.z - rz) * 0.99;

      pen.body.setAngvel(
        {
          x: rx * pen.rollDamping + restX,
          y: ry * pen.rollDamping + restY,
          z: rz * pen.rollDamping + restZ,
        },
        false
      );
    }

    const v = pen.body.linvel();
    const linSq = v.x * v.x + v.y * v.y + v.z * v.z;
    if (linSq < 0.0025 && wSq < 0.015) {
      pen.settleTimer += subDt;
    } else {
      pen.settleTimer = 0;
    }
  }

  private isOut(pen: ServerPen): boolean {
    const p = pen.body.translation();
    return Math.abs(p.x) > DESK_WIDTH / 2 || Math.abs(p.z) > DESK_DEPTH / 2 || p.y < -0.4;
  }

  private evaluateTurn(): {
    roundWinnerNum?: 1 | 2;
    matchWinnerId?: string;
    turnSwitchedTo?: 1 | 2;
    reason?: string;
  } {
    const shooter = this.activePlayer;
    const opp: 1 | 2 = shooter === 1 ? 2 : 1;
    const shooterOut = this.isOut(this.pens[shooter]);
    const oppOut = this.isOut(this.pens[opp]);

    if (shooterOut || oppOut) {
      const roundWinnerNum = shooterOut ? opp : shooter;
      const reason = shooterOut
        ? `Player ${shooter} fell off the desk!`
        : `Player ${shooter} knocked out Player ${opp}!`;

      this.scores[roundWinnerNum] += 1;
      if (this.scores[roundWinnerNum] >= 2) {
        this.phase = 'settled';
        const matchWinnerId = this.pens[roundWinnerNum].userId;
        return { roundWinnerNum, matchWinnerId, reason };
      }

      this.round += 1;
      this.activePlayer = this.round % 2 === 1 ? 1 : 2;
      this.phase = 'aiming';
      this.resetPens();
      return { roundWinnerNum, turnSwitchedTo: this.activePlayer, reason };
    }

    this.activePlayer = opp;
    this.phase = 'aiming';
    return { turnSwitchedTo: opp };
  }

  private resetPens(): void {
    this.resetPen(this.pens[1], 0, 1.45, 0);
    this.resetPen(this.pens[2], 0, -1.45, Math.PI);
  }

  private resetPen(pen: ServerPen, x: number, z: number, yaw: number): void {
    pen.settleTimer = 0;
    pen.body.setTranslation({ x, y: pen.radiusUnits + 0.004, z }, true);
    pen.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
    pen.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    pen.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  public getTransforms(): { 1: PenTransform; 2: PenTransform } {
    return {
      1: this.readTransform(this.pens[1]),
      2: this.readTransform(this.pens[2]),
    };
  }

  private readTransform(pen: ServerPen): PenTransform {
    const t = pen.body.translation();
    const r = pen.body.rotation();
    return { x: t.x, y: t.y, z: t.z, qx: r.x, qy: r.y, qz: r.z, qw: r.w };
  }

  public dispose(): void {
    this.world.free();
  }
}
