# NalaLuxe — Deployment & Production Readiness Guide (Phase 8)

> **Important status note:** As of Phase 8, **NalaLuxe** has passed local/preview build, security, regression, and database integrity verification against Firebase Firestore. However, **Ewity POS** and **Bank of Maldives (BML)** remain **gated** until official credentials and BML merchant API documentation are provided and live/sandbox transactions are verified.

---

## 1. Architecture & Hosting Requirements

| Component | Current Implementation |
| --- | --- |
| Frontend | React 19 + Vite 6 + Tailwind v4 (`dist/` static build served by Express in production) |
| Backend API | Express 4 (`server.ts`) with `trust proxy = 1`, `x-powered-by` disabled, security headers, sliding-window rate limiting |
| Database & Auth | **Firebase Firestore** (named DB: `ai-studio-a6637e42-8066-4f35-a91b-232b361f0205`) + Firebase Authentication |
| Project ID | `gen-lang-client-0564185396` (Bucket: `gen-lang-client-0564185396.firebasestorage.app`) |
| Background Sync | In-process scheduler (`server/schedulerService.ts`) running catalogue sync, pending order reconciliation, and awaiting-Ewity payment reconciliation |
| Node.js Runtime | Node 22+ (`v22.24.0` verified in workspace) |

> **Stack note:** Earlier roadmap templates mention PostgreSQL as a generic example. NalaLuxe runs exclusively on **Firebase Firestore**; all migration, backup, index, and rollback steps below target Firestore.

### Hosting Limitation (AI Studio Preview vs Production)

**Google AI Studio Preview is not a permanent production host.** It may sleep, restart, or rotate preview environments without persistent SLAs, custom domain TLS, or guaranteed background scheduler uptime.

### Recommended Production Hosting Configuration

Deploy as a persistent HTTPS container on **Google Cloud Run** (recommended, same GCP project `gen-lang-client-0564185396`):

- **Runtime:** Node 22 container running `npm run build` during image build and `NODE_ENV=production` at runtime.
- **`tsx` dependency note:** `package.json` currently executes `"start": "tsx server.ts"` while `tsx` is listed in `devDependencies`. Either:
  1. Keep `devDependencies` installed in the runtime image (`npm ci`), **or**
  2. Move `tsx` into `dependencies`, **or**
  3. Add a server TypeScript build step to compile `server.ts` → `dist-server/server.js` and run `node dist-server/server.js`.
- **Port:** Server reads `process.env.PORT` (default `3000`) and binds to `0.0.0.0`.
- **Graceful shutdown:** Handles `SIGTERM` / `SIGINT` by stopping the Ewity scheduler and draining HTTP connections with a 10-second forced-exit fallback. In Docker/Cloud Run, run `CMD ["node", "--import", "tsx", "server.ts"]` (or compiled JS) rather than `npm start` / `npx` so `SIGTERM` is delivered directly to the Node.js process.
- **CPU & Instances (for in-process scheduler):**
  - If using the built-in scheduler (`EWITY_ENABLE_SCHEDULER=true`), configure **`min-instances=1`**, **`max-instances=1`** (or move sync to Cloud Scheduler before scaling out), and **CPU always allocated** (`--no-cpu-throttling`).
  - If scaling beyond 1 replica, set `EWITY_ENABLE_SCHEDULER=false` and trigger sync externally, and replace the in-memory limiter (`server/rateLimit.ts`) with Redis/Memorystore or Cloud Armor.
- **HTTPS & Custom Domain:** Terminate TLS at Cloud Run / Global Load Balancer. Express automatically sets `Strict-Transport-Security` when `NODE_ENV=production` and `req.secure` is true.
- **IAM:** Grant the Cloud Run runtime service account `roles/datastore.user` (and `roles/firebaseauth.admin` if administering auth users). Do **not** commit service account JSON keys.

> This guide does **not** automatically change your current deployment. Provision the production Cloud Run service only after reviewing rules, secrets, and billing alerts.

---

## 2. Environment Variables & Secrets Management

Use **separate secrets** for development/staging and production. Never commit `.env` files to Git (`.gitignore` already ignores `.env*` except `.env.example`). Never prefix server secrets with `VITE_`. Store production secrets in **Google Cloud Secret Manager** and inject them as environment variables into Cloud Run.

### Core Runtime & AI

| Variable | Required | Scope | Description |
| --- | --- | --- | --- |
| `NODE_ENV` | Yes (prod) | Server | Set to `production` to serve static `dist/` and enable HSTS on HTTPS requests |
| `PORT` | Auto | Server | Injected by Cloud Run; defaults to `3000` |
| `APP_URL` | Yes | Server | Public HTTPS base URL (no trailing slash), e.g., `https://shop.example.mv` — used for webhook registrations & callback links |
| `GEMINI_API_KEY` | For receipt OCR | Server | Server-side key for receipt verification API |

### Ewity POS (`platform-v1`)

| Variable | Required | Scope | Description |
| --- | --- | --- | --- |
| `EWITY_API_BASE_URL` | Optional | Server | Defaults to `https://api.ewitypos.com/platform-v1` |
| `EWITY_PLATFORM_TOKEN` | When live | Server | Bearer token from the Ewity Developer Portal |
| `EWITY_ONLINE_LOCATION_ID` | When live | Server | Exact online ordering location ID (also inspectable via `/admin/ewity`) |
| `EWITY_WEBHOOK_SECRET` | When live | Server | Shared secret / HMAC signing secret for `/api/webhooks/ewity` |
| `EWITY_SYNC_INTERVAL_MINUTES` | Optional | Server | Catalogue & reconciliation interval (defaults to `15`) |
| `EWITY_ENABLE_SCHEDULER` | Optional | Server | Defaults to `true`; set to `false` on ephemeral/multi-replica hosts |

### Telegram Bot (Optional Override)

| Variable | Required | Scope | Description |
| --- | --- | --- | --- |
| `TELEGRAM_WEBHOOK_SECRET` | When webhook used | Server | Secret token for `X-Telegram-Bot-Api-Secret-Token`. Webhook endpoint fails closed (`503`) if unset |

### Bank of Maldives (BML) Payment Gateway — Placeholder Only

> Keep `BML_ENABLED="false"` until Bank of Maldives supplies official merchant documentation and verified credentials.

| Variable | Required | Scope | Description |
| --- | --- | --- | --- |
| `BML_ENABLED` | Yes | Server | Must remain `false` until official sandbox/production verification succeeds |
| `BML_ENVIRONMENT` | Yes | Server | `sandbox` or `production` (never mix credentials across environments) |
| `BML_SANDBOX_API_BASE_URL` | When sandbox ready | Server | Official BML sandbox API base URL |
| `BML_PRODUCTION_API_BASE_URL` | When prod ready | Server | Official BML production API base URL |
| `BML_API_BASE_URL` | Optional | Server | Fallback base URL if environment-specific variable is omitted |
| `BML_API_KEY` | When live | Server | Official BML API key (Secret Manager only) |
| `BML_APP_ID` | When live | Server | Official BML app ID |
| `BML_MERCHANT_ID` | When live | Server | Official BML merchant ID |
| `BML_WEBHOOK_SECRET` | When live | Server | Official BML webhook verification secret |

---

## 3. Firebase & Firestore Deployment (Rules, Indexes, Backups & Migrations)

Repository config files (`firebase.json` and `.firebaserc`) are pre-configured for project `gen-lang-client-0564185396` and named database `ai-studio-a6637e42-8066-4f35-a91b-232b361f0205`.

### 3.1 Pre-Deployment Review & Backups

1. **Review security rules** before broad launch:
   - `firestore.rules` (deployed previously; re-audit any custom changes).
   - `storage.rules` — **Recommended hardening before enabling client Storage uploads:** currently `/receipts/{allPaths=**}` permits any authenticated user to read/write any receipt image (`< 5 MB`, `image/*`). Restrict writes/reads to `/receipts/{userId}/{fileName}` with owner or admin checks if you switch away from base64 checkout uploads.
2. **Enable Firestore backups & Point-in-Time Recovery (PITR):**
   - In Google Cloud Console → Firestore → Database `ai-studio-a6637e42-8066-4f35-a91b-232b361f0205` → **Backups**, enable **PITR** (7-day window) and **daily scheduled backups**.
   - Take a manual export before every migration:
     ```bash
     gcloud firestore export gs://YOUR_BACKUP_BUCKET/nalaluxe-pre-deploy-$(date +%Y%m%d) \
       --database="ai-studio-a6637e42-8066-4f35-a91b-232b361f0205" \
       --project="gen-lang-client-0564185396"
     ```

### 3.2 Deploy Rules & Composite Indexes

Verify you are targeting the intended project, then deploy:

```bash
firebase use gen-lang-client-0564185396
firebase deploy --only firestore:rules,firestore:indexes,storage
```

`firestore.indexes.json` defines **9 composite indexes** covering `orders`, `payments`, `ewity_sync_logs`, `audit_logs`, and `payment_reconciliations`. Wait until all indexes show **Enabled** in Firebase Console → Firestore → Indexes before opening production traffic.

### 3.3 Run Firestore Data Migrations

Migrations are idempotent and tracked in Firestore:

1. Authenticate as an admin (`ibryxx@gmail.com` or assigned admin role).
2. Run a **dry run** first:
   - Via UI: `/admin/database` → Run Dry-Run Preview.
   - Or API: `POST /api/admin/database/migrate` with `{ "dryRun": true }`.
3. Inspect the preview output, confirm your backup succeeded, then apply:
   - `POST /api/admin/database/migrate` with `{ "dryRun": false }`.
4. Verify integrity:
   - `GET /api/admin/database/integrity` → confirm `healthy: true` and `totalIssues: 0`.

---

## 4. External Integration Setup

### 4.1 Ewity POS Configuration

1. Obtain from the Ewity Developer Portal: `EWITY_PLATFORM_TOKEN`, `EWITY_ONLINE_LOCATION_ID`, and `EWITY_WEBHOOK_SECRET`.
2. Store credentials in Secret Manager and mount them on the production service.
3. Open **`/admin/ewity`** and verify:
   - Connection status reports configured (never displays raw token).
   - Correct online ordering location is selected.
4. Run a manual initial catalogue sync and verify results in `ewity_sync_logs` and storefront product prices/stock.
5. Verify a test order in Ewity sandbox/staging before enabling live orders.

### 4.2 Bank of Maldives (BML) Configuration

1. Obtain official BML merchant API documentation, sandbox credentials, production credentials, and webhook signature specification.
2. Implement/verify the official endpoint payloads, callback handling, and signature format inside `server/payments/bmlProvider.ts` (currently gated — never simulates live success).
3. Configure **sandbox** environment variables first (`BML_ENVIRONMENT=sandbox`, `BML_ENABLED=true`).
4. Verify end-to-end sandbox cases: initiation, redirect persistence (`nalaluxe_cart_v1`), server-side verification, duplicate callback idempotency, invalid signature rejection, wrong amount/reference rejection, Ewity acceptance gating, and refund handling.
5. Only after sandbox sign-off, swap to separate **production** credentials (`BML_ENVIRONMENT=production`) and verify a controlled low-value transaction.

---

## 5. Webhook Registration

All webhook endpoints must be reachable over public **HTTPS**, and they fail closed when their secret environment variables are missing or signatures do not match.

| Integration | Public URL | Auth / Signature Requirement | Unconfigured Behavior |
| --- | --- | --- | --- |
| Ewity POS | `POST {APP_URL}/api/webhooks/ewity` | `EWITY_WEBHOOK_SECRET` | Rejects invalid/missing secrets; deduplicates events & retries failed events up to 3 attempts |
| BML Gateway | `POST {APP_URL}/api/webhooks/bml` | `BML_WEBHOOK_SECRET` (align with official BML docs) | Gated until BML provider & secret are configured |
| Telegram Bot | `POST {APP_URL}/api/telegram/webhook` | `TELEGRAM_WEBHOOK_SECRET` (`X-Telegram-Bot-Api-Secret-Token`) | Returns HTTP `503` when secret is unset |

Register the Telegram webhook **only after** `APP_URL` and `TELEGRAM_WEBHOOK_SECRET` are set in production by calling `POST /api/telegram/set-webhook` as an authenticated admin (or via `/admin/settings`).

Verify externally that each endpoint is reachable without exposing private data (invalid signature requests must return `401`/`403`/`503`, never `200`).

---

## 6. Background Jobs Configuration

The in-process scheduler (`server/schedulerService.ts`) runs every `EWITY_SYNC_INTERVAL_MINUTES` (default `15`) and executes:

1. Full catalogue sync (`runFullCatalogueSync('full', 'scheduler')`).
2. Pending Ewity order retry & status polling (`reconcilePendingEwityOrders()`).
3. Awaiting-Ewity payment settlement reconciliation (`reconcileAwaitingEwityPayments()`).

Operational rules:
- Overlapping ticks are guarded in-process (`isTickRunning`), **not** across multiple replicas.
- Keep `max-instances=1` when `EWITY_ENABLE_SCHEDULER=true`.
- If running multiple instances or scale-to-zero Cloud Run, set `EWITY_ENABLE_SCHEDULER=false` and configure **Google Cloud Scheduler** (with OIDC/admin auth) to call your scheduled sync/reconciliation endpoints instead.
- If Ewity credentials are absent, the scheduler logs that it is paused and exits cleanly without crashing startup.

---

## 7. Production Logging, Monitoring & Alerting

### Application Logs
- Express logs startup port, scheduler status/ticks, reconciliation summaries, audit write warnings, and graceful `SIGTERM`/`SIGINT` shutdown to `stdout`/`stderr` (automatically ingested by **Google Cloud Logging** on Cloud Run).
- Never log secrets, bearer tokens, raw webhooks with PII, or full cardholder data.

### Operational Collections to Watch
- `ewity_sync_logs` — monitor `status: 'failed'` or `'partial'` entries.
- `webhook_events` — monitor events stuck in `failed` after 3 retries.
- `payment_reconciliations` / `payments` — monitor `needs_manual_review` and `refundReviewRequired: true`.
- `audit_logs` — immutable trail of admin actions (`order.status_updated`, `user.deleted`, config changes, reconciliations).

### Recommended Alerts
1. **HTTP 5xx rate > 1%** over 5 minutes (Cloud Monitoring uptime + log-based metric).
2. **Uptime check** on `GET {APP_URL}/api/payments/methods` (public JSON health probe; expected HTTP `200`).
3. **Log alert** matching `[EwityScheduler] Scheduled sync failed` or `FIRESTORE_IAM_REQUIRED` (`PERMISSION_DENIED`).
4. **Firebase / GCP budget alert** and Firestore daily read/write quota monitoring (add server-side pagination to `AdminOrders.tsx` as order volume grows).
5. **Cloud Run memory/CPU saturation** and instance restart loops.

---

## 8. Rollback Procedures

### 8.1 Application Rollback (Zero-Downtime on Cloud Run)
1. Identify the last known-good revision in Cloud Run → **Revisions**.
2. Shift 100% of traffic back to that revision:
   ```bash
   gcloud run services update-traffic YOUR_SERVICE_NAME \
     --to-revisions=PREVIOUS_REVISION=100 \
     --region=YOUR_REGION \
     --project="gen-lang-client-0564185396"
   ```
3. Confirm `GET {APP_URL}/` and `GET {APP_URL}/api/payments/methods` return HTTP `200`.

### 8.2 Firestore Rules & Indexes Rollback
- Revert `firestore.rules` or `storage.rules` in Git to the previous release commit and redeploy:
  ```bash
  firebase deploy --only firestore:rules,storage
  ```
- Avoid deleting active composite indexes during an incident; additive indexes are safe to leave in place.

### 8.3 Firestore Data Rollback
- Restore from PITR (within retention window) or the pre-deploy GCS export into a **new** recovery database first, inspect records, and copy/restore only affected collections:
  ```bash
  gcloud firestore import gs://YOUR_BACKUP_BUCKET/nalaluxe-pre-deploy-YYYYMMDD \
    --database="ai-studio-a6637e42-8066-4f35-a91b-232b361f0205" \
    --project="gen-lang-client-0564185396"
  ```
- **Caution:** Always re-run `GET /api/admin/database/integrity` after any data restore.

---

## 9. Pre-Launch Checklist

- [ ] Provision persistent production host (e.g., Cloud Run with HTTPS & custom domain).
- [ ] Decide `tsx` runtime strategy (`npm ci` with devDeps, move `tsx` to `dependencies`, or compile `server.ts` to JS).
- [ ] Populate separate production secrets in Secret Manager (`APP_URL`, `NODE_ENV=production`, `GEMINI_API_KEY`, etc.).
- [ ] Enable Firestore PITR + daily scheduled backups and run a pre-launch export.
- [ ] Review `firestore.rules` and tighten `storage.rules` receipt paths before enabling client Storage uploads.
- [ ] Deploy rules & indexes (`firebase deploy --only firestore:rules,firestore:indexes,storage`) and wait for all 9 indexes to show **Enabled**.
- [ ] Run migration dry-run → apply → confirm `GET /api/admin/database/integrity` returns `healthy: true`.
- [ ] Configure uptime checks, log-based alerts, and GCP billing budgets.
- [ ] When ready: supply **Ewity POS** credentials, register webhook, run sandbox sync & test order.
- [ ] When ready: supply **BML** official documentation & sandbox credentials, implement official payload/signature handling, verify sandbox E2E before enabling production.
- [ ] Run targeted non-breaking `npm audit` upgrades and plan pagination in `AdminOrders.tsx` as order volume scales.
