# NalaLuxe — Ewity POS Durable Catalogue Sync

This document describes the production-grade, resumable, background catalogue synchronization architecture replacing the legacy synchronous manual sync (which timed out on large catalogues).

---

## 1. Architecture Overview

The existing two-service owner/proxy architecture is preserved unchanged:

1. **Admin Browser (`AdminEwity.tsx`)**
   - Calls same-origin Firebase-authenticated endpoints on `nalaluxe` (`/api/admin/integrations/ewity/sync/*`).
   - Always requests a read-only **preview** first, shows an explicit confirmation modal, and starts a job only after clicking **Confirm and Start Catalogue Sync**.
   - Stores `activeJobId` in `localStorage` (`nalaluxe_active_ewity_sync_job_id`) and polls `GET /api/admin/integrations/ewity/sync/jobs/:jobId` every 3 seconds **only while active** (`queued`, `running`, `paused`). Automatically restores active jobs on refresh.

2. **`nalaluxe` Service (`EWITY_SYNC_MODE=proxy`)**
   - Verifies Firebase Admin authentication.
   - Proxies requests to `ewity-sync` using Google Cloud Run OIDC ID tokens and forwards the authenticated admin actor headers.
   - Never holds Ewity API credentials or runs catalogue syncs directly.

3. **`ewity-sync` Service (`EWITY_SYNC_MODE=owner`)**
   - Validates the OIDC caller against `EWITY_SYNC_ALLOWED_CALLER_SAS`.
   - Fetches and validates the Ewity catalogue snapshot (read-only during preview).
   - On confirmed start: acquires an atomic per-location Firestore lock, splits the snapshot into Firestore-safe chunks (`<= 100` products and `<= 700 KB` per batch document), writes job + batch docs, enqueues Batch 0 on **Google Cloud Tasks**, logs `ewity.sync_job.started`, and returns **HTTP 202** immediately.
   - Cloud Tasks invokes `POST /api/internal/ewity/catalogue-sync/jobs/:jobId/run-batch` with an OIDC token signed by `EWITY_TASKS_SERVICE_ACCOUNT_EMAIL`.
   - Each worker invocation acquires the distributed lease (with heartbeat renewal), processes **one batch** using bounded concurrency (`EWITY_SYNC_CONCURRENCY`), skips already-succeeded items, records per-product failures, updates exact counters from `batchStats` inside a Firestore transaction, and enqueues the next batch (or the final reconciliation task).
   - **No in-memory queues, `setTimeout`, or fire-and-forget promises.** When Cloud Tasks is not configured, starting/resuming fails closed with `503 DURABLE_DISPATCH_UNCONFIGURED`.

---

## 2. Firestore Data Structure

All collections are server-only under the existing default-deny `firestore.rules`.

### Job Document: `ewity_catalogue_sync_jobs/{jobId}`
- `jobId`, `locationId`, `locationName`, `storeName`
- `status`: `'queued' | 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'cancelled'`
- `totalProducts`, `expectedProductCount`, `processedProducts`, `syncedProducts`, `createdProducts`, `updatedProducts`, `failedProducts`, `remainingProducts`, `deactivatedProducts`, `categoriesCreated`
- `progressPercentage`, `currentBatch`, `totalBatches`, `batchSize`
- `batchStats`: `Record<string, { processed, synced, created, updated, failed, status }>`
- `completenessMode`: `'full_catalogue' | 'paginated' | 'unvalidated'`
- `fullCatalogueValidated`, `catalogueValidationWarning`, `deactivationBlockedReason`
- `cancelRequested`, `retryFailedOnly`, `runGeneration`
- `leaseOwnerId`, `leaseExpiresAtMs`
- `startedAt`, `updatedAt`, `completedAt`, `lastError`
- `triggeredBy`, `triggeredByEmail`

### Batch Checkpoint Subcollection: `ewity_catalogue_sync_jobs/{jobId}/batches/{0000..}`
- `batchIndex`, `status` (`'pending' | 'completed' | 'partial' | 'failed'`)
- `itemCount`, `items` (immutable chunk snapshot)
- `succeededIds`, `createdIds`, `updatedIds`, `failedIds`
- `attempts`, `completedAt`, `updatedAt`

### Failures Subcollection: `ewity_catalogue_sync_jobs/{jobId}/failures/{sha256(ewityProductId).slice(0,40)}`
- `ewityProductId`, `productName`, `batchIndex`, `error` (sanitized), `attempts`, `failedAt`

### Location Lease Document: `integration_locks/ewity_catalogue_sync_{locationId}`
- Atomic distributed lease shared across Cloud Run instances preventing overlapping workers.

### Optional Explicit `firestore.rules` Review Snippet
Existing top-level default-deny already blocks client access to these collections. If you wish to document them explicitly later:
```rules
match /ewity_catalogue_sync_jobs/{jobId} {
  allow read, write: if false;
  match /batches/{batchId} {
    allow read, write: if false;
  }
  match /failures/{failureId} {
    allow read, write: if false;
  }
}
```
No new composite Firestore indexes are required (queries use single-field `orderBy('startedAt', 'desc')`).

---

## 3. Required Google Cloud Tasks Queue & IAM Setup

Project: `gen-lang-client-0564185396` · Region: `asia-southeast1`

### Create the Queue
```bash
gcloud tasks queues create ewity-catalogue-sync \
  --project=gen-lang-client-0564185396 \
  --location=asia-southeast1 \
  --max-dispatches-per-second=2 \
  --max-concurrent-dispatches=1 \
  --max-attempts=5 \
  --min-backoff=10s \
  --max-backoff=300s
```

### Dedicated Cloud Tasks Invoker Service Account (Recommended)
```bash
gcloud iam service-accounts create ewity-tasks-invoker \
  --project=gen-lang-client-0564185396 \
  --display-name="Ewity Catalogue Sync Cloud Tasks Invoker"
```

### Required IAM Bindings
1. **Allow `ewity-sync` runtime SA to enqueue tasks** (`roles/cloudtasks.enqueuer`):
   ```bash
   gcloud projects add-iam-policy-binding gen-lang-client-0564185396 \
     --member="serviceAccount:1089093294645-compute@developer.gserviceaccount.com" \
     --role="roles/cloudtasks.enqueuer"
   ```
2. **Allow `ewity-sync` runtime SA to mint OIDC tokens as `ewity-tasks-invoker`** (`roles/iam.serviceAccountUser`):
   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     ewity-tasks-invoker@gen-lang-client-0564185396.iam.gserviceaccount.com \
     --project=gen-lang-client-0564185396 \
     --member="serviceAccount:1089093294645-compute@developer.gserviceaccount.com" \
     --role="roles/iam.serviceAccountUser"
   ```
3. **Allow `ewity-tasks-invoker` to invoke Cloud Run `ewity-sync`** (`roles/run.invoker`):
   ```bash
   gcloud run services add-iam-policy-binding ewity-sync \
     --project=gen-lang-client-0564185396 \
     --region=asia-southeast1 \
     --member="serviceAccount:ewity-tasks-invoker@gen-lang-client-0564185396.iam.gserviceaccount.com" \
     --role="roles/run.invoker"
   ```
4. **Update `EWITY_SYNC_ALLOWED_CALLER_SAS` on `ewity-sync`** to include both `nalaluxe`'s runtime SA and `ewity-tasks-invoker@gen-lang-client-0564185396.iam.gserviceaccount.com` (comma-separated).
5. Existing `roles/datastore.user` remains required on `ewity-sync`.

---

## 4. Environment Variables

| Variable | Service | Required | Description |
| --- | --- | --- | --- |
| `CLOUD_TASKS_PROJECT` | `ewity-sync` | Yes | GCP project ID (`gen-lang-client-0564185396`) |
| `CLOUD_TASKS_LOCATION` | `ewity-sync` | Yes | Queue region (`asia-southeast1`) |
| `CLOUD_TASKS_QUEUE` | `ewity-sync` | Yes | Queue name (`ewity-catalogue-sync`) |
| `EWITY_TASKS_SERVICE_ACCOUNT_EMAIL` | `ewity-sync` | Yes | OIDC invoker SA email |
| `EWITY_SYNC_SELF_URL` | `ewity-sync` | Yes | `https://ewity-sync-xowxsgulkq-as.a.run.app` |
| `EWITY_SYNC_ALLOWED_CALLER_SAS` | `ewity-sync` | Yes | Comma-separated allowlist including `nalaluxe` runtime SA and `ewity-tasks-invoker` SA |
| `EWITY_SYNC_BATCH_SIZE` | `ewity-sync` | No | Items per batch (`10–100`, default `100`) |
| `EWITY_SYNC_CONCURRENCY` | `ewity-sync` | No | Parallel item writes per batch (`1–10`, default `5`) |
| `EWITY_ENABLE_SCHEDULER` | `ewity-sync` | Keep `false` | Leave disabled |
| `BML_ENABLED` | `nalaluxe` | Keep `false` | Leave disabled |

---

## 5. API Endpoints

### Admin Proxy Endpoints (`nalaluxe` — Firebase Admin Auth)
| Method | Path | Response | Description |
| --- | --- | --- | --- |
| `POST` | `/api/admin/integrations/ewity/sync/preview` | `200` | Read-only location + product count preview |
| `POST` | `/api/admin/integrations/ewity/sync/jobs` | `202` | Requires `{ confirmed: true }`; creates job & enqueues Batch 0 |
| `GET` | `/api/admin/integrations/ewity/sync/jobs` | `200` | Lists recent durable sync jobs |
| `GET` | `/api/admin/integrations/ewity/sync/jobs/:jobId` | `200` | Detailed job progress + `failures` array |
| `POST` | `/api/admin/integrations/ewity/sync/jobs/:jobId/resume` | `202` | Resumes interrupted job or retries failed products (`{ retryFailedOnly: true }`) |
| `POST` | `/api/admin/integrations/ewity/sync/jobs/:jobId/cancel` | `200` | Cancels queued job immediately or requests stop on live worker |

### Internal Service Endpoints (`ewity-sync` — Cloud Run OIDC Auth)
- `POST /api/internal/ewity/catalogue-sync/preview`
- `POST /api/internal/ewity/catalogue-sync/jobs` (`202`, audit log `ewity.sync_job.started`)
- `GET /api/internal/ewity/catalogue-sync/jobs`
- `GET /api/internal/ewity/catalogue-sync/jobs/:jobId`
- `POST /api/internal/ewity/catalogue-sync/jobs/:jobId/resume` (`202`, audit log `ewity.sync_job.resumed` / `ewity.sync_job.retried_failed`)
- `POST /api/internal/ewity/catalogue-sync/jobs/:jobId/cancel` (audit log `ewity.sync_job.cancelled`)
- `POST /api/internal/ewity/catalogue-sync/jobs/:jobId/run-batch` (Cloud Tasks HTTP target)

---

## 6. Deployment Instructions (Deploy Separately)

Do **not** modify `BML_ENABLED=false`, `EWITY_ENABLE_SCHEDULER=false`, existing secrets, or database settings.

### Step 1 — Deploy `ewity-sync` first
```bash
gcloud run deploy ewity-sync \
  --project=gen-lang-client-0564185396 \
  --region=asia-southeast1 \
  --source=. \
  --update-env-vars="EWITY_SYNC_MODE=owner,EWITY_ENABLE_SCHEDULER=false,BML_ENABLED=false,CLOUD_TASKS_PROJECT=gen-lang-client-0564185396,CLOUD_TASKS_LOCATION=asia-southeast1,CLOUD_TASKS_QUEUE=ewity-catalogue-sync,EWITY_TASKS_SERVICE_ACCOUNT_EMAIL=ewity-tasks-invoker@gen-lang-client-0564185396.iam.gserviceaccount.com,EWITY_SYNC_SELF_URL=https://ewity-sync-xowxsgulkq-as.a.run.app,EWITY_SYNC_ALLOWED_CALLER_SAS=1089093294645-compute@developer.gserviceaccount.com,ewity-tasks-invoker@gen-lang-client-0564185396.iam.gserviceaccount.com,EWITY_SYNC_BATCH_SIZE=100,EWITY_SYNC_CONCURRENCY=5"
```

### Step 2 — Deploy `nalaluxe` second
```bash
gcloud run deploy nalaluxe \
  --project=gen-lang-client-0564185396 \
  --region=asia-southeast1 \
  --source=. \
  --update-env-vars="EWITY_SYNC_MODE=proxy,EWITY_SYNC_SERVICE_URL=https://ewity-sync-xowxsgulkq-as.a.run.app,EWITY_ENABLE_SCHEDULER=false,BML_ENABLED=false"
```

*(Note: when passing commas inside `--update-env-vars`, use `gcloud`'s alternate delimiter syntax: `--update-env-vars="^@^EWITY_SYNC_ALLOWED_CALLER_SAS=sa1@...,sa2@...@EWITY_SYNC_MODE=owner"`.)*

---

## 7. Final Production Verification Checklist

- [ ] Cloud Tasks queue `ewity-catalogue-sync` exists in `asia-southeast1` with `max-concurrent-dispatches=1`.
- [ ] IAM roles granted: `roles/cloudtasks.enqueuer`, `roles/iam.serviceAccountUser`, `roles/run.invoker`.
- [ ] `EWITY_SYNC_ALLOWED_CALLER_SAS` on `ewity-sync` contains both `nalaluxe` runtime SA and `ewity-tasks-invoker` SA.
- [ ] `ewity-sync` deployed with `EWITY_ENABLE_SCHEDULER=false` and `BML_ENABLED=false`.
- [ ] `nalaluxe` deployed with `EWITY_SYNC_MODE=proxy` and `BML_ENABLED=false`.
- [ ] Open Admin > Ewity POS, click **Sync Now**, verify read-only preview modal shows actual Store, Location ID (`2334`), Expected Products, and **Cloud Tasks configured** (no missing vars banner).
- [ ] Click **Cancel** first and confirm zero jobs are created.
- [ ] Click **Sync Now** → **Confirm and Start Catalogue Sync**, verify immediate HTTP `202` and live progress bar advancement.
- [ ] Refresh the browser tab mid-sync and confirm the active job automatically resumes tracking.
- [ ] Verify final status, accurate counts, zero unexpected deactivations, and audit log entries (`ewity.sync_job.started`).
- [ ] Confirm storefront browsing and existing product descriptions/images/prices/website-only fields remain intact.
