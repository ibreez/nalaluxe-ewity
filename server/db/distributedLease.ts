import crypto from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from '../firebaseAdmin.js';

export interface LeaseAcquireResult {
  acquired: boolean;
  ownerId: string;
  currentOwnerId?: string;
  expiresAtMs?: number;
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
 */
export async function acquireDistributedLease(
  docPath: string,
  ownerId: string,
  leaseMs: number
): Promise<LeaseAcquireResult> {
  const safeLeaseMs = Math.max(5_000, Math.min(leaseMs, 30 * 60 * 1000));
  const lockRef = adminDb.doc(docPath);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(lockRef);
    const now = Date.now();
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
 * Atomically releases a Firestore-backed distributed lease ONLY if the caller
 * still owns it. Prevents a delayed or superseded revision from wiping out
 * another active instance's lease.
 */
export async function releaseDistributedLease(
  docPath: string,
  ownerId: string
): Promise<boolean> {
  const lockRef = adminDb.doc(docPath);
  return adminDb.runTransaction(async (tx) => {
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
        releasedAtMs: Date.now(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  });
}
