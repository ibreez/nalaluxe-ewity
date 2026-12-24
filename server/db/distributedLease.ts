import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';

export interface LeaseAcquireResult {
  acquired: boolean;
  ownerId: string;
  currentOwnerId?: string;
  expiresAtMs?: number;
}

export class LeaseLostError extends Error {
  docPath: string;
  ownerId: string;
  constructor(docPath: string, ownerId: string, message?: string) {
    super(
      message ||
        `Lost distributed lease ownership for "${docPath}" (owner: ${ownerId}). Aborting job.`
    );
    this.name = 'LeaseLostError';
    this.docPath = docPath;
    this.ownerId = ownerId;
  }
}

export interface LeaseDbLike {
  doc(path: string): {
    path?: string;
  };
  runTransaction<T>(fn: (tx: {
    get(ref: unknown): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }>;
    set(ref: unknown, data: Record<string, unknown>, options?: { merge?: boolean }): unknown;
  }) => Promise<T>): Promise<T>;
}

/**
 * Generates a globally unique lease owner identifier scoped to the current
 * Cloud Run revision (when present), process ID, and a random UUID suffix.
 */
export function buildLeaseOwnerId(scope: string): string {
  const revision = (process.env.K_REVISION || '').trim();
  const revTag = revision ? `${revision}:` : '';
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${scope}:${revTag}pid${process.pid}:${Date.now()}:${suffix}`;
}

/**
 * Atomically acquires a Firestore-backed distributed lease using a transaction.
 * Safe across overlapping Cloud Run revisions and multiple replicas.
 * Automatically reclaims stale leases once `expiresAtMs <= now`.
 *
 * Clock assumption: expiry comparisons use the container's wall-clock `Date.now()`.
 * Managed Cloud Run instances are NTP-synchronized with sub-second drift, which is
 * well within the minimum 5s lease duration and heartbeat renewal interval.
 */
export async function acquireDistributedLease(
  docPath: string,
  ownerId: string,
  leaseMs: number,
  deps?: { db?: LeaseDbLike; nowFn?: () => number }
): Promise<LeaseAcquireResult> {
  const safeLeaseMs = Math.max(5_000, Math.min(leaseMs, 30 * 60 * 1000));
  const db = (deps?.db || adminDb) as LeaseDbLike;
  const nowFn = deps?.nowFn || Date.now;
  const lockRef = db.doc(docPath);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const now = nowFn();
    if (snap.exists) {
      const data = snap.data() || {};
      const existingOwner = typeof data.ownerId === 'string' ? data.ownerId : '';
      const expiresAtMs = typeof data.expiresAtMs === 'number' ? data.expiresAtMs : 0;
      if (data.running === true && expiresAtMs > now && existingOwner !== ownerId) {
        return {
          acquired: false,
          ownerId,
          currentOwnerId: existingOwner || undefined,
          expiresAtMs,
        };
      }
    }

    const newExpiresAtMs = now + safeLeaseMs;
    tx.set(lockRef, {
      running: true,
      ownerId,
      startedAtMs: now,
      expiresAtMs: newExpiresAtMs,
      revision: (process.env.K_REVISION || '').trim() || null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {
      acquired: true,
      ownerId,
      expiresAtMs: newExpiresAtMs,
    };
  });
}

/**
 * Atomically renews a Firestore-backed distributed lease ONLY if the caller
 * still owns it. Returns `{ acquired: false }` if another owner claimed the lease
 * or the lease was released/cleared.
 */
export async function renewDistributedLease(
  docPath: string,
  ownerId: string,
  leaseMs: number,
  deps?: { db?: LeaseDbLike; nowFn?: () => number }
): Promise<LeaseAcquireResult> {
  const safeLeaseMs = Math.max(5_000, Math.min(leaseMs, 30 * 60 * 1000));
  const db = (deps?.db || adminDb) as LeaseDbLike;
  const nowFn = deps?.nowFn || Date.now;
  const lockRef = db.doc(docPath);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const now = nowFn();
    if (!snap.exists) {
      return {
        acquired: false,
        ownerId,
      };
    }
    const data = snap.data() || {};
    const existingOwner = typeof data.ownerId === 'string' ? data.ownerId : '';
    if (data.running !== true || existingOwner !== ownerId) {
      return {
        acquired: false,
        ownerId,
        currentOwnerId: existingOwner || undefined,
        expiresAtMs: typeof data.expiresAtMs === 'number' ? data.expiresAtMs : undefined,
      };
    }

    const newExpiresAtMs = now + safeLeaseMs;
    tx.set(
      lockRef,
      {
        expiresAtMs: newExpiresAtMs,
        renewedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return {
      acquired: true,
      ownerId,
      expiresAtMs: newExpiresAtMs,
    };
  });
}

/**
 * Atomically releases a Firestore-backed distributed lease ONLY if the caller
 * still owns it. Prevents a delayed or superseded revision from wiping out
 * another active instance's lease.
 */
export async function releaseDistributedLease(
  docPath: string,
  ownerId: string,
  deps?: { db?: LeaseDbLike; nowFn?: () => number }
): Promise<boolean> {
  const db = (deps?.db || adminDb) as LeaseDbLike;
  const nowFn = deps?.nowFn || Date.now;
  const lockRef = db.doc(docPath);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    if (!snap.exists) return false;
    const data = snap.data() || {};
    if (data.ownerId !== ownerId) {
      return false;
    }
    tx.set(
      lockRef,
      {
        running: false,
        expiresAtMs: 0,
        releasedAtMs: nowFn(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  });
}

export interface LeaseHeartbeat {
  isLost(): boolean;
  assertOwned(): void;
  renewNow(): Promise<boolean>;
  stop(): void;
}

/**
 * Runs a periodic background heartbeat to renew a held distributed lease.
 * Marks the lease as lost if renewal explicitly reports lost ownership,
 * allowing long-running sync/poll loops to abort cleanly before overlapping writes.
 */
export function startLeaseHeartbeat(params: {
  docPath: string;
  ownerId: string;
  leaseMs: number;
  intervalMs?: number;
  renewFn?: (docPath: string, ownerId: string, leaseMs: number) => Promise<LeaseAcquireResult>;
  onLost?: (reason: string) => void;
}): LeaseHeartbeat {
  const intervalMs = Math.max(
    1_000,
    params.intervalMs ?? Math.floor(params.leaseMs / 3)
  );
  const renewFn = params.renewFn || renewDistributedLease;
  let stopped = false;
  let lost = false;
  let lostReason = '';
  let inFlight: Promise<boolean> | null = null;

  const markLost = (reason: string) => {
    if (lost) return;
    lost = true;
    lostReason = reason;
    stop();
    if (params.onLost) {
      params.onLost(reason);
    }
  };

  const renewNow = async (): Promise<boolean> => {
    if (lost) return false;
    if (stopped) return !lost;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        const res = await renewFn(params.docPath, params.ownerId, params.leaseMs);
        if (!res.acquired) {
          markLost(
            `Distributed lease "${params.docPath}" is no longer owned by "${params.ownerId}"${
              res.currentOwnerId ? ` (current owner: "${res.currentOwnerId}")` : ''
            }.`
          );
          return false;
        }
        return true;
      } catch (err) {
        // Transient network/Firestore errors do not immediately surrender ownership
        // unless the lease actually expires, in which case the next renewal returns acquired: false.
        console.warn(
          `[DistributedLease] Heartbeat renewal warning for "${params.docPath}":`,
          err instanceof Error ? err.message : err
        );
        return !lost;
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  };

  const timer = setInterval(() => {
    void renewNow();
  }, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  return {
    isLost: () => lost,
    assertOwned: () => {
      if (lost) {
        throw new LeaseLostError(params.docPath, params.ownerId, lostReason);
      }
    },
    renewNow,
    stop,
  };
}
