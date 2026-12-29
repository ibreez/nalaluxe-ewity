import express, { type Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, formatAdminFirestoreError } from './firebaseAdmin.js';
import {
  ewityClient,
  EwityApiError,
  EwityConfigError,
  getEwityConfigStatus,
} from './ewityClient.js';
import {
  getSafeEwityDashboardState,
  runFullCatalogueSync,
} from './ewityCatalogueSyncService.js';
import { submitOrderToEwity, syncOrderWithEwity } from './ewityOrderService.js';
import { recordPaymentInEwity } from './payments/paymentService.js';
import { restartEwityScheduler } from './schedulerService.js';
import {
  PaymentConfigError,
  PaymentSignatureError,
  PaymentUnsupportedError,
  PaymentValidationError,
} from './payments/types.js';
import { isValidId } from './validation.js';
import {
  createRequireEwitySyncCaller,
  EwitySyncAuthDeps,
  ServiceAuthenticatedRequest,
} from './ewitySyncAuth.js';
import { redactSensitiveText } from './ewitySyncProxyClient.js';
import {
  generateEwityConnectionCode,
  type GeneratedEwityConnectCode,
} from './ewityConnectService.js';
import {
  cancelCatalogueSyncJob,
  CatalogueSyncJobError,
  getSyncJobStatus,
  listSyncJobHistory,
  previewCatalogueSync,
  processCatalogueSyncBatch,
  resumeCatalogueSyncJob,
  startCatalogueSyncJob,
} from './ewityCatalogueSyncJobService.js';
import { DurableDispatchUnconfiguredError } from './cloudTasksDispatcher.js';

export interface EwityInternalRouterDeps {
  authDeps?: EwitySyncAuthDeps;
  getStatusFn?: typeof getSafeEwityDashboardState;
  getConfigStatusFn?: typeof getEwityConfigStatus;
  testConnectionFn?: () => Promise<Record<string, unknown>>;
  saveLocationConfigFn?: (params: {
    selectedLocationId: string | null;
    selectedLocationName: string | null;
    actorUid: string;
  }) => Promise<void>;
  restartSchedulerFn?: () => Promise<unknown> | void;
  runSyncFn?: (
    trigger: 'manual',
    actorUid: string,
    overrideLocationId?: string
  ) => Promise<Record<string, unknown> & { logId?: string; status?: string; counts?: unknown }>;
  submitOrderFn?: (
    orderId: string,
    actorUid: string
  ) => Promise<Record<string, unknown> & { syncStatus?: string; ewityOrderId?: string | null }>;
  syncOrderFn?: (
    orderId: string,
    actorUid: string
  ) => Promise<
    Record<string, unknown> & {
      ewityStatus?: string | null;
      websiteStatus?: string | null;
      ewityBillId?: string | null;
      ewityPaid?: boolean;
    }
  >;
  settlePaymentFn?: (
    paymentId: string,
    actorUid: string,
    options?: { allowRetryAfterManualReview?: boolean }
  ) => Promise<Record<string, unknown>>;
  writeAuditLogFn?: (
    actorUid: string,
    actorEmail: string | null,
    action: string,
    target: string,
    metadata?: Record<string, unknown>
  ) => Promise<void>;
  generateConnectionCodeFn?: (params: {
    actorUid: string;
    actorEmail?: string | null;
  }) => Promise<GeneratedEwityConnectCode>;
  previewSyncJobFn?: typeof previewCatalogueSync;
  startSyncJobFn?: typeof startCatalogueSyncJob;
  getSyncJobFn?: typeof getSyncJobStatus;
  listSyncJobsFn?: typeof listSyncJobHistory;
  resumeSyncJobFn?: typeof resumeCatalogueSyncJob;
  cancelSyncJobFn?: typeof cancelCatalogueSyncJob;
  runSyncBatchFn?: typeof processCatalogueSyncBatch;
}

function sendInternalPaymentError(res: Response, err: unknown) {
  if (
    err instanceof PaymentConfigError ||
    err instanceof PaymentValidationError ||
    err instanceof PaymentUnsupportedError ||
    err instanceof PaymentSignatureError
  ) {
    return res.status(err.status).json({
      error: redactSensitiveText(err.message),
      code: err.code,
      ...(err instanceof PaymentConfigError ? { missingVars: err.missingVars } : {}),
    });
  }
  const formatted = formatAdminFirestoreError(err);
  return res.status(formatted.status).json({
    error: redactSensitiveText(formatted.message),
    code: formatted.code,
  });
}

function sendInternalSyncJobError(res: Response, err: unknown) {
  if (err instanceof CatalogueSyncJobError) {
    return res.status(err.status).json({
      error: redactSensitiveText(err.message),
      code: err.code,
      ...(err.details || {}),
    });
  }
  if (err instanceof DurableDispatchUnconfiguredError) {
    return res.status(err.status).json({
      error: redactSensitiveText(err.message),
      code: err.code,
      missingVars: err.missingVars,
    });
  }
  if (err instanceof EwityConfigError) {
    return res.status(424).json({
      error: redactSensitiveText(err.message),
      code: err.code,
      missingVars: err.missingVars,
    });
  }
  if (err instanceof EwityApiError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
      error: redactSensitiveText(err.message),
      code: err.code,
    });
  }
  const formatted = formatAdminFirestoreError(err);
  return res.status(formatted.status).json({
    error: redactSensitiveText(formatted.message),
    code: formatted.code,
  });
}

async function defaultSaveLocationConfig(params: {
  selectedLocationId: string | null;
  selectedLocationName: string | null;
  actorUid: string;
}): Promise<void> {
  await adminDb.doc('settings/ewity_config').set(
    {
      selectedLocationId: params.selectedLocationId,
      selectedLocationName: params.selectedLocationName,
      updatedBy: params.actorUid,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

async function defaultWriteAuditLog(
  actorUid: string,
  actorEmail: string | null,
  action: string,
  target: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  try {
    await adminDb.collection('audit_logs').add({
      actorUid,
      actorEmail,
      action,
      target,
      metadata: metadata || {},
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.warn('[EwityInternal] Failed to record audit event:', action, err);
  }
}

/**
 * Internal Ewity API router hosted on `ewity-sync` (`/api/internal/ewity/*`).
 * Every endpoint requires a verified Google-signed Cloud Run OIDC ID token
 * from an allowlisted caller service account.
 */
export function createEwityInternalRouter(deps: EwityInternalRouterDeps = {}) {
  const router = express.Router();
  const requireCaller = createRequireEwitySyncCaller(deps.authDeps);

  const getStatusFn = deps.getStatusFn || getSafeEwityDashboardState;
  const getConfigStatusFn = deps.getConfigStatusFn || getEwityConfigStatus;
  const testConnectionFn =
    deps.testConnectionFn || (() => ewityClient.testConnection() as Promise<Record<string, unknown>>);
  const saveLocationConfigFn = deps.saveLocationConfigFn || defaultSaveLocationConfig;
  const restartSchedulerFn = deps.restartSchedulerFn || restartEwityScheduler;
  const runSyncFn =
    deps.runSyncFn ||
    ((trigger, actorUid, overrideLocationId) =>
      runFullCatalogueSync(trigger, actorUid, overrideLocationId) as unknown as Promise<
        Record<string, unknown> & { logId?: string; status?: string; counts?: unknown }
      >);
  const submitOrderFn =
    deps.submitOrderFn ||
    ((orderId, actorUid) =>
      submitOrderToEwity(orderId, actorUid) as unknown as Promise<
        Record<string, unknown> & { syncStatus?: string; ewityOrderId?: string | null }
      >);
  const syncOrderFn =
    deps.syncOrderFn ||
    ((orderId, actorUid) =>
      syncOrderWithEwity(orderId, actorUid) as unknown as Promise<
        Record<string, unknown> & {
          ewityStatus?: string | null;
          websiteStatus?: string | null;
          ewityBillId?: string | null;
          ewityPaid?: boolean;
        }
      >);
  const settlePaymentFn =
    deps.settlePaymentFn ||
    ((paymentId, actorUid, options) =>
      recordPaymentInEwity(paymentId, actorUid, options) as unknown as Promise<
        Record<string, unknown>
      >);
  const writeAuditLogFn = deps.writeAuditLogFn || defaultWriteAuditLog;
  const generateConnectionCodeFn = deps.generateConnectionCodeFn || generateEwityConnectionCode;
  const previewSyncJobFn = deps.previewSyncJobFn || previewCatalogueSync;
  const startSyncJobFn = deps.startSyncJobFn || startCatalogueSyncJob;
  const getSyncJobFn = deps.getSyncJobFn || getSyncJobStatus;
  const listSyncJobsFn = deps.listSyncJobsFn || listSyncJobHistory;
  const resumeSyncJobFn = deps.resumeSyncJobFn || resumeCatalogueSyncJob;
  const cancelSyncJobFn = deps.cancelSyncJobFn || cancelCatalogueSyncJob;
  const runSyncBatchFn = deps.runSyncBatchFn || processCatalogueSyncBatch;

  router.use(requireCaller);

  router.get('/status', async (_req, res) => {
    try {
      const state = await getStatusFn();
      res.json(state);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  router.get('/stores', async (_req, res) => {
    try {
      const status = getConfigStatusFn();
      if (!status.hasToken) {
        return res.status(424).json({
          error: 'EWITY_PLATFORM_TOKEN is not configured yet.',
          code: 'EWITY_NOT_CONFIGURED',
          missingVars: ['EWITY_PLATFORM_TOKEN'],
        });
      }
      const result = await testConnectionFn();
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: redactSensitiveText(err.message),
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: redactSensitiveText(err.message),
          code: err.code,
        });
      }
      const message = err instanceof Error ? err.message : 'Failed to connect to Ewity.';
      res.status(502).json({
        error: redactSensitiveText(message),
        code: 'EWITY_CONNECTION_FAILED',
      });
    }
  });

  router.post('/config', async (req: ServiceAuthenticatedRequest, res) => {
    const { selectedLocationId, selectedLocationName } = req.body || {};
    if (
      selectedLocationId !== undefined &&
      selectedLocationId !== null &&
      !isValidId(String(selectedLocationId))
    ) {
      return res.status(400).json({ error: 'Invalid online location ID format.' });
    }

    const actor = req.ewityActor!;
    const cleanLocationId = selectedLocationId ? String(selectedLocationId).trim() : null;
    const cleanLocationName = selectedLocationName
      ? String(selectedLocationName).trim().slice(0, 120)
      : null;

    try {
      await saveLocationConfigFn({
        selectedLocationId: cleanLocationId,
        selectedLocationName: cleanLocationName,
        actorUid: actor.uid,
      });

      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.config.updated',
        'settings/ewity_config',
        { selectedLocationId: cleanLocationId }
      );

      // Restarts the scheduler on the handling instance only; other instances pick up
      // saved settings/ewity_config changes on their next scheduled tick.
      void restartSchedulerFn();

      res.json({ success: true });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  router.post('/sync', async (req: ServiceAuthenticatedRequest, res) => {
    const overrideLocationId = req.body?.locationId ? String(req.body.locationId).trim() : undefined;
    if (overrideLocationId && !isValidId(overrideLocationId)) {
      return res.status(400).json({ error: 'Invalid locationId format.' });
    }

    const actor = req.ewityActor!;
    try {
      const result = await runSyncFn('manual', actor.uid, overrideLocationId);
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.sync.manual',
        `ewity_sync_logs/${result.logId || 'unknown'}`,
        { status: result.status, counts: result.counts }
      );
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: redactSensitiveText(err.message),
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof Error && err.message.includes('already in progress')) {
        return res.status(409).json({
          error: redactSensitiveText(err.message),
          code: 'SYNC_IN_PROGRESS',
        });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: redactSensitiveText(err.message),
          code: err.code,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  router.post('/orders/:orderId/submit', async (req: ServiceAuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Invalid orderId format.' });
    }

    const actor = req.ewityActor!;
    try {
      const result = await submitOrderFn(orderId, actor.uid);
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.order.manual_submit',
        `orders/${orderId}`,
        { syncStatus: result.syncStatus, ewityOrderId: result.ewityOrderId ?? null }
      );
      if (result.syncStatus === 'not_configured') {
        return res.status(424).json({
          error: 'Ewity API credentials are not configured yet.',
          code: 'EWITY_NOT_CONFIGURED',
          result,
        });
      }
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: redactSensitiveText(err.message),
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  router.post('/orders/:orderId/sync', async (req: ServiceAuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Invalid orderId format.' });
    }

    const actor = req.ewityActor!;
    try {
      const result = await syncOrderFn(orderId, actor.uid);
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.order.manual_status_sync',
        `orders/${orderId}`,
        {
          ewityStatus: result.ewityStatus ?? null,
          websiteStatus: result.websiteStatus ?? null,
          ewityBillId: result.ewityBillId ?? null,
          ewityPaid: Boolean(result.ewityPaid),
        }
      );
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: redactSensitiveText(err.message),
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: redactSensitiveText(err.message),
          code: err.code,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  router.post('/payments/:paymentId/settle', async (req: ServiceAuthenticatedRequest, res) => {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!isValidId(paymentId)) {
      return res.status(400).json({ error: 'Valid paymentId is required.' });
    }

    const actor = req.ewityActor!;
    try {
      const allowRetryAfterManualReview = req.body?.confirmManualRetry === true;
      const result = await settlePaymentFn(paymentId, actor.uid, {
        allowRetryAfterManualReview,
      });
      res.json(result);
    } catch (err) {
      sendInternalPaymentError(res, err);
    }
  });

  router.post('/connection-code', async (req: ServiceAuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = req.ewityActor!;
    try {
      const generated = await generateConnectionCodeFn({
        actorUid: actor.uid,
        actorEmail: actor.email,
      });

      // Never record plaintext pairing code or hash in audit logs
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.connect_code.generated',
        'ewity_connect_codes',
        {
          expiresAt: generated.expiresAt,
          expiresInSeconds: generated.expiresInSeconds,
          externalAccountId: generated.externalAccountId,
        }
      );

      res.status(201).json(generated);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({
        error: redactSensitiveText(formatted.message),
        code: formatted.code,
      });
    }
  });

  // =========================================================================
  // Durable, Resumable Catalogue Sync Job Endpoints (OIDC caller authenticated)
  // =========================================================================
  router.post('/catalogue-sync/preview', async (req: ServiceAuthenticatedRequest, res) => {
    const requestedLocationId = req.body?.locationId
      ? String(req.body.locationId).trim()
      : undefined;
    if (requestedLocationId && !isValidId(requestedLocationId)) {
      return res.status(400).json({ error: 'Invalid locationId format.' });
    }
    try {
      const preview = await previewSyncJobFn({ requestedLocationId });
      res.json(preview);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  router.post('/catalogue-sync/jobs', async (req: ServiceAuthenticatedRequest, res) => {
    const actor = req.ewityActor!;
    const requestedLocationId = req.body?.locationId
      ? String(req.body.locationId).trim()
      : undefined;
    if (requestedLocationId && !isValidId(requestedLocationId)) {
      return res.status(400).json({ error: 'Invalid locationId format.' });
    }
    const confirmed = req.body?.confirmed === true;
    try {
      const job = await startSyncJobFn({
        actorUid: actor.uid,
        actorEmail: actor.email,
        locationId: requestedLocationId,
        confirmed,
      });
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.sync_job.started',
        `ewity_catalogue_sync_jobs/${job.jobId}`,
        {
          locationId: job.locationId,
          totalProducts: job.totalProducts,
          totalBatches: job.totalBatches,
          batchSize: job.batchSize,
        }
      );
      res.status(202).json(job);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  router.get('/catalogue-sync/jobs', async (req, res) => {
    const rawLimit = Number(req.query.limit || 25);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 25;
    try {
      const jobs = await listSyncJobsFn(limit);
      res.json({ jobs });
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  router.get('/catalogue-sync/jobs/:jobId', async (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidId(jobId)) {
      return res.status(400).json({ error: 'Invalid jobId format.' });
    }
    try {
      const job = await getSyncJobFn(jobId, { includeFailures: true });
      res.json(job);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  router.post('/catalogue-sync/jobs/:jobId/resume', async (req: ServiceAuthenticatedRequest, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidId(jobId)) {
      return res.status(400).json({ error: 'Invalid jobId format.' });
    }
    const actor = req.ewityActor!;
    const retryFailedOnly = req.body?.retryFailedOnly === true;
    try {
      const job = await resumeSyncJobFn({
        jobId,
        actorUid: actor.uid,
        actorEmail: actor.email,
        retryFailedOnly,
      });
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        retryFailedOnly ? 'ewity.sync_job.retried_failed' : 'ewity.sync_job.resumed',
        `ewity_catalogue_sync_jobs/${job.jobId}`,
        {
          locationId: job.locationId,
          retryFailedOnly,
          runGeneration: job.runGeneration,
        }
      );
      res.status(202).json(job);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  router.post('/catalogue-sync/jobs/:jobId/cancel', async (req: ServiceAuthenticatedRequest, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidId(jobId)) {
      return res.status(400).json({ error: 'Invalid jobId format.' });
    }
    const actor = req.ewityActor!;
    try {
      const job = await cancelSyncJobFn({
        jobId,
        actorUid: actor.uid,
        actorEmail: actor.email,
      });
      await writeAuditLogFn(
        actor.uid,
        actor.email,
        'ewity.sync_job.cancelled',
        `ewity_catalogue_sync_jobs/${job.jobId}`,
        {
          locationId: job.locationId,
          status: job.status,
          cancelRequested: job.cancelRequested,
        }
      );
      res.json(job);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  // Cloud Tasks OIDC worker target for durable batch execution
  router.post('/catalogue-sync/jobs/:jobId/run-batch', async (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidId(jobId)) {
      return res.status(400).json({ error: 'Invalid jobId format.' });
    }
    const batchIndex =
      typeof req.body?.batchIndex === 'number' && Number.isInteger(req.body.batchIndex)
        ? req.body.batchIndex
        : undefined;
    const retryFailedOnly = req.body?.retryFailedOnly === true;
    const reconcileOnly = req.body?.reconcileOnly === true;
    const runGeneration =
      typeof req.body?.runGeneration === 'number' && Number.isInteger(req.body.runGeneration)
        ? req.body.runGeneration
        : undefined;
    try {
      const result = await runSyncBatchFn({
        jobId,
        batchIndex,
        retryFailedOnly,
        reconcileOnly,
        runGeneration,
      });
      res.status(200).json(result);
    } catch (err) {
      sendInternalSyncJobError(res, err);
    }
  });

  return router;
}
