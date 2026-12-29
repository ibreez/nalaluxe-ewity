import express, { type RequestHandler, type Response } from 'express';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, formatAdminFirestoreError } from './firebaseAdmin.js';
import { AuthenticatedRequest, requireAdmin as defaultRequireAdmin } from './authMiddleware.js';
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
  ewitySyncProxyClient,
  EwitySyncProxyClient,
  EwitySyncProxyError,
  isEwityProxyMode,
  redactSensitiveText,
} from './ewitySyncProxyClient.js';
import { isValidId } from './validation.js';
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
  resumeCatalogueSyncJob,
  startCatalogueSyncJob,
} from './ewityCatalogueSyncJobService.js';
import { DurableDispatchUnconfiguredError } from './cloudTasksDispatcher.js';

export interface EwityAdminRouterDeps {
  requireAdminMiddleware?: RequestHandler;
  isProxyModeFn?: () => boolean;
  proxyClient?: EwitySyncProxyClient;
  writeAuditLogFn?: (
    actorUid: string,
    actorEmail: string | null,
    action: string,
    target: string,
    metadata?: Record<string, unknown>
  ) => Promise<void>;
  sendPaymentErrorFn?: (res: Response, err: unknown) => unknown;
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
}

function sendProxyError(res: Response, err: unknown): boolean {
  if (err instanceof EwitySyncProxyError) {
    const payload = err.body
      ? {
          ...err.body,
          error: err.message,
          code: err.code,
        }
      : {
          error: err.message,
          code: err.code,
        };
    res.status(err.status).json(payload);
    return true;
  }
  return false;
}

function defaultSendPaymentError(res: Response, err: unknown) {
  const formatted = formatAdminFirestoreError(err);
  res.status(formatted.status).json({
    error: redactSensitiveText(formatted.message),
    code: formatted.code,
  });
}

function sendSyncJobError(res: Response, err: unknown) {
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

async function defaultWriteAuditLog(
  actorUid: string,
  actorEmail: string | null,
  action: string,
  target: string,
  metadata?: Record<string, unknown>
) {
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
    console.warn('[EwityAdmin] Failed to record audit event:', action, err);
  }
}

/**
 * Mounts all 7 same-origin NalaLuxe admin Ewity routes under `/api/admin`.
 * - Every route requires Firebase Admin auth (`requireAdmin`).
 * - In proxy mode (NalaLuxe storefront), routes forward strictly to `ewity-sync`
 *   using Google-signed Cloud Run OIDC identity tokens (no local Ewity calls).
 * - In owner/standalone mode (`ewity-sync` or local dev), routes execute locally.
 */
export function createEwityAdminRouter(deps: EwityAdminRouterDeps = {}) {
  const router = express.Router();
  const requireAdmin = deps.requireAdminMiddleware || defaultRequireAdmin;
  const isProxyModeFn = deps.isProxyModeFn || isEwityProxyMode;
  const proxyClient = deps.proxyClient || ewitySyncProxyClient;
  const writeAuditLog = deps.writeAuditLogFn || defaultWriteAuditLog;
  const sendPaymentError = deps.sendPaymentErrorFn || defaultSendPaymentError;
  const generateConnectionCodeFn = deps.generateConnectionCodeFn || generateEwityConnectionCode;
  const previewSyncJobFn = deps.previewSyncJobFn || previewCatalogueSync;
  const startSyncJobFn = deps.startSyncJobFn || startCatalogueSyncJob;
  const getSyncJobFn = deps.getSyncJobFn || getSyncJobStatus;
  const listSyncJobsFn = deps.listSyncJobsFn || listSyncJobHistory;
  const resumeSyncJobFn = deps.resumeSyncJobFn || resumeCatalogueSyncJob;
  const cancelSyncJobFn = deps.cancelSyncJobFn || cancelCatalogueSyncJob;

  router.get('/integrations/ewity/status', requireAdmin, async (req: AuthenticatedRequest, res) => {
    if (isProxyModeFn()) {
      try {
        const state = await proxyClient.getStatus({
          uid: req.authUser!.uid,
          email: req.authUser!.email,
        });
        return res.json(state);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to retrieve Ewity status from ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const state = await getSafeEwityDashboardState();
      res.json(state);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  router.get('/integrations/ewity/stores', requireAdmin, async (req: AuthenticatedRequest, res) => {
    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.getStores({
          uid: req.authUser!.uid,
          email: req.authUser!.email,
        });
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to retrieve Ewity stores from ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const status = getEwityConfigStatus();
      if (!status.hasToken) {
        return res.status(424).json({
          error: 'EWITY_PLATFORM_TOKEN is not configured yet.',
          code: 'EWITY_NOT_CONFIGURED',
          missingVars: ['EWITY_PLATFORM_TOKEN'],
        });
      }
      const result = await ewityClient.testConnection();
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: err.message,
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: err.message,
          code: err.code,
        });
      }
      const message = err instanceof Error ? err.message : 'Failed to connect to Ewity.';
      res.status(502).json({ error: message, code: 'EWITY_CONNECTION_FAILED' });
    }
  });

  router.post('/integrations/ewity/config', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const { selectedLocationId, selectedLocationName } = req.body || {};
    if (
      selectedLocationId !== undefined &&
      selectedLocationId !== null &&
      !isValidId(String(selectedLocationId))
    ) {
      return res.status(400).json({ error: 'Invalid online location ID format.' });
    }

    const cleanLocationId = selectedLocationId ? String(selectedLocationId).trim() : null;
    const cleanLocationName = selectedLocationName
      ? String(selectedLocationName).trim().slice(0, 120)
      : null;

    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.saveConfig(
          {
            selectedLocationId: cleanLocationId,
            selectedLocationName: cleanLocationName,
          },
          {
            uid: req.authUser!.uid,
            email: req.authUser!.email,
          }
        );
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to save Ewity configuration via ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      await adminDb.doc('settings/ewity_config').set(
        {
          selectedLocationId: cleanLocationId,
          selectedLocationName: cleanLocationName,
          updatedBy: req.authUser!.uid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'ewity.config.updated',
        'settings/ewity_config',
        { selectedLocationId: cleanLocationId }
      );

      // Restarts the scheduler on the handling instance only; other instances pick up
      // saved settings/ewity_config changes on their next scheduled tick.
      void restartEwityScheduler();

      res.json({ success: true });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  router.post('/integrations/ewity/sync', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const overrideLocationId = req.body?.locationId ? String(req.body.locationId).trim() : undefined;
    if (overrideLocationId && !isValidId(overrideLocationId)) {
      return res.status(400).json({ error: 'Invalid locationId format.' });
    }

    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.triggerSync(
          { locationId: overrideLocationId },
          {
            uid: req.authUser!.uid,
            email: req.authUser!.email,
          }
        );
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to trigger Ewity sync via ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const result = await runFullCatalogueSync('manual', req.authUser!.uid, overrideLocationId);
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'ewity.sync.manual',
        `ewity_sync_logs/${result.logId}`,
        { status: result.status, counts: result.counts }
      );
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: err.message,
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof Error && err.message.includes('already in progress')) {
        return res.status(409).json({ error: err.message, code: 'SYNC_IN_PROGRESS' });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: err.message,
          code: err.code,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  router.post('/orders/:orderId/ewity-submit', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Invalid orderId format.' });
    }

    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.submitOrder(orderId, {
          uid: req.authUser!.uid,
          email: req.authUser!.email,
        });
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to submit order via ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const result = await submitOrderToEwity(orderId, req.authUser!.uid);
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'ewity.order.manual_submit',
        `orders/${orderId}`,
        { syncStatus: result.syncStatus, ewityOrderId: result.ewityOrderId }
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
          error: err.message,
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  router.post('/orders/:orderId/ewity-sync', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Invalid orderId format.' });
    }

    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.syncOrder(orderId, {
          uid: req.authUser!.uid,
          email: req.authUser!.email,
        });
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to sync order status via ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const result = await syncOrderWithEwity(orderId, req.authUser!.uid);
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'ewity.order.manual_status_sync',
        `orders/${orderId}`,
        {
          ewityStatus: result.ewityStatus,
          websiteStatus: result.websiteStatus,
          ewityBillId: result.ewityBillId || null,
          ewityPaid: Boolean(result.ewityPaid),
        }
      );
      res.json(result);
    } catch (err) {
      if (err instanceof EwityConfigError) {
        return res.status(424).json({
          error: err.message,
          code: err.code,
          missingVars: err.missingVars,
        });
      }
      if (err instanceof EwityApiError) {
        return res.status(err.status >= 400 && err.status < 600 ? err.status : 502).json({
          error: err.message,
          code: err.code,
        });
      }
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  router.post('/payments/:paymentId/settle-ewity', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!isValidId(paymentId)) {
      return res.status(400).json({ error: 'Valid paymentId is required.' });
    }

    const allowRetryAfterManualReview = req.body?.confirmManualRetry === true;

    if (isProxyModeFn()) {
      try {
        const result = await proxyClient.settlePayment(
          paymentId,
          { confirmManualRetry: allowRetryAfterManualReview },
          {
            uid: req.authUser!.uid,
            email: req.authUser!.email,
          }
        );
        return res.json(result);
      } catch (err) {
        if (sendProxyError(res, err)) return;
        return res.status(502).json({
          error: 'Failed to settle payment via ewity-sync.',
          code: 'EWITY_SYNC_UNREACHABLE',
        });
      }
    }

    try {
      const result = await recordPaymentInEwity(paymentId, req.authUser!.uid, {
        allowRetryAfterManualReview,
      });
      res.json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  router.post(
    '/integrations/ewity/connection-code',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const actor = {
        uid: req.authUser!.uid,
        email: req.authUser!.email,
      };

      if (isProxyModeFn()) {
        try {
          const result = await proxyClient.generateConnectionCode(actor);
          return res.status(201).json(result);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to generate Ewity connection code via ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const generated = await generateConnectionCodeFn({
          actorUid: actor.uid,
          actorEmail: actor.email,
        });

        // Never record plaintext pairing code or hash in audit logs
        await writeAuditLog(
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
    }
  );

  // =========================================================================
  // Durable, Resumable Catalogue Sync Job Routes (Admin authenticated)
  // =========================================================================
  router.post(
    '/integrations/ewity/sync/preview',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const requestedLocationId = req.body?.locationId
        ? String(req.body.locationId).trim()
        : undefined;
      if (requestedLocationId && !isValidId(requestedLocationId)) {
        return res.status(400).json({ error: 'Invalid locationId format.' });
      }
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (isProxyModeFn()) {
        try {
          const preview = await proxyClient.previewCatalogueSync(
            { locationId: requestedLocationId },
            actor
          );
          return res.json(preview);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to preview catalogue sync via ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const preview = await previewSyncJobFn({ requestedLocationId });
        res.json(preview);
      } catch (err) {
        sendSyncJobError(res, err);
      }
    }
  );

  router.post(
    '/integrations/ewity/sync/jobs',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const requestedLocationId = req.body?.locationId
        ? String(req.body.locationId).trim()
        : undefined;
      if (requestedLocationId && !isValidId(requestedLocationId)) {
        return res.status(400).json({ error: 'Invalid locationId format.' });
      }
      const confirmed = req.body?.confirmed === true;
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (!confirmed) {
        return res.status(400).json({
          error: 'Explicit administrator confirmation is required before starting a catalogue sync.',
          code: 'CONFIRMATION_REQUIRED',
        });
      }

      if (isProxyModeFn()) {
        try {
          const job = await proxyClient.startCatalogueSyncJob(
            { locationId: requestedLocationId, confirmed: true },
            actor
          );
          return res.status(202).json(job);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to start durable catalogue sync via ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const job = await startSyncJobFn({
          actorUid: actor.uid,
          actorEmail: actor.email,
          locationId: requestedLocationId,
          confirmed: true,
        });
        await writeAuditLog(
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
        sendSyncJobError(res, err);
      }
    }
  );

  router.get(
    '/integrations/ewity/sync/jobs',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const rawLimit = Number(req.query.limit || 25);
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
        : 25;
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (isProxyModeFn()) {
        try {
          const data = await proxyClient.listCatalogueSyncJobs(limit, actor);
          return res.json(data);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to fetch catalogue sync history from ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const jobs = await listSyncJobsFn(limit);
        res.json({ jobs });
      } catch (err) {
        sendSyncJobError(res, err);
      }
    }
  );

  router.get(
    '/integrations/ewity/sync/jobs/:jobId',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const jobId = String(req.params.jobId || '').trim();
      if (!isValidId(jobId)) {
        return res.status(400).json({ error: 'Invalid jobId format.' });
      }
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (isProxyModeFn()) {
        try {
          const job = await proxyClient.getCatalogueSyncJob(jobId, actor);
          return res.json(job);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to fetch catalogue sync job status from ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const job = await getSyncJobFn(jobId, { includeFailures: true });
        res.json(job);
      } catch (err) {
        sendSyncJobError(res, err);
      }
    }
  );

  router.post(
    '/integrations/ewity/sync/jobs/:jobId/resume',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const jobId = String(req.params.jobId || '').trim();
      if (!isValidId(jobId)) {
        return res.status(400).json({ error: 'Invalid jobId format.' });
      }
      const retryFailedOnly = req.body?.retryFailedOnly === true;
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (isProxyModeFn()) {
        try {
          const job = await proxyClient.resumeCatalogueSyncJob(
            jobId,
            { retryFailedOnly },
            actor
          );
          return res.status(202).json(job);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to resume catalogue sync job via ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const job = await resumeSyncJobFn({
          jobId,
          actorUid: actor.uid,
          actorEmail: actor.email,
          retryFailedOnly,
        });
        await writeAuditLog(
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
        sendSyncJobError(res, err);
      }
    }
  );

  router.post(
    '/integrations/ewity/sync/jobs/:jobId/cancel',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      const jobId = String(req.params.jobId || '').trim();
      if (!isValidId(jobId)) {
        return res.status(400).json({ error: 'Invalid jobId format.' });
      }
      const actor = { uid: req.authUser!.uid, email: req.authUser!.email };

      if (isProxyModeFn()) {
        try {
          const job = await proxyClient.cancelCatalogueSyncJob(jobId, actor);
          return res.json(job);
        } catch (err) {
          if (sendProxyError(res, err)) return;
          return res.status(502).json({
            error: 'Failed to cancel catalogue sync job via ewity-sync.',
            code: 'EWITY_SYNC_UNREACHABLE',
          });
        }
      }

      try {
        const job = await cancelSyncJobFn({
          jobId,
          actorUid: actor.uid,
          actorEmail: actor.email,
        });
        await writeAuditLog(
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
        sendSyncJobError(res, err);
      }
    }
  );

  return router;
}
