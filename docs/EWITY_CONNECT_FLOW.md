# Ewity POS Connect Flow — Setup & Operations Guide

NalaLuxe implements the official Ewity POS **Connect Flow** using short-lived, single-use pairing codes inside the existing `nalaluxe` (proxy) → `ewity-sync` (owner) Cloud Run architecture.

---

## 1. Public Connect URL (Ewity Developer Portal)

Register this HTTPS URL for **both `GET` and `POST`** in the Ewity Developer Portal Connect settings:

```text
https://ewity-sync-xowxsgulkq-as.a.run.app/api/integrations/ewity/connect
```

- On `ewity-sync` (`EWITY_SYNC_MODE=owner` or local `standalone`): executes the Connect Flow handlers.
- On `nalaluxe` (`EWITY_SYNC_MODE=proxy`): `guardEwityPublicEndpoint` returns `503 EWITY_ENDPOINT_MOVED`.

---

## 2. Authentication Boundaries (Strictly Separated)

| Flow | Mechanism | Server Env Var |
| --- | --- | --- |
| Ewity Connect `GET` / `POST` | `Authorization: Bearer <token>` (SHA-256 `timingSafeEqual`) | `EWITY_PLATFORM_TOKEN` |
| Ewity Webhooks & App UI | `X-Ewity-Signature` HMAC-SHA256 + `X-Ewity-Context` HS256 JWT | `EWITY_WEBHOOK_SECRET` |
| `nalaluxe` → `ewity-sync` internal API | Google-signed Cloud Run OIDC ID token + SA allowlist | `EWITY_SYNC_AUDIENCE`, `EWITY_SYNC_ALLOWED_CALLER_SAS` |
| Admin browser → `nalaluxe` `/api/admin/*` | Firebase Authentication ID token + admin role check | Firebase Admin SDK |

Never mix these credentials. The Connect endpoint does **not** use webhook HMAC verification.

---

## 3. Pairing Code Lifecycle & Storage

- **Collection:** `ewity_connect_codes/{codeHash}` (document ID is the SHA-256 hex digest of the normalized code).
- **Format:** `NLX-XXXX-XXXX-XXXX-XXXX` (16 characters from an unambiguous 32-character alphabet = 80 bits of CSPRNG entropy via `crypto.randomInt`).
- **Plaintext handling:** Returned **once** in the authenticated admin generation response (`Cache-Control: no-store`). Never written to Firestore, audit logs, error responses, URLs, or console logs.
- **Lifetime:** 10 minutes (`600` seconds), enforced strictly using server time (`nowMs >= expiresAtMs`).
- **Single-use atomicity:** Redeemed inside a Firestore transaction (`runTransaction`), preventing two concurrent `POST` requests from both consuming the same code.
- **Multi-admin safety:** Generating a new code creates a new document and never invalidates codes issued by other administrators.
- **Security rule:** `firestore.rules` explicitly denies all client reads and writes (`allow read, write: if false;`). Only server-side Admin SDK code accesses this collection.
- **Composite indexes:** None required (all lookups are direct O(1) document ID reads by `codeHash`).

---

## 4. API Behavior

### Admin Generation (Same-Origin)
- **Endpoint:** `POST /api/admin/integrations/ewity/connection-code` (`requireAdmin`)
- **Proxy mode:** Forwards with Cloud Run OIDC + sanitized actor headers to `POST /api/internal/ewity/connection-code` on `ewity-sync`.
- **Owner/standalone mode:** Generates locally and records a safe `ewity.connect_code.generated` audit event (no plaintext code or hash).
- **Response (`201`, `Cache-Control: no-store`):**
  ```json
  {
    "code": "NLX-XXXX-XXXX-XXXX-XXXX",
    "expiresAt": "2026-12-27T11:20:00.000Z",
    "expiresInSeconds": 600,
    "singleUse": true,
    "externalAccountId": "nalaluxe_storefront"
  }
  ```

### Ewity Connect `GET`
- **Auth:** `Authorization: Bearer <EWITY_PLATFORM_TOKEN>`
- **Response (`200`, `Cache-Control: no-store`):**
  ```json
  {
    "instructions": "Open your NalaLuxe Admin Dashboard, go to Ewity POS, click \"Generate Connection Code\", and paste the single-use pairing code below. Codes expire after 10 minutes.",
    "code_label": "NalaLuxe Connection Code"
  }
  ```

### Ewity Connect `POST`
- **Auth:** `Authorization: Bearer <EWITY_PLATFORM_TOKEN>`
- **Request body:** `{ "connect_code": "NLX-XXXX-XXXX-XXXX-XXXX" }` (trimmed, uppercased, spaces/hyphens tolerated)
- **Response (`200`, `Cache-Control: no-store`):**
  ```json
  {
    "external_account_id": "nalaluxe_storefront",
    "display_name": "NalaLuxe"
  }
  ```
- **Error codes:** `400 INVALID_CONNECT_CODE` (missing/malformed), `401 INVALID_CONNECT_CODE` (unknown), `401 UNAUTHORIZED` (bad/missing bearer), `409 CONNECT_CODE_USED` (already redeemed), `410 CONNECT_CODE_EXPIRED` (expired by server time), `503 CONNECT_NOT_CONFIGURED` (`EWITY_PLATFORM_TOKEN` unset).

---

## 5. Stable `external_account_id`

Defaults deterministically to `nalaluxe_storefront` (overridable via optional server env var `EWITY_EXTERNAL_ACCOUNT_ID`). It is independent of temporary pairing codes and which admin generated them, so reinstalls and reconnects always resolve to the same account identity. `display_name` uses `settings/email.fromName` only when it is a safe non-email brand string; otherwise it defaults to `NalaLuxe`.

---

## 6. Environment Variables (Names Only)

- **Required existing vars on `ewity-sync`:** `EWITY_PLATFORM_TOKEN`, `EWITY_SYNC_MODE=owner`, `EWITY_SYNC_AUDIENCE`, `EWITY_SYNC_ALLOWED_CALLER_SAS`, `EWITY_ENABLE_SCHEDULER=false`
- **Required existing vars on `nalaluxe`:** `EWITY_SYNC_MODE=proxy`, `EWITY_SYNC_SERVICE_URL`, `EWITY_SYNC_AUDIENCE`, `EWITY_SYNC_TIMEOUT_MS`
- **Optional:** `EWITY_EXTERNAL_ACCOUNT_ID` (defaults to `nalaluxe_storefront`)

---

## 7. Post-Deployment Verification Checklist

1. Deploy updated `firestore.rules` (for `ewity_connect_codes`) to project `gen-lang-client-0564185396`.
2. Deploy updated `ewity-sync` revision first and confirm `GET /api/integrations/ewity/connect` rejects unauthenticated requests with `401` and accepts Bearer `EWITY_PLATFORM_TOKEN` with `200 { instructions, code_label }`.
3. Register `https://ewity-sync-xowxsgulkq-as.a.run.app/api/integrations/ewity/connect` in the Ewity Developer Portal.
4. When ready to update `nalaluxe` (do not cut over prematurely), deploy the storefront revision with the updated `AdminEwity` UI and admin proxy route.
5. In `/admin/ewity`, click **Generate Connection Code**, paste it into the Ewity POS install screen, confirm `200 { external_account_id, display_name }`, and confirm reusing the same code returns `409 CONNECT_CODE_USED`.
6. Optionally verify an expired code (>10 min) returns `410 CONNECT_CODE_EXPIRED` and that `ewity_connect_codes` documents contain only `codeHash` (never plaintext codes).
