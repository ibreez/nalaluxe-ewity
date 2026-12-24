import { getEwityConfig, getEwityConfigStatus } from './ewityClient.js';
import {
  getEffectiveOnlineLocationId,
  runFullCatalogueSync,
} from './ewityCatalogueSyncService.js';
import { reconcilePendingEwityOrders } from './ewityOrderService.js';
import { reconcileAwaitingEwityPayments } from './payments/paymentService.js';
import { drainPendingCatalogueResync } from './webhookService.js';
import {
  acquireDistributedLease,
  buildLeaseOwnerId,
  LeaseLostError,
  releaseDistributedLease,
  startLeaseHeartbeat,
} from './db/distributedLease.js';

const ORDER_POLL_LEASE_DOC_PATH = 'integration_locks/ewity_order_poll';
const ORDER_POLL_LEASE_MS = 60 * 1000; // 60s base lease, renewed via heartbeat

let syncTimer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let orderPollTimer: ReturnType<typeof setInterval> | null = null;
let orderPollStartupTimer: ReturnType<typeof setTimeout> | null = null;
let isTickRunning = false;
let isOrderPollRunning = false;
let isSchedulerStarted = false;
let startInFlight: Promise<void> | null = null;
let schedulerGeneration = 0;
let shutdownRequested = false;

const activeJobs = new Set<Promise<unknown>>();

const INITIAL_SYNC_DELAY_MS = 5_000;
const INITIAL_ORDER_POLL_DELAY_MS = 8_000;

export interface EwitySchedulerDeps {
  getEffectiveLocationIdFn?: () => Promise<string>;
  getConfigStatusFn?: typeof getEwityConfigStatus;
  runCatalogueSyncFn?: () => Promise<unknown>;
  drainPendingResyncFn?: () => Promise<unknown>;
  runOrderPollFn?: () => Promise<unknown>;
  initialSyncDelayMs?: number;
  initialOrderPollDelayMs?: number;
  syncIntervalMs?: number;
  orderPollIntervalMs?: number;
}

/**
 * Strict opt-in check: only the literal string "true" enables the scheduler.
 */
export function isEwitySchedulerEnabled(rawValue?: string): boolean {
  const val = rawValue !== undefined ? rawValue : process.env.EWITY_ENABLE_SCHEDULER;
  return val === 'true';
}

export function isEwitySchedulerActive(): boolean {
  return isSchedulerStarted || Boolean(syncTimer || startupTimer || orderPollTimer || orderPollStartupTimer);
}

/**
 * Registers an in-flight background job (scheduler tick or async webhook task)
 * so graceful shutdown can wait for it within a bounded timeout.
 */
export function trackBackgroundJob<T>(job: Promise<T>): Promise<T> {
  const wrapped = job.finally(() => {
    activeJobs.delete(wrapped);
  });
  activeJobs.add(wrapped);
  return wrapped;
}

export function getActiveBackgroundJobCount(): number {
  return activeJobs.size;
}

/**
 * Stops future scheduler ticks and waits for all tracked in-flight background
 * jobs to finish (or until `timeoutMs` elapses).
 */
export async function waitForActiveEwityJobs(
  timeoutMs: number = 8_000
): Promise<{ drained: boolean; remaining: number }> {
  shutdownRequested = true;
  stopEwityScheduler();

  if (activeJobs.size === 0) {
    return { drained: true, remaining: 0 };
  }

  const safeTimeoutMs = Math.max(50, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const waitAll = Promise.allSettled(Array.from(activeJobs)).then(() => true);
  const timeoutPromise = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), safeTimeoutMs);
  });

  const drained = await Promise.race([waitAll, timeoutPromise]);
  if (timer) clearTimeout(timer);

  return { drained, remaining: activeJobs.size };
}

async function runOrderPollTick(deps?: Pick<EwitySchedulerDeps, 'runOrderPollFn'>) {
  if (isOrderPollRunning || shutdownRequested) return;
  isOrderPollRunning = true;
  if (deps?.runOrderPollFn) {
    try {
      await deps.runOrderPollFn();
    } catch (err) {
      console.warn(
        '[EwityScheduler] Fast order poll warning:',
        err instanceof Error ? err.message : err
      );
    } finally {
      isOrderPollRunning = false;
    }
    return;
  }

  const leaseOwner = buildLeaseOwnerId('order_poll:scheduler');
  let leaseAcquired = false;
  let heartbeat: ReturnType<typeof startLeaseHeartbeat> | null = null;
  try {
    const lease = await acquireDistributedLease(
      ORDER_POLL_LEASE_DOC_PATH,
      leaseOwner,
      ORDER_POLL_LEASE_MS
    );
    if (!lease.acquired) {
      console.log(
        '[EwityScheduler] Skipping order poll tick — another instance/revision holds the lease.'
      );
      return;
    }
    leaseAcquired = true;

    heartbeat = startLeaseHeartbeat({
      docPath: ORDER_POLL_LEASE_DOC_PATH,
      ownerId: leaseOwner,
      leaseMs: ORDER_POLL_LEASE_MS,
      onLost: (reason) => {
        console.error('[EwityScheduler] Order poll lease lost:', reason);
      },
    });

    const assertOwned = () => {
      if (shutdownRequested) {
        throw new LeaseLostError(
          ORDER_POLL_LEASE_DOC_PATH,
          leaseOwner,
          'Shutdown requested; stopping order poll tick.'
        );
      }
      heartbeat?.assertOwned();
    };

    const orderStats = await reconcilePendingEwityOrders({ assertLeaseOwned: assertOwned });
    if (orderStats.retried > 0 || orderStats.changed > 0) {
      console.log(
        `[EwityScheduler] Fast order poll updated orders: retried=${orderStats.retried}, polled=${orderStats.polled}, changed=${orderStats.changed}`
      );
    }

    assertOwned();
    const paymentStats = await reconcileAwaitingEwityPayments();
    if (paymentStats.settled > 0 || paymentStats.manualReview > 0) {
      console.log(
        `[EwityScheduler] Reconciled awaiting Ewity payments: checked=${paymentStats.checked}, settled=${paymentStats.settled}, manualReview=${paymentStats.manualReview}`
      );
    }
  } catch (err) {
    if (err instanceof LeaseLostError) {
      console.warn('[EwityScheduler] Order poll aborted:', err.message);
    } else {
      console.warn(
        '[EwityScheduler] Fast order poll warning:',
        err instanceof Error ? err.message : err
      );
    }
  } finally {
    heartbeat?.stop();
    if (leaseAcquired) {
      await releaseDistributedLease(ORDER_POLL_LEASE_DOC_PATH, leaseOwner).catch((err) => {
        console.warn(
          '[EwityScheduler] Failed to release order poll lease:',
          err instanceof Error ? err.message : err
        );
      });
    }
    isOrderPollRunning = false;
  }
}

async function runScheduledTick(
  deps?: Pick<EwitySchedulerDeps, 'runCatalogueSyncFn' | 'drainPendingResyncFn'>
) {
  if (isTickRunning || shutdownRequested) {
    console.log('[EwityScheduler] Skipping overlapping or shutting-down scheduled sync tick.');
    return;
  }
  isTickRunning = true;
  try {
    try {
      if (deps?.runCatalogueSyncFn) {
        await deps.runCatalogueSyncFn();
      } else {
        const result = await runFullCatalogueSync('full', 'scheduler');
        const c = result.counts;
        const errorSuffix = c.failed > 0 ? `, errors=${c.failed}` : '';
        console.log(
          `[EwityScheduler] Completed catalogue sync (${result.status}): fetched=${c.fetched}, created=${c.created}, updated=${c.updated}, deactivated=${c.deactivated}, categoriesCreated=${c.categoriesCreated}${errorSuffix}`
        );
      }
    } catch (syncErr) {
      const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      if (msg.toLowerCase().includes('already in progress')) {
        console.log('[EwityScheduler] Skipping catalogue sync tick — another sync is already in progress.');
      } else {
        console.error('[EwityScheduler] Scheduled sync failed:', msg);
      }
    }

    if (!shutdownRequested) {
      const drainFn = deps?.drainPendingResyncFn || drainPendingCatalogueResync;
      await drainFn().catch((err) => {
        console.warn(
          '[EwityScheduler] Deferred catalogue resync warning:',
          err instanceof Error ? err.message : err
        );
      });
    }

    // Order polling runs on its own dedicated timer (orderPollStartupTimer / orderPollTimer)
    // to prevent duplicate startup polls and overlapping lease contention.
  } catch (err) {
    console.error(
      '[EwityScheduler] Scheduled reconciliation failed:',
      err instanceof Error ? err.message : err
    );
  } finally {
    isTickRunning = false;
  }
}

/**
 * Starts the optional Ewity background scheduler at most once per process.
 * Strictly gated behind `EWITY_ENABLE_SCHEDULER === "true"`.
 */
export async function startEwityScheduler(deps?: EwitySchedulerDeps): Promise<void> {
  if (isSchedulerStarted || syncTimer || startupTimer || orderPollTimer || orderPollStartupTimer) {
    return;
  }
  if (startInFlight) {
    return startInFlight;
  }

  shutdownRequested = false;
  const myGeneration = ++schedulerGeneration;
  const cfg = getEwityConfig();

  if (!isEwitySchedulerEnabled() || !cfg.schedulerEnabled) {
    console.log('[EwityScheduler] Disabled (set EWITY_ENABLE_SCHEDULER="true" to enable).');
    return;
  }

  startInFlight = (async () => {
    const resolveLocationId = deps?.getEffectiveLocationIdFn || getEffectiveOnlineLocationId;
    const getStatusFn = deps?.getConfigStatusFn || getEwityConfigStatus;

    let effectiveLocationId = '';
    try {
      effectiveLocationId = await resolveLocationId();
    } catch (err) {
      console.warn(
        '[EwityScheduler] Could not resolve saved Ewity location ID:',
        err instanceof Error ? err.message : err
      );
    }

    // Bail out if stopped or restarted while awaiting Firestore
    if (
      myGeneration !== schedulerGeneration ||
      shutdownRequested ||
      isSchedulerStarted ||
      syncTimer ||
      startupTimer ||
      orderPollTimer ||
      orderPollStartupTimer
    ) {
      return;
    }

    const status = getStatusFn(effectiveLocationId);
    if (!status.configured) {
      console.log(
        `[EwityScheduler] Paused — awaiting Ewity credentials (${status.missingVars.join(', ')}).`
      );
      return;
    }

    isSchedulerStarted = true;
    const intervalMs = deps?.syncIntervalMs ?? cfg.syncIntervalMinutes * 60 * 1000;
    const orderPollMs = deps?.orderPollIntervalMs ?? cfg.orderPollIntervalSeconds * 1000;
    const initialSyncDelayMs = deps?.initialSyncDelayMs ?? INITIAL_SYNC_DELAY_MS;
    const initialOrderPollDelayMs = deps?.initialOrderPollDelayMs ?? INITIAL_ORDER_POLL_DELAY_MS;

    console.log(
      `[EwityScheduler] Starting catalogue sync (every ${Math.round(intervalMs / 60000)}m) and order status poll (every ${Math.round(orderPollMs / 1000)}s) for location ${effectiveLocationId}.`
    );

    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (myGeneration !== schedulerGeneration || shutdownRequested) return;
      void trackBackgroundJob(runScheduledTick(deps));
    }, initialSyncDelayMs);
    if (typeof startupTimer.unref === 'function') startupTimer.unref();

    syncTimer = setInterval(() => {
      if (myGeneration !== schedulerGeneration || shutdownRequested) return;
      void trackBackgroundJob(runScheduledTick(deps));
    }, intervalMs);
    if (typeof syncTimer.unref === 'function') syncTimer.unref();

    orderPollStartupTimer = setTimeout(() => {
      orderPollStartupTimer = null;
      if (myGeneration !== schedulerGeneration || shutdownRequested) return;
      void trackBackgroundJob(runOrderPollTick(deps));
    }, initialOrderPollDelayMs);
    if (typeof orderPollStartupTimer.unref === 'function') orderPollStartupTimer.unref();

    orderPollTimer = setInterval(() => {
      if (myGeneration !== schedulerGeneration || shutdownRequested) return;
      void trackBackgroundJob(runOrderPollTick(deps));
    }, orderPollMs);
    if (typeof orderPollTimer.unref === 'function') orderPollTimer.unref();
  })().finally(() => {
    startInFlight = null;
  });

  return startInFlight;
}

export function stopEwityScheduler(): void {
  schedulerGeneration += 1;
  isSchedulerStarted = false;
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
  if (orderPollStartupTimer) {
    clearTimeout(orderPollStartupTimer);
    orderPollStartupTimer = null;
  }
  if (orderPollTimer) {
    clearInterval(orderPollTimer);
    orderPollTimer = null;
  }
}

/**
 * Restarts the Ewity scheduler on the **current handling instance only**.
 * In multi-instance deployments (e.g. Cloud Run), other instances keep running
 * with their existing timers and pick up saved `settings/ewity_config` location
 * changes automatically on their next sync tick via `getEffectiveOnlineLocationId()`.
 */
export async function restartEwityScheduler(deps?: EwitySchedulerDeps): Promise<void> {
  stopEwityScheduler();
  await startEwityScheduler(deps);
}

