import { getEwityConfig, getEwityConfigStatus } from './ewityClient.js';
import {
  getEffectiveOnlineLocationId,
  runFullCatalogueSync,
} from './ewityCatalogueSyncService.js';
import { reconcilePendingEwityOrders } from './ewityOrderService.js';
import { reconcileAwaitingEwityPayments } from './payments/paymentService.js';
import {
  acquireDistributedLease,
  buildLeaseOwnerId,
  releaseDistributedLease,
} from './db/distributedLease.js';

const ORDER_POLL_LEASE_DOC_PATH = 'integration_locks/ewity_order_poll';
const ORDER_POLL_LEASE_MS = 60 * 1000; // 60s lease; safe expiry if an instance crashes mid-poll

let syncTimer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let orderPollTimer: ReturnType<typeof setInterval> | null = null;
let orderPollStartupTimer: ReturnType<typeof setTimeout> | null = null;
let isTickRunning = false;
let isOrderPollRunning = false;
let schedulerGeneration = 0;

const INITIAL_SYNC_DELAY_MS = 5_000;
const INITIAL_ORDER_POLL_DELAY_MS = 8_000;

async function runOrderPollTick() {
  if (isOrderPollRunning) return;
  isOrderPollRunning = true;
  const leaseOwner = buildLeaseOwnerId('order_poll:scheduler');
  let leaseAcquired = false;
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

    const orderStats = await reconcilePendingEwityOrders();
    if (orderStats.retried > 0 || orderStats.changed > 0) {
      console.log(
        `[EwityScheduler] Fast order poll updated orders: retried=${orderStats.retried}, polled=${orderStats.polled}, changed=${orderStats.changed}`
      );
    }

    const paymentStats = await reconcileAwaitingEwityPayments();
    if (paymentStats.settled > 0) {
      console.log(
        `[EwityScheduler] Settled awaiting Ewity payments: checked=${paymentStats.checked}, settled=${paymentStats.settled}`
      );
    }
  } catch (err) {
    console.warn(
      '[EwityScheduler] Fast order poll warning:',
      err instanceof Error ? err.message : err
    );
  } finally {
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

async function runScheduledTick() {
  if (isTickRunning) {
    console.log('[EwityScheduler] Skipping overlapping scheduled sync tick.');
    return;
  }
  isTickRunning = true;
  try {
    try {
      const result = await runFullCatalogueSync('full', 'scheduler');
      const c = result.counts;
      const errorSuffix = c.failed > 0 ? `, errors=${c.failed}` : '';
      console.log(
        `[EwityScheduler] Completed catalogue sync (${result.status}): fetched=${c.fetched}, created=${c.created}, updated=${c.updated}, deactivated=${c.deactivated}, categoriesCreated=${c.categoriesCreated}${errorSuffix}`
      );
    } catch (syncErr) {
      const msg = syncErr instanceof Error ? syncErr.message : String(syncErr);
      if (msg.toLowerCase().includes('already in progress')) {
        console.log('[EwityScheduler] Skipping catalogue sync tick — another sync is already in progress.');
      } else {
        console.error('[EwityScheduler] Scheduled sync failed:', msg);
      }
    }

    await runOrderPollTick();
  } catch (err) {
    console.error(
      '[EwityScheduler] Scheduled reconciliation failed:',
      err instanceof Error ? err.message : err
    );
  } finally {
    isTickRunning = false;
  }
}

export async function startEwityScheduler(): Promise<void> {
  if (syncTimer || startupTimer || orderPollTimer || orderPollStartupTimer) return;

  const myGeneration = ++schedulerGeneration;
  const cfg = getEwityConfig();

  if (!cfg.schedulerEnabled) {
    console.log('[EwityScheduler] Disabled via EWITY_ENABLE_SCHEDULER=false.');
    return;
  }

  let effectiveLocationId = '';
  try {
    effectiveLocationId = await getEffectiveOnlineLocationId();
  } catch (err) {
    console.warn(
      '[EwityScheduler] Could not resolve saved Ewity location ID:',
      err instanceof Error ? err.message : err
    );
  }

  // Bail out if stopped or restarted while awaiting Firestore
  if (
    myGeneration !== schedulerGeneration ||
    syncTimer ||
    startupTimer ||
    orderPollTimer ||
    orderPollStartupTimer
  ) {
    return;
  }

  const status = getEwityConfigStatus(effectiveLocationId);
  if (!status.configured) {
    console.log(
      `[EwityScheduler] Paused — awaiting Ewity credentials (${status.missingVars.join(', ')}).`
    );
    return;
  }

  const intervalMs = cfg.syncIntervalMinutes * 60 * 1000;
  const orderPollMs = cfg.orderPollIntervalSeconds * 1000;
  console.log(
    `[EwityScheduler] Starting catalogue sync (every ${cfg.syncIntervalMinutes}m) and order status poll (every ${cfg.orderPollIntervalSeconds}s) for location ${effectiveLocationId}.`
  );

  startupTimer = setTimeout(() => {
    startupTimer = null;
    if (myGeneration !== schedulerGeneration) return;
    void runScheduledTick();
  }, INITIAL_SYNC_DELAY_MS);
  startupTimer.unref();

  syncTimer = setInterval(() => {
    if (myGeneration !== schedulerGeneration) return;
    void runScheduledTick();
  }, intervalMs);
  syncTimer.unref();

  orderPollStartupTimer = setTimeout(() => {
    orderPollStartupTimer = null;
    if (myGeneration !== schedulerGeneration) return;
    void runOrderPollTick();
  }, INITIAL_ORDER_POLL_DELAY_MS);
  orderPollStartupTimer.unref();

  orderPollTimer = setInterval(() => {
    if (myGeneration !== schedulerGeneration) return;
    void runOrderPollTick();
  }, orderPollMs);
  orderPollTimer.unref();
}

export function stopEwityScheduler(): void {
  schedulerGeneration += 1;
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

export async function restartEwityScheduler(): Promise<void> {
  stopEwityScheduler();
  await startEwityScheduler();
}

