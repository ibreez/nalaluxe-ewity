import express from 'express';
import path from 'path';
import nodemailer from 'nodemailer';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
import { FieldValue } from 'firebase-admin/firestore';

import { adminDb, formatAdminFirestoreError } from './server/firebaseAdmin.js';
import {
  AuthenticatedRequest,
  requireAdmin,
  requireAuth,
} from './server/authMiddleware.js';
import {
  escapeHtml,
  isAllowedInstagramUrl,
  isFiniteNonNegativeNumber,
  isNonEmptyString,
  isValidEmail,
  isValidId,
  safeEqual,
  stripHeaderNewlines,
} from './server/validation.js';
import { createRateLimiter } from './server/rateLimit.js';
import { getEwityConfigStatus } from './server/ewityClient.js';
import {
  startEwityScheduler,
  stopEwityScheduler,
  trackBackgroundJob,
  waitForActiveEwityJobs,
} from './server/schedulerService.js';
import {
  claimEwityWebhook,
  processClaimedEwityWebhook,
  verifyEwityWebhookSignature,
} from './server/webhookService.js';
import {
  buildAppUiPageDocument,
  buildAppUiTabDocument,
  handleAppUiAction,
  verifyEwityContextJwt,
} from './server/ewityAppUiService.js';
import { createServerOrder } from './server/orderService.js';
import { validateCartAuthoritative } from './server/ewityOrderService.js';
import { createEwityAdminRouter } from './server/ewityAdminProxyRoutes.js';
import { createEwityInternalRouter } from './server/ewityInternalRoutes.js';
import {
  getEwitySyncServiceUrl,
  isEwityProxyMode,
  redactSensitiveText,
} from './server/ewitySyncProxyClient.js';
import {
  getEwityConnectResponse,
  verifyAndConsumeEwityConnectionCode,
  verifyEwityPlatformBearerToken,
} from './server/ewityConnectService.js';
import {
  escapeMarkdownV2,
  getPublicTelegramInfo,
  sendServerTelegramMessage,
  setServerTelegramWebhook,
} from './server/telegramServerService.js';
import {
  adminUpdatePaymentConfig,
  getAdminPaymentsDashboard,
  getPaymentStatusForUser,
  handleOrderCancelledPayment,
  initiateOrderPaymentForUser,
  isSupportedPaymentMethod,
  listAvailablePaymentMethods,
  processBmlWebhookEvent,
  reconcileCodPaymentCollection,
  refundOrderPayment,
  verifyOrderPaymentForUser,
} from './server/payments/paymentService.js';
import {
  PaymentConfigError,
  PaymentSignatureError,
  PaymentUnsupportedError,
  PaymentValidationError,
} from './server/payments/types.js';
import { getDatabaseIntegrityReport } from './server/db/integrityService.js';
import { runPendingMigrations } from './server/db/migrations.js';
import { getAdminOverview, getAdminUsersWithSummaries } from './server/adminOverviewService.js';
import {
  countEwitySyncedProducts,
  deleteAllEwitySyncedProducts,
  EWITY_PRODUCT_DELETE_BATCH_SIZE,
  EWITY_SYNC_SOURCE,
} from './server/adminProductsService.js';

dotenv.config();

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || /^MY_GEMINI_API_KEY$/i.test(apiKey)) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function writeAuditLog(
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
    console.warn('[AuditLog] Failed to record audit event:', action, err);
  }
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  // Hide framework fingerprint and trust single reverse-proxy hop (Cloud Run / load balancer)
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers (preserve iframe embedding inside preview environment; no X-Frame-Options: DENY)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (process.env.NODE_ENV === 'production' && req.secure) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Layered rate limiters (generous enough for normal shopping/admin use, blocks abuse bursts)
  const generalApiLimiter = createRateLimiter({
    name: 'api_general',
    windowMs: 60_000,
    max: 180,
  });
  const checkoutLimiter = createRateLimiter({
    name: 'api_checkout',
    windowMs: 60_000,
    max: 25,
    message: 'Too many checkout or payment requests. Please wait a moment and try again.',
  });
  const aiReceiptLimiter = createRateLimiter({
    name: 'api_ai_receipt',
    windowMs: 60_000,
    max: 10,
    message: 'Too many receipt verification attempts. Please wait a minute and try again.',
  });
  const webhookLimiter = createRateLimiter({
    name: 'api_webhook',
    windowMs: 60_000,
    max: 60,
  });
  const adminLimiter = createRateLimiter({
    name: 'api_admin',
    windowMs: 60_000,
    max: 120,
  });

  // Lightweight Cloud Run health check (no database calls, no sensitive details, unthrottled)
  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api', generalApiLimiter);
  app.use(['/api/orders/validate', '/api/orders/create', '/api/payments/initiate', '/api/payments/verify'], checkoutLimiter);
  app.use('/api/verify-receipt', aiReceiptLimiter);
  app.use(['/api/webhooks', '/api/telegram/webhook'], webhookLimiter);
  app.use('/api/admin', adminLimiter);

  // Capture raw body for cryptographic webhook signature verification
  app.use(
    express.json({
      limit: '12mb',
      verify: (req: AuthenticatedRequest, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // Return a clean JSON 400 for malformed JSON payloads instead of logging unhandled SyntaxErrors
  app.use(
    (
      err: Error & { status?: number; type?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err instanceof SyntaxError && (err.status === 400 || err.type === 'entity.parse.failed')) {
        return res.status(400).json({
          error: 'Invalid JSON request body.',
          code: 'INVALID_JSON',
        });
      }
      next(err);
    }
  );

  // =========================================================================
  // 1. Authoritative Pre-Checkout Validation & Server-Side Order Creation
  // =========================================================================
  app.post('/api/orders/validate', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const items = Array.isArray(body.items) ? body.items : [];
      const fulfilmentType = body.fulfilmentType === 'pickup' ? 'pickup' : 'delivery';

      if (items.length === 0 || items.length > 100) {
        return res.status(400).json({ error: 'Cart must contain between 1 and 100 items.' });
      }

      const sanitizedItems = items.map((item: any) => {
        if (!isValidId(String(item?.productId || ''))) {
          throw new Error('Invalid product ID in cart.');
        }
        const qty = Number(item?.quantity);
        if (!Number.isInteger(qty) || qty <= 0 || qty > 500) {
          throw new Error('Invalid quantity in cart.');
        }
        return {
          productId: String(item.productId),
          quantity: qty,
          expectedPrice:
            typeof item?.expectedPrice === 'number' && Number.isFinite(item.expectedPrice)
              ? item.expectedPrice
              : null,
          variant:
            item?.variant && typeof item.variant === 'object' && !Array.isArray(item.variant)
              ? item.variant
              : null,
        };
      });

      const result = await validateCartAuthoritative(sanitizedItems, fulfilmentType);
      res.json(result);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      if (formatted.code === 'FIRESTORE_IAM_REQUIRED') {
        return res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Cart validation failed.',
        code: 'CART_VALIDATION_ERROR',
      });
    }
  });

  app.post('/api/orders/create', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const user = req.authUser!;
      const body = req.body || {};
      const result = await createServerOrder({
        userId: user.uid,
        userEmail: user.email,
        items: body.items,
        paymentMethod: body.paymentMethod,
        fulfilmentType: body.fulfilmentType,
        discountCode: body.discountCode || null,
        receiptUrl: body.receiptUrl || null,
        shippingAddress: body.shippingAddress,
        idempotencyKey: body.idempotencyKey || null,
        saveAddressToProfile: Boolean(body.saveAddressToProfile),
      });

      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      if (formatted.code === 'FIRESTORE_IAM_REQUIRED') {
        return res.status(formatted.status).json({
          error: formatted.message,
          code: formatted.code,
        });
      }
      const message = err instanceof Error ? err.message : 'Order creation failed.';
      res.status(400).json({ error: message, code: 'ORDER_INVALID' });
    }
  });

  // =========================================================================
  // 2. Email Notifications (Server-Side, Auth-Protected)
  // =========================================================================
  app.post('/api/send-email', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { orderId, eventType } = req.body || {};
    const user = req.authUser!;

    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    if (eventType !== 'order_confirmation' && eventType !== 'shipping_update') {
      return res.status(400).json({ error: 'Unsupported email eventType.' });
    }
    if (eventType === 'shipping_update' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can send shipping updates.' });
    }

    try {
      const [settingsSnap, orderSnap] = await Promise.all([
        adminDb.collection('settings').doc('email').get(),
        adminDb.collection('orders').doc(orderId).get(),
      ]);

      if (!orderSnap.exists) {
        return res.status(404).json({ error: 'Order not found.' });
      }
      const order = orderSnap.data() || {};
      if (user.role !== 'admin' && order.userId !== user.uid) {
        return res.status(403).json({ error: 'Not authorized for this order.' });
      }

      const recipient = order.userEmail;
      if (!isValidEmail(recipient)) {
        return res.status(400).json({ error: 'Order has no valid recipient email.' });
      }

      if (!settingsSnap.exists) {
        return res.json({ success: false, skipped: true, reason: 'Email settings not configured.' });
      }
      const settings = settingsSnap.data() as Record<string, unknown>;
      if (eventType === 'order_confirmation' && !settings.orderConfirmationEnabled) {
        return res.json({ success: false, skipped: true, reason: 'Order confirmation emails disabled.' });
      }
      if (eventType === 'shipping_update' && !settings.shippingUpdateEnabled) {
        return res.json({ success: false, skipped: true, reason: 'Shipping update emails disabled.' });
      }

      if (!settings.smtpHost || !settings.smtpPort || !settings.smtpUser || !settings.smtpPass) {
        return res.status(400).json({ error: 'SMTP settings are incomplete.' });
      }

      const shortId = orderId.slice(-6).toUpperCase();
      const total = Number(order.total || 0);
      const items = Array.isArray(order.items) ? order.items : [];

      const subject =
        eventType === 'order_confirmation'
          ? `Order Confirmation - #${shortId}`
          : `Your Order has Shipped! - #${shortId}`;

      const text =
        eventType === 'order_confirmation'
          ? `Thank you for your order! Your order #${shortId} has been received and is being processed. Total: MVR ${total.toFixed(2)}`
          : `Great news! Your order #${shortId} has been shipped. Status: ${order.status || 'Shipped'}`;

      const itemRows = items
        .map((item: { name?: string; quantity?: number; price?: number }) => {
          const safeName = escapeHtml(item.name || 'Item');
          const qty = Number(item.quantity) || 1;
          const lineTotal = ((Number(item.price) || 0) * qty).toFixed(2);
          return `<tr><td style="padding:10px 0;border-bottom:1px solid #eee;">${safeName} x ${qty}</td><td style="padding:10px 0;border-bottom:1px solid #eee;text-align:right;">MVR ${lineTotal}</td></tr>`;
        })
        .join('');

      const safeStatus = escapeHtml(order.status || 'Shipped');
      const safeFromName = stripHeaderNewlines(settings.fromName || 'NalaLuxe', 120).replace(/"/g, '');
      const safeFromEmail = stripHeaderNewlines(settings.fromEmail || settings.smtpUser, 200);

      const html =
        eventType === 'order_confirmation'
          ? `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #eee;border-radius:10px;">
              <h1 style="color:#333;">Thank you for your order!</h1>
              <p>Your order <strong>#${escapeHtml(shortId)}</strong> has been received and is being processed.</p>
              <table style="width:100%;border-collapse:collapse;margin:20px 0;">${itemRows}
                <tr><td style="padding:16px 0 0;font-weight:bold;">Total</td><td style="padding:16px 0 0;font-weight:bold;text-align:right;">MVR ${total.toFixed(2)}</td></tr>
              </table>
              <p>Best regards,<br>NalaLuxe Team</p>
            </div>`
          : `<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #eee;border-radius:10px;">
              <h1 style="color:#333;">Your order is on its way!</h1>
              <p>Great news! Your order <strong>#${escapeHtml(shortId)}</strong> has been shipped.</p>
              <p><strong>Status:</strong> ${safeStatus}</p>
              <p><strong>Order Total:</strong> MVR ${total.toFixed(2)}</p>
              <p>Best regards,<br>NalaLuxe Team</p>
            </div>`;

      const port = parseInt(String(settings.smtpPort), 10);
      const transporter = nodemailer.createTransport({
        host: String(settings.smtpHost),
        port,
        secure: port === 465,
        auth: {
          user: String(settings.smtpUser),
          pass: String(settings.smtpPass),
        },
      });

      const info = await transporter.sendMail({
        from: `"${safeFromName}" <${safeFromEmail}>`,
        to: recipient,
        subject: stripHeaderNewlines(subject, 180),
        text,
        html,
      });

      res.json({ success: true, messageId: info.messageId });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      console.error('Email error:', formatted.message);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // =========================================================================
  // 3. Telegram (Moved Server-Side — No Bot Token Exposed to Browser)
  // =========================================================================
  app.get('/api/public/telegram-info', async (_req, res) => {
    const info = await getPublicTelegramInfo();
    res.json(info);
  });

  app.post('/api/telegram/notify', requireAuth, async (req: AuthenticatedRequest, res) => {
    const { orderId, eventType } = req.body || {};
    const user = req.authUser!;

    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    if (
      eventType !== 'new_order' &&
      eventType !== 'payment_verified' &&
      eventType !== 'order_shipped'
    ) {
      return res.status(400).json({ error: 'Unsupported Telegram eventType.' });
    }
    if (eventType !== 'new_order' && user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can send order status notifications.' });
    }

    try {
      const orderSnap = await adminDb.collection('orders').doc(orderId).get();
      if (!orderSnap.exists) {
        return res.status(404).json({ error: 'Order not found.' });
      }
      const order = orderSnap.data() || {};
      if (user.role !== 'admin' && order.userId !== user.uid) {
        return res.status(403).json({ error: 'Not authorized for this order.' });
      }

      const shortId = escapeMarkdownV2(orderId.slice(-6).toUpperCase());
      let result;

      if (eventType === 'new_order') {
        const customerName = escapeMarkdownV2(
          String(order.shippingAddress?.fullName || order.userEmail || 'Customer')
        );
        const total = escapeMarkdownV2(Number(order.total || 0).toFixed(2));
        const message = `📦 *New Order Received\\!*\n*Order ID:* \\#${shortId}\n*Total:* MVR ${total}\n*Customer:* ${customerName}`;
        result = await sendServerTelegramMessage(message);
      } else if (eventType === 'payment_verified') {
        if (!order.telegramChatId) return res.json({ sent: false, reason: 'Customer has not linked Telegram.' });
        const message = `✅ *Payment Verified\\!*\nYour order *\\#${shortId}* is now being processed\\.`;
        result = await sendServerTelegramMessage(message, String(order.telegramChatId));
      } else {
        if (!order.telegramChatId) return res.json({ sent: false, reason: 'Customer has not linked Telegram.' });
        const message = `🚚 *Out for Delivery\\!*\nYour *NalaLuxe* package for order *\\#${shortId}* is on its way\\!`;
        result = await sendServerTelegramMessage(message, String(order.telegramChatId));
      }

      res.json(result);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/telegram/set-webhook', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const appUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
      const origin =
        appUrl && appUrl.startsWith('https://')
          ? appUrl
          : `${req.protocol}://${req.get('host')}`;
      const webhookUrl = `${origin}/api/telegram/webhook`;
      const result = await setServerTelegramWebhook(webhookUrl);

      if (!result.ok) {
        return res.status(400).json({ error: result.description || 'Failed to set webhook.' });
      }
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'telegram.webhook.set',
        'settings/telegram',
        { webhookUrl }
      );
      res.json({ success: true, webhookUrl });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/telegram/webhook', async (req, res) => {
    const expectedSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (!expectedSecret) {
      return res.status(503).json({
        error: 'Telegram webhook endpoint is not configured yet (TELEGRAM_WEBHOOK_SECRET missing).',
        code: 'TELEGRAM_WEBHOOK_NOT_CONFIGURED',
      });
    }
    const provided = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    if (!safeEqual(provided, expectedSecret)) {
      return res.status(401).json({ error: 'Invalid Telegram webhook secret.' });
    }

    const message = req.body?.message;
    if (!message || typeof message.text !== 'string') return res.sendStatus(200);

    const chatId = message.chat?.id;
    const text: string = message.text;

    if (text.startsWith('/start ') && chatId) {
      const orderId = text.split(' ')[1]?.trim();
      if (isValidId(orderId)) {
        try {
          const orderRef = adminDb.collection('orders').doc(orderId);
          const orderSnap = await orderRef.get();
          if (orderSnap.exists) {
            await orderRef.update({ telegramChatId: String(chatId) });
            const shortId = escapeMarkdownV2(orderId.slice(-6).toUpperCase());
            await sendServerTelegramMessage(
              `✅ *Success\\!* Your Telegram account is now linked to order *\\#${shortId}*\\. You will receive updates here\\.`,
              String(chatId)
            );
          }
        } catch (err) {
          console.error('Telegram webhook error:', err);
        }
      }
    }

    res.sendStatus(200);
  });

  // =========================================================================
  // 4. Protected Admin Settings Endpoints (Never Return Secrets in Plaintext)
  // =========================================================================
  const DEFAULT_PRODUCT_IMAGE_PATH = '/assets/default-product.jpg';

  function sanitizeDefaultProductImageUrl(
    raw: unknown
  ): { ok: true; url: string } | { ok: false; error: string } {
    if (raw === undefined || raw === null || raw === '') {
      return { ok: true, url: '' };
    }
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Default product image URL must be a string.' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: true, url: '' };
    }
    if (trimmed.length > 2000) {
      return { ok: false, error: 'Default product image URL must be 2000 characters or fewer.' };
    }
    if (trimmed.startsWith('/')) {
      if (trimmed.startsWith('//')) {
        return { ok: false, error: 'Protocol-relative URLs are not allowed.' };
      }
      return { ok: true, url: trimmed };
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, error: 'Default product image URL must use https://, http://, or a relative / path.' };
      }
      return { ok: true, url: trimmed };
    } catch {
      return { ok: false, error: 'Please enter a valid image URL (https://..., http://..., or /path).' };
    }
  }

  app.get('/api/public/storefront-settings', async (_req, res) => {
    try {
      const snap = await adminDb.collection('settings').doc('storefront').get();
      const data = snap.exists ? snap.data() || {} : {};
      const parsed = sanitizeDefaultProductImageUrl(data.defaultProductImageUrl);
      const customUrl = parsed.ok ? parsed.url : '';
      res.json({
        defaultProductImageUrl: customUrl || DEFAULT_PRODUCT_IMAGE_PATH,
        isCustom: customUrl.length > 0,
      });
    } catch {
      res.json({
        defaultProductImageUrl: DEFAULT_PRODUCT_IMAGE_PATH,
        isCustom: false,
      });
    }
  });

  app.get('/api/admin/settings/status', requireAdmin, async (_req, res) => {
    try {
      const [emailSnap, telegramSnap, storefrontSnap] = await Promise.all([
        adminDb.collection('settings').doc('email').get(),
        adminDb.collection('settings').doc('telegram').get(),
        adminDb.collection('settings').doc('storefront').get(),
      ]);

      const e = emailSnap.exists ? emailSnap.data() || {} : {};
      const t = telegramSnap.exists ? telegramSnap.data() || {} : {};
      const s = storefrontSnap.exists ? storefrontSnap.data() || {} : {};

      res.json({
        email: {
          smtpHost: e.smtpHost || '',
          smtpPort: e.smtpPort || '587',
          smtpUser: e.smtpUser || '',
          hasSmtpPass: Boolean(e.smtpPass),
          fromName: e.fromName || 'NalaLuxe',
          fromEmail: e.fromEmail || '',
          orderConfirmationEnabled: e.orderConfirmationEnabled ?? true,
          shippingUpdateEnabled: e.shippingUpdateEnabled ?? true,
        },
        telegram: {
          botUsername: t.botUsername || '',
          adminChatId: t.adminChatId || '',
          hasBotToken: Boolean(t.botToken),
          enabled: Boolean(t.enabled),
        },
        storefront: {
          defaultProductImageUrl:
            typeof s.defaultProductImageUrl === 'string' ? s.defaultProductImageUrl : '',
        },
      });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/admin/settings/storefront', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const validated = sanitizeDefaultProductImageUrl(body.defaultProductImageUrl);
      if (validated.ok === false) {
        return res.status(400).json({ error: (validated as { ok: false; error: string }).error });
      }

      const ref = adminDb.collection('settings').doc('storefront');
      await ref.set(
        {
          defaultProductImageUrl: validated.url,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'settings.storefront.updated',
        'settings/storefront'
      );
      res.json({
        success: true,
        defaultProductImageUrl: validated.url,
        effectiveDefaultProductImageUrl: validated.url || DEFAULT_PRODUCT_IMAGE_PATH,
      });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/admin/settings/email', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const ref = adminDb.collection('settings').doc('email');
      const existing = (await ref.get()).data() || {};

      const smtpPass = isNonEmptyString(body.smtpPass, 500)
        ? body.smtpPass.trim()
        : existing.smtpPass || '';

      await ref.set(
        {
          smtpHost: String(body.smtpHost || '').trim().slice(0, 200),
          smtpPort: String(body.smtpPort || '587').trim().slice(0, 10),
          smtpUser: String(body.smtpUser || '').trim().slice(0, 200),
          smtpPass,
          fromName: String(body.fromName || 'NalaLuxe').trim().slice(0, 120),
          fromEmail: String(body.fromEmail || '').trim().slice(0, 200),
          orderConfirmationEnabled: Boolean(body.orderConfirmationEnabled),
          shippingUpdateEnabled: Boolean(body.shippingUpdateEnabled),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await writeAuditLog(req.authUser!.uid, req.authUser!.email, 'settings.email.updated', 'settings/email');
      res.json({ success: true });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/admin/settings/telegram', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const body = req.body || {};
      const ref = adminDb.collection('settings').doc('telegram');
      const existing = (await ref.get()).data() || {};

      const botToken = isNonEmptyString(body.botToken, 500)
        ? body.botToken.trim()
        : existing.botToken || '';

      await ref.set(
        {
          botToken,
          botUsername: String(body.botUsername || '').trim().replace(/^@/, '').slice(0, 100),
          adminChatId: String(body.adminChatId || '').trim().slice(0, 100),
          enabled: Boolean(body.enabled),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      await writeAuditLog(req.authUser!.uid, req.authUser!.email, 'settings.telegram.updated', 'settings/telegram');
      res.json({ success: true });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // =========================================================================
  // 5. Instagram Fetch (Admin-Only + SSRF Allowlist)
  // =========================================================================
  app.post('/api/fetch-instagram', requireAdmin, async (req, res) => {
    const { url } = req.body || {};
    if (!isAllowedInstagramUrl(url)) {
      return res.status(400).json({
        error: 'Only valid HTTPS instagram.com post URLs are permitted.',
      });
    }

    try {
      const axios = (await import('axios')).default;
      const cheerio = await import('cheerio');

      const response = await axios.get(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: 10000,
        maxRedirects: 2,
      });

      const $ = cheerio.load(response.data);
      const imageUrl = $('meta[property="og:image"]').attr('content');
      const title = $('title').text();

      if (!imageUrl) {
        return res.status(200).json({
          error: 'Instagram login wall detected or image not found.',
          errorCode: 'NEEDS_MANUAL_UPLOAD',
        });
      }

      const usernameMatch = title.match(/\(@([^)]+)\)/);
      const username = usernameMatch ? usernameMatch[1] : '';

      res.json({ imageUrl, username });
    } catch (err) {
      console.error('Instagram fetch error:', err instanceof Error ? err.message : err);
      res.status(502).json({
        error: 'Failed to fetch Instagram data. The post may be private or blocked.',
      });
    }
  });

  // =========================================================================
  // 6. AI Receipt Verification (Auth-Protected + Validated)
  // =========================================================================
  app.post('/api/verify-receipt', requireAuth, async (req, res) => {
    const { base64Image, expectedAmount } = req.body || {};

    if (
      typeof base64Image !== 'string' ||
      !base64Image.startsWith('data:image/') ||
      !base64Image.includes(',') ||
      base64Image.length > 10_000_000
    ) {
      return res.status(400).json({
        isValid: false,
        extractedAmount: 0,
        reason: 'Please upload a valid image file under 7MB.',
      });
    }

    const numericExpected = Number(expectedAmount);
    if (!isFiniteNonNegativeNumber(numericExpected) || numericExpected <= 0) {
      return res.status(400).json({
        isValid: false,
        extractedAmount: 0,
        reason: 'Valid expected amount is required.',
      });
    }

    const ai = getGeminiClient();
    if (!ai) {
      return res.status(503).json({
        isValid: false,
        extractedAmount: 0,
        serviceError: true,
        reason:
          'Receipt verification is unavailable: GEMINI_API_KEY is missing. Please add a valid key in Settings > Secrets.',
      });
    }

    try {
      const [header, data] = base64Image.split(',', 2);
      const mimeMatch = header.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64$/);
      const mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';

      const response = await ai.models.generateContent({
        model: 'gemini-3-flash-preview',
        contents: [
          {
            parts: [
              {
                text: `Analyze this payment receipt image. Extract the total amount paid, the transaction reference number, the date of transaction, and the sender's name or account details (from). Compare the extracted amount with the expected amount: ${numericExpected.toFixed(2)}. The store currency is MVR (Maldivian Rufiyaa). Return a JSON object.`,
              },
              {
                inlineData: {
                  mimeType,
                  data,
                },
              },
            ],
          },
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              extractedAmount: {
                type: Type.NUMBER,
                description: 'The total amount found on the receipt',
              },
              isValid: {
                type: Type.BOOLEAN,
                description:
                  'Whether the extracted amount matches the expected amount (allow for small rounding differences)',
              },
              reference: {
                type: Type.STRING,
                description: 'The transaction reference number',
              },
              date: {
                type: Type.STRING,
                description: 'The date of the transaction',
              },
              from: {
                type: Type.STRING,
                description: "The sender's name or account details",
              },
              reason: {
                type: Type.STRING,
                description: 'Explanation if validation fails',
              },
            },
            required: ['extractedAmount', 'isValid'],
          },
        },
      });

      if (!response.text) {
        throw new Error('Empty response from verification model.');
      }

      res.json(JSON.parse(response.text));
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      console.error('Receipt verification error:', rawMsg);

      const isInvalidKey =
        /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(rawMsg);
      const isQuotaExceeded = /RESOURCE_EXHAUSTED|quota|429/i.test(rawMsg);

      if (isInvalidKey) {
        return res.status(503).json({
          isValid: false,
          extractedAmount: 0,
          serviceError: true,
          reason:
            'Receipt verification is unavailable because the configured GEMINI_API_KEY is invalid or restricted. Please update it in Settings > Secrets.',
        });
      }
      if (isQuotaExceeded) {
        return res.status(429).json({
          isValid: false,
          extractedAmount: 0,
          serviceError: true,
          reason:
            'Receipt verification quota exceeded. Please try again later or select a billing-enabled API key in Settings > Secrets.',
        });
      }

      res.status(500).json({
        isValid: false,
        extractedAmount: 0,
        serviceError: true,
        reason: 'Verification failed. Please ensure the image is clear and shows the total amount.',
      });
    }
  });

  // =========================================================================
  // 7. Ewity POS Integration Admin API (proxied to ewity-sync in proxy mode)
  // =========================================================================
  app.use(
    '/api/admin',
    createEwityAdminRouter({
      writeAuditLogFn: writeAuditLog,
      sendPaymentErrorFn: sendPaymentError,
    })
  );

  // =========================================================================
  // 7b. Internal Service-to-Service API (ewity-sync owner/standalone only)
  // Protected by Google-signed Cloud Run OIDC ID token + caller SA allowlist.
  // =========================================================================
  if (!isEwityProxyMode()) {
    app.use('/api/internal/ewity', createEwityInternalRouter());
  }

  // =========================================================================
  // 8. Ewity Webhooks & Connect Endpoint (owned by ewity-sync)
  // =========================================================================
  const guardEwityPublicEndpoint = (res: express.Response, endpointPath: string): boolean => {
    if (!isEwityProxyMode()) return false;
    const syncUrl = getEwitySyncServiceUrl();
    res.status(503).json({
      error: `This Ewity endpoint is handled by the ewity-sync service${syncUrl ? ` (${syncUrl}${endpointPath})` : ''}.`,
      code: 'EWITY_ENDPOINT_MOVED',
    });
    return true;
  };

  app.post('/api/webhooks/ewity', async (req: AuthenticatedRequest, res) => {
    if (guardEwityPublicEndpoint(res, '/api/webhooks/ewity')) return;
    const rawBody = req.rawBody;
    if (!rawBody) {
      return res.status(400).json({ error: 'Missing raw request body.' });
    }

    const cfg = getEwityConfigStatus();
    if (!cfg.webhookConfigured) {
      return res.status(503).json({
        error: 'Ewity webhook endpoint is not configured yet (EWITY_WEBHOOK_SECRET missing).',
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }

    const signature = req.header('X-Ewity-Signature');
    const verified = verifyEwityWebhookSignature(rawBody, signature);
    if (!verified.ok) {
      return res.status(401).json({ error: verified.reason || 'Invalid signature.' });
    }

    try {
      const payload = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const claim = await claimEwityWebhook(rawBody, payload, {
        eventType: req.header('X-Ewity-Event') || undefined,
        deliveryId: req.header('X-Ewity-Delivery') || undefined,
      });
      // Respond 200 OK immediately so Ewity does not time out or retry unnecessarily
      res.status(200).json({
        accepted: true,
        duplicate: claim.duplicate,
        eventDocId: claim.eventDocId,
        eventType: claim.eventType,
        message: claim.duplicate ? claim.reason : 'Webhook received and queued for processing.',
      });
      if (claim.proceed) {
        void trackBackgroundJob(
          processClaimedEwityWebhook(claim.eventDocId, claim.eventType, payload).catch((err) => {
            console.error(
              `[EwityWebhook] Unhandled background error (${claim.eventDocId}):`,
              err instanceof Error ? err.message : err
            );
          })
        );
      }
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      const errObj =
        err && typeof err === 'object'
          ? (err as { code?: unknown; name?: unknown })
          : null;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const rawStack =
        err instanceof Error && typeof err.stack === 'string' ? err.stack : undefined;
      const eventHeader = req.header('X-Ewity-Event');
      const safeEventType =
        typeof eventHeader === 'string' && eventHeader.trim()
          ? eventHeader
              .trim()
              .replace(/[^a-zA-Z0-9._-]/g, '_')
              .slice(0, 120)
          : null;

      console.error(
        JSON.stringify({
          severity: 'ERROR',
          tag: 'EwityWebhook',
          stage: 'claim_webhook',
          httpStatus: formatted.status,
          responseCode: formatted.code,
          errName:
            err instanceof Error
              ? err.name
              : typeof errObj?.name === 'string'
                ? errObj.name
                : 'UnknownError',
          errCode:
            typeof errObj?.code === 'string' || typeof errObj?.code === 'number'
              ? errObj.code
              : null,
          errMessage: redactSensitiveText(rawMessage).slice(0, 2000),
          errStack: rawStack ? redactSensitiveText(rawStack).slice(0, 4000) : null,
          eventType: safeEventType,
          hasDeliveryId: Boolean(req.header('X-Ewity-Delivery')?.trim()),
          hasRawBody: true,
          rawBodyLength: rawBody.length,
          isArrayBody: Array.isArray(req.body),
        })
      );

      const publicMessage =
        formatted.status === 500
          ? 'Internal error while processing webhook.'
          : formatted.message;
      res.status(formatted.status).json({ error: publicMessage, code: formatted.code });
    }
  });

  // Official Ewity Connect Flow (Bearer auth using EWITY_PLATFORM_TOKEN — never webhook HMAC)
  app.get('/api/integrations/ewity/connect', (req, res) => {
    if (guardEwityPublicEndpoint(res, '/api/integrations/ewity/connect')) return;
    res.setHeader('Cache-Control', 'no-store');
    const authCheck = verifyEwityPlatformBearerToken(req.header('authorization'));
    if (authCheck.ok === false) {
      return res.status(authCheck.status).json({
        error: authCheck.error,
        code: authCheck.code,
      });
    }
    return res.status(200).json(getEwityConnectResponse());
  });

  app.post('/api/integrations/ewity/connect', async (req: AuthenticatedRequest, res) => {
    if (guardEwityPublicEndpoint(res, '/api/integrations/ewity/connect')) return;
    res.setHeader('Cache-Control', 'no-store');
    const authCheck = verifyEwityPlatformBearerToken(req.header('authorization'));
    if (authCheck.ok === false) {
      return res.status(authCheck.status).json({
        error: authCheck.error,
        code: authCheck.code,
      });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({
        error: 'Invalid JSON body. Expected { "connect_code": "..." }.',
        code: 'INVALID_CONNECT_CODE',
      });
    }

    const connectCode = (body as Record<string, unknown>).connect_code;
    try {
      const verification = await verifyAndConsumeEwityConnectionCode(connectCode);
      if (verification.ok === false) {
        return res.status(verification.status).json({
          error: verification.error,
          code: verification.code,
        });
      }
      return res.status(200).json({
        external_account_id: verification.external_account_id,
        display_name: verification.display_name,
      });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      return res.status(formatted.status).json({
        error: formatted.message,
        code: formatted.code,
      });
    }
  });

  // Ewity App UI URL (v1 native UI documents + action handler)
  // Official spec: https://ewity-api.readme.io/docs/app-ui
  app.get('/api/integrations/ewity/app-ui', async (req: AuthenticatedRequest, res) => {
    if (guardEwityPublicEndpoint(res, '/api/integrations/ewity/app-ui')) return;
    const cfg = getEwityConfigStatus();
    if (!cfg.webhookConfigured) {
      return res.status(503).json({
        error: 'EWITY_WEBHOOK_SECRET is not configured yet.',
        code: 'APP_UI_NOT_CONFIGURED',
      });
    }

    const sigCheck = verifyEwityWebhookSignature(Buffer.alloc(0), req.header('X-Ewity-Signature'));
    if (!sigCheck.ok) {
      return res.status(401).json({ error: sigCheck.reason || 'Invalid signature.' });
    }

    const contextHeader = req.header('X-Ewity-Context');
    let claims = null;
    if (contextHeader) {
      const ctxCheck = verifyEwityContextJwt(contextHeader);
      if (ctxCheck.ok === false) {
        return res.status(401).json({ error: ctxCheck.reason });
      }
      claims = ctxCheck.claims;
    }

    try {
      const rawTab = typeof req.query.tab === 'string' ? req.query.tab.trim().toLowerCase() : '';
      if (!rawTab) {
        return res.status(200).json(buildAppUiPageDocument());
      }
      if (!['overview', 'orders', 'products'].includes(rawTab)) {
        return res.status(404).json({ error: `Unknown tab "${rawTab}".` });
      }
      const tabDoc = await buildAppUiTabDocument(rawTab, claims);
      return res.status(200).json(tabDoc);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      return res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/integrations/ewity/app-ui', async (req: AuthenticatedRequest, res) => {
    if (guardEwityPublicEndpoint(res, '/api/integrations/ewity/app-ui')) return;
    const cfg = getEwityConfigStatus();
    if (!cfg.webhookConfigured) {
      return res.status(503).json({
        error: 'EWITY_WEBHOOK_SECRET is not configured yet.',
        code: 'APP_UI_NOT_CONFIGURED',
      });
    }

    const rawBody = req.rawBody ?? Buffer.alloc(0);
    const sigCheck = verifyEwityWebhookSignature(rawBody, req.header('X-Ewity-Signature'));
    if (!sigCheck.ok) {
      return res.status(401).json({ error: sigCheck.reason || 'Invalid signature.' });
    }

    const contextHeader = req.header('X-Ewity-Context');
    let claims = null;
    if (contextHeader) {
      const ctxCheck = verifyEwityContextJwt(contextHeader);
      if (ctxCheck.ok === false) {
        return res.status(401).json({ error: ctxCheck.reason });
      }
      claims = ctxCheck.claims;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const actionId = typeof body.action_id === 'string' ? body.action_id.trim() : '';
    if (!actionId || actionId.length > 100) {
      return res.status(422).json({ message: 'Valid action_id is required.' });
    }

    try {
      const payload =
        body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : undefined;
      const result = await handleAppUiAction({ actionId, payload, claims });
      return res.status(result.status).json(result.body);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      return res.status(formatted.status).json({ message: formatted.message });
    }
  });

  // =========================================================================
  // 9. Phase 3 — Modular Payment System (COD + Bank Transfer + BML Gateway)
  // =========================================================================
  function sendPaymentError(res: express.Response, err: unknown) {
    if (
      err instanceof PaymentConfigError ||
      err instanceof PaymentValidationError ||
      err instanceof PaymentUnsupportedError ||
      err instanceof PaymentSignatureError
    ) {
      return res.status(err.status).json({
        error: err.message,
        code: err.code,
        ...(err instanceof PaymentConfigError ? { missingVars: err.missingVars } : {}),
      });
    }
    const formatted = formatAdminFirestoreError(err);
    return res.status(formatted.status).json({
      error: formatted.message,
      code: formatted.code,
    });
  }

  // Safe public list of enabled/configured payment methods (never exposes secrets)
  app.get('/api/payments/methods', async (_req, res) => {
    try {
      const methods = await listAvailablePaymentMethods();
      res.json({ methods });
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  app.post('/api/payments/initiate', requireAuth, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.body?.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    const providerId = req.body?.providerId;
    if (providerId !== undefined && !isSupportedPaymentMethod(providerId)) {
      return res.status(400).json({ error: 'Unsupported payment provider.' });
    }
    try {
      const result = await initiateOrderPaymentForUser({
        orderId,
        userId: req.authUser!.uid,
        userEmail: req.authUser!.email,
        isAdmin: req.authUser!.role === 'admin',
        providerId,
        returnUrl: typeof req.body?.returnUrl === 'string' ? req.body.returnUrl : null,
        cancelUrl: typeof req.body?.cancelUrl === 'string' ? req.body.cancelUrl : null,
      });
      res.json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  app.post('/api/payments/verify', requireAuth, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.body?.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    try {
      const result = await verifyOrderPaymentForUser({
        orderId,
        userId: req.authUser!.uid,
        isAdmin: req.authUser!.role === 'admin',
        providerReference:
          typeof req.body?.providerReference === 'string' ? req.body.providerReference : null,
        payload:
          req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : null,
      });
      res.json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  app.get('/api/payments/:paymentId/status', requireAuth, async (req: AuthenticatedRequest, res) => {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!isValidId(paymentId)) {
      return res.status(400).json({ error: 'Valid paymentId is required.' });
    }
    try {
      const status = await getPaymentStatusForUser({
        paymentId,
        userId: req.authUser!.uid,
        isAdmin: req.authUser!.role === 'admin',
      });
      res.json(status);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  // BML webhook endpoint — fails closed (503) until BML_WEBHOOK_SECRET & official spec are supplied
  app.post('/api/webhooks/bml', async (req: AuthenticatedRequest, res) => {
    const rawBody = req.rawBody;
    if (!rawBody) {
      return res.status(400).json({ error: 'Missing raw request body.' });
    }
    try {
      const headers: Record<string, string | undefined> = {
        'x-bml-signature': req.header('x-bml-signature'),
        'x-signature': req.header('x-signature'),
        'x-bml-event': req.header('x-bml-event'),
        'x-bml-delivery': req.header('x-bml-delivery'),
      };
      const payload = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const result = await processBmlWebhookEvent(rawBody, headers, payload);
      res.status(200).json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  // Admin Payments Dashboard
  app.get('/api/admin/payments', requireAdmin, async (_req, res) => {
    try {
      const dashboard = await getAdminPaymentsDashboard();
      res.json(dashboard);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  app.post('/api/admin/payments/config', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const { providerId, enabled } = req.body || {};
    if (!isSupportedPaymentMethod(providerId)) {
      return res.status(400).json({ error: 'Invalid payment providerId.' });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled boolean is required.' });
    }
    try {
      const updated = await adminUpdatePaymentConfig({
        providerId,
        enabled,
        actorUid: req.authUser!.uid,
        actorEmail: req.authUser!.email,
      });
      res.json({ config: updated });
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  app.post('/api/admin/payments/:paymentId/collect-cod', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!isValidId(paymentId)) {
      return res.status(400).json({ error: 'Valid paymentId is required.' });
    }
    const collectedAmount = Number(req.body?.amount);
    if (!Number.isFinite(collectedAmount) || collectedAmount < 0) {
      return res.status(400).json({ error: 'Valid collected amount is required.' });
    }
    try {
      const result = await reconcileCodPaymentCollection({
        paymentId,
        collectedAmount,
        actorUid: req.authUser!.uid,
        actorEmail: req.authUser!.email,
        reference: typeof req.body?.reference === 'string' ? req.body.reference : null,
        note: typeof req.body?.note === 'string' ? req.body.note : null,
      });
      res.json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });


  app.post('/api/admin/payments/:paymentId/refund', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const paymentId = String(req.params.paymentId || '').trim();
    if (!isValidId(paymentId)) {
      return res.status(400).json({ error: 'Valid paymentId is required.' });
    }
    const amount = Number(req.body?.amount);
    try {
      const result = await refundOrderPayment({
        paymentId,
        amount,
        reason: typeof req.body?.reason === 'string' ? req.body.reason : null,
        actorUid: req.authUser!.uid,
        actorEmail: req.authUser!.email,
      });
      res.json(result);
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  // Safe order cancellation hook ensuring payment record stays in sync (COD cancelled / paid BML flagged for refund review)
  app.post('/api/admin/orders/:orderId/cancel', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : null;
    try {
      const orderRef = adminDb.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'Order not found.' });
      }
      const existing = snap.data() || {};
      const history = Array.isArray(existing.statusHistory) ? existing.statusHistory : [];
      await orderRef.set(
        {
          status: 'Cancelled',
          statusHistory: [
            ...history,
            {
              status: 'Cancelled',
              ewityStatus: existing.ewityStatus || null,
              source: 'admin',
              note: reason || 'Cancelled by administrator.',
              at: new Date().toISOString(),
            },
          ],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      const paymentResult = await handleOrderCancelledPayment(
        orderId,
        req.authUser!.uid,
        req.authUser!.email,
        reason
      );
      res.json({ orderId, status: 'Cancelled', payment: paymentResult });
    } catch (err) {
      sendPaymentError(res, err);
    }
  });

  // Audited admin order status update (Processing / Shipped / Delivered)
  app.post('/api/admin/orders/:orderId/status', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const orderId = String(req.params.orderId || '').trim();
    const nextStatus = String(req.body?.status || '').trim();
    const allowedStatuses = new Set(['Processing', 'Shipped', 'Delivered']);

    if (!isValidId(orderId)) {
      return res.status(400).json({ error: 'Valid orderId is required.' });
    }
    if (!allowedStatuses.has(nextStatus)) {
      return res.status(400).json({
        error: 'Status must be Processing, Shipped, or Delivered (use /cancel for cancellations).',
      });
    }

    try {
      const orderRef = adminDb.collection('orders').doc(orderId);
      const snap = await orderRef.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'Order not found.' });
      }
      const existing = snap.data() || {};
      const previousStatus = String(existing.status || 'Processing');
      if (previousStatus === 'Cancelled') {
        return res.status(409).json({
          error: 'Cancelled orders cannot be transitioned back to an active fulfilment status.',
        });
      }
      const history = Array.isArray(existing.statusHistory) ? existing.statusHistory : [];
      await orderRef.set(
        {
          status: nextStatus,
          statusHistory: [
            ...history,
            {
              status: nextStatus,
              ewityStatus: existing.ewityStatus || null,
              source: 'admin',
              note: `Status updated from ${previousStatus} to ${nextStatus} by administrator.`,
              at: new Date().toISOString(),
            },
          ],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'order.status.updated',
        `orders/${orderId}`,
        { previousStatus, nextStatus }
      );
      res.json({ orderId, previousStatus, status: nextStatus });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // =========================================================================
  // 10. Phase 4 — Database Integrity Audit & Idempotent Schema Migrations
  // =========================================================================
  app.get('/api/admin/database/integrity', requireAdmin, async (_req, res) => {
    try {
      const report = await getDatabaseIntegrityReport();
      res.json(report);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/admin/database/migrate', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const dryRun = Boolean(req.body?.dryRun);
    try {
      const result = await runPendingMigrations({
        actorUid: req.authUser!.uid,
        actorEmail: req.authUser!.email,
        dryRun,
      });
      res.json(result);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // =========================================================================
  // 11. Phase 5 — Admin Overview Dashboard & Audited User Management
  // =========================================================================
  app.get('/api/admin/overview', requireAdmin, async (req: AuthenticatedRequest, res) => {
    try {
      const overview = await getAdminOverview(req.query.days, {
        actor: req.authUser
          ? { uid: req.authUser.uid, email: req.authUser.email }
          : undefined,
      });
      res.json(overview);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.get('/api/admin/users', requireAdmin, async (_req, res) => {
    try {
      const data = await getAdminUsersWithSummaries();
      res.json(data);
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.post('/api/admin/users/:uid/role', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const uid = String(req.params.uid || '').trim();
    const role = req.body?.role;
    if (!isValidId(uid)) {
      return res.status(400).json({ error: 'Valid user ID is required.' });
    }
    if (role !== 'customer' && role !== 'admin') {
      return res.status(400).json({ error: 'Role must be either "customer" or "admin".' });
    }
    if (uid === req.authUser!.uid && role !== 'admin') {
      return res.status(400).json({ error: 'You cannot remove your own administrator role.' });
    }
    try {
      const userRef = adminDb.collection('users').doc(uid);
      const snap = await userRef.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'User not found.' });
      }
      const prevRole = snap.data()?.role || 'customer';
      await userRef.set({ role, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'user.role.updated',
        `users/${uid}`,
        { previousRole: prevRole, newRole: role, targetEmail: snap.data()?.email || null }
      );
      res.json({ uid, role, previousRole: prevRole });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  app.delete('/api/admin/users/:uid', requireAdmin, async (req: AuthenticatedRequest, res) => {
    const uid = String(req.params.uid || '').trim();
    if (!isValidId(uid)) {
      return res.status(400).json({ error: 'Valid user ID is required.' });
    }
    if (uid === req.authUser!.uid) {
      return res.status(400).json({ error: 'You cannot delete your own administrator account.' });
    }
    try {
      const userRef = adminDb.collection('users').doc(uid);
      const snap = await userRef.get();
      if (!snap.exists) {
        return res.status(404).json({ error: 'User not found.' });
      }
      const email = snap.data()?.email || null;
      await userRef.delete();
      await writeAuditLog(
        req.authUser!.uid,
        req.authUser!.email,
        'user.deleted',
        `users/${uid}`,
        { targetEmail: email }
      );
      res.json({ success: true, uid });
    } catch (err) {
      const formatted = formatAdminFirestoreError(err);
      res.status(formatted.status).json({ error: formatted.message, code: formatted.code });
    }
  });

  // =========================================================================
  // 12. Admin Bulk Deletion — Ewity-Synced Products Only (syncSource == 'ewity')
  // =========================================================================
  app.get(
    '/api/admin/products/ewity-delete-preview',
    requireAdmin,
    async (_req, res) => {
      try {
        const count = await countEwitySyncedProducts(adminDb);
        res.json({ count });
      } catch (err) {
        const formatted = formatAdminFirestoreError(err);
        const errObj =
          err && typeof err === 'object'
            ? (err as { code?: unknown; name?: unknown })
            : null;
        const rawMessage = err instanceof Error ? err.message : String(err);
        const rawStack =
          err instanceof Error && typeof err.stack === 'string' ? err.stack : undefined;
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            tag: 'AdminProducts',
            stage: 'ewity_delete_preview',
            httpStatus: formatted.status,
            responseCode: formatted.code,
            errName:
              err instanceof Error
                ? err.name
                : typeof errObj?.name === 'string'
                  ? errObj.name
                  : 'UnknownError',
            errCode:
              typeof errObj?.code === 'string' || typeof errObj?.code === 'number'
                ? errObj.code
                : null,
            errMessage: redactSensitiveText(rawMessage).slice(0, 2000),
            errStack: rawStack ? redactSensitiveText(rawStack).slice(0, 4000) : null,
          })
        );
        const publicMessage =
          formatted.status === 500
            ? 'Failed to count Ewity-synced products.'
            : formatted.message;
        res.status(formatted.status).json({ error: publicMessage, code: formatted.code });
      }
    }
  );

  app.delete(
    '/api/admin/products/ewity-synced',
    requireAdmin,
    async (req: AuthenticatedRequest, res) => {
      try {
        // Server independently enforces syncSource == 'ewity'; never trust client IDs, counts, or filters.
        const result = await deleteAllEwitySyncedProducts({
          db: adminDb,
          batchSize: EWITY_PRODUCT_DELETE_BATCH_SIZE,
        });

        if (!result.success) {
          const err = result.error;
          const formatted = formatAdminFirestoreError(err);
          const errObj =
            err && typeof err === 'object'
              ? (err as { code?: unknown; name?: unknown })
              : null;
          const rawMessage = err instanceof Error ? err.message : String(err);
          const rawStack =
            err instanceof Error && typeof err.stack === 'string' ? err.stack : undefined;
          console.error(
            JSON.stringify({
              severity: 'ERROR',
              tag: 'AdminProducts',
              stage: 'ewity_bulk_delete_products',
              httpStatus: formatted.status,
              responseCode: formatted.code,
              deletedCount: result.deletedCount,
              totalMatched: result.totalMatched,
              failedCount: result.failedCount,
              batchesCommitted: result.batchesCommitted,
              errName:
                err instanceof Error
                  ? err.name
                  : typeof errObj?.name === 'string'
                    ? errObj.name
                    : 'UnknownError',
              errCode:
                typeof errObj?.code === 'string' || typeof errObj?.code === 'number'
                  ? errObj.code
                  : null,
              errMessage: redactSensitiveText(rawMessage).slice(0, 2000),
              errStack: rawStack ? redactSensitiveText(rawStack).slice(0, 4000) : null,
            })
          );

          if (result.deletedCount > 0) {
            await writeAuditLog(
              req.authUser!.uid,
              req.authUser!.email,
              'products.ewity_bulk_deleted',
              'products',
              {
                deletedCount: result.deletedCount,
                totalMatched: result.totalMatched,
                failedCount: result.failedCount,
                batchesCommitted: result.batchesCommitted,
                partialFailure: true,
                syncSource: EWITY_SYNC_SOURCE,
              }
            );
          }

          const publicMessage =
            formatted.status === 503
              ? formatted.message
              : result.deletedCount > 0
                ? `Bulk deletion stopped after deleting ${result.deletedCount} of ${result.totalMatched} Ewity-synced products. ${result.failedCount} could not be deleted.`
                : 'Failed to delete Ewity-synced products.';

          return res.status(formatted.status).json({
            success: false,
            deletedCount: result.deletedCount,
            totalMatched: result.totalMatched,
            failedCount: result.failedCount,
            batchesCommitted: result.batchesCommitted,
            partialFailure: result.deletedCount > 0,
            error: publicMessage,
            code: formatted.code,
          });
        }

        await writeAuditLog(
          req.authUser!.uid,
          req.authUser!.email,
          'products.ewity_bulk_deleted',
          'products',
          {
            deletedCount: result.deletedCount,
            totalMatched: result.totalMatched,
            batchesCommitted: result.batchesCommitted,
            partialFailure: false,
            syncSource: EWITY_SYNC_SOURCE,
          }
        );

        res.json({
          success: true,
          deletedCount: result.deletedCount,
          totalMatched: result.totalMatched,
          failedCount: 0,
          batchesCommitted: result.batchesCommitted,
          syncSource: EWITY_SYNC_SOURCE,
        });
      } catch (err) {
        const formatted = formatAdminFirestoreError(err);
        const errObj =
          err && typeof err === 'object'
            ? (err as { code?: unknown; name?: unknown })
            : null;
        const rawMessage = err instanceof Error ? err.message : String(err);
        const rawStack =
          err instanceof Error && typeof err.stack === 'string' ? err.stack : undefined;
        console.error(
          JSON.stringify({
            severity: 'ERROR',
            tag: 'AdminProducts',
            stage: 'ewity_bulk_delete_query',
            httpStatus: formatted.status,
            responseCode: formatted.code,
            errName:
              err instanceof Error
                ? err.name
                : typeof errObj?.name === 'string'
                  ? errObj.name
                  : 'UnknownError',
            errCode:
              typeof errObj?.code === 'string' || typeof errObj?.code === 'number'
                ? errObj.code
                : null,
            errMessage: redactSensitiveText(rawMessage).slice(0, 2000),
            errStack: rawStack ? redactSensitiveText(rawStack).slice(0, 4000) : null,
          })
        );
        const publicMessage =
          formatted.status === 500
            ? 'Failed to delete Ewity-synced products.'
            : formatted.message;
        res.status(formatted.status).json({
          success: false,
          deletedCount: 0,
          totalMatched: 0,
          failedCount: 0,
          batchesCommitted: 0,
          partialFailure: false,
          error: publicMessage,
          code: formatted.code,
        });
      }
    }
  );

  // Return JSON 404 for unknown API routes (never fall back to SPA HTML)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Vite middleware for development (dynamically imported so production never loads Vite)
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
    if (isEwityProxyMode()) {
      console.log('[EwityScheduler] Skipped on proxy service (owned by ewity-sync).');
    } else {
      void startEwityScheduler();
    }
  });

  let isShuttingDown = false;
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(
      `[Server] Received ${signal}. Stopping scheduler, waiting for active jobs, and closing HTTP server...`
    );
    stopEwityScheduler();
    const drainPromise = waitForActiveEwityJobs(SHUTDOWN_TIMEOUT_MS - 1_500);

    const forceExitTimer = setTimeout(() => {
      console.error('[Server] Forced shutdown after 10s timeout.');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();

    server.close((err) => {
      void drainPromise
        .then((drainResult) => {
          clearTimeout(forceExitTimer);
          if (!drainResult.drained) {
            console.warn(
              `[Server] Shutdown completed with ${drainResult.remaining} active background job(s) remaining.`
            );
          }
          if (err) {
            console.error('[Server] Error while closing HTTP server:', err);
            process.exit(1);
          }
          console.log('[Server] Graceful shutdown complete.');
          process.exit(0);
        })
        .catch((drainErr) => {
          clearTimeout(forceExitTimer);
          console.error('[Server] Error while draining background jobs:', drainErr);
          process.exit(1);
        });
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer();
