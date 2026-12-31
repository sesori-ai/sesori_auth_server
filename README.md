# Sesori Auth Server

Authentication service for [Sesori Mobile App](https://github.com/sesori-ai/sesori_mobile). Manages user accounts via social login (GitHub, Google, Apple) and password login, and issues JWT tokens for relay authentication.

## What it does

- **Social login** — GitHub, Google, and Apple OAuth2 with PKCE (Authorization Code flow). Apple native iOS sign-in via id_token verification is also supported.
- **Password login** — Login with email and password for existing admin-provisioned accounts. No registration endpoint; accounts are seeded out-of-band.
- **JWT tokens** — RS256 access + refresh tokens; relay verifies with the public key
- **Token revocation** — revoke all tokens for a user account (used by bridge when account is compromised)

## Tech stack

| Concern    | Choice                            |
| ---------- | --------------------------------- |
| Runtime    | Node.js 26                        |
| Framework  | Fastify                           |
| Validation | Zod (all request/response types)  |
| Database   | MongoDB (official driver, no ODM) |
| JWT        | RS256 asymmetric (jsonwebtoken)   |
| Secrets    | SOPS + age encrypted env files    |

## Production environment setup

> **Warning:** The tracked SOPS file is `env/app/prod.env` and contains
> production credentials. Commands that load it can affect deployed production
> data and services. Do not treat this as an isolated local-development
> environment.

```bash
# Prerequisites: Node.js 26+ and authorized SOPS/age access

# Install dependencies
npm install

# Set up encrypted environment (first time only)
npm run env:init

# Edit production secrets (opens env/app/prod.env in $EDITOR)
npm run env:edit

# Start locally with production configuration; this can mutate production data
npm run start:prod
```

## API endpoints

### Health

| Method | Path      | Auth | Description                      |
| ------ | --------- | ---- | -------------------------------- |
| `GET`  | `/health` | No   | Health check → `{"status":"ok"}` |
| `GET`  | `/version` | No  | Running build → `{"commit":"<sha>","builtAt":"<ISO-8601 UTC>"}`. The Docker build resolves `commit` from the build context's `.git`, so every App Platform deploy reports its own commit with no configuration; without `.git` it falls back to `GIT_COMMIT_SHA`, then `"unknown"`. `builtAt` is `null` outside a Docker image build. Sent with `Cache-Control: no-store`. |

### OAuth (legacy direct-exchange)

| Method | Path                    | Auth | Description                                                                                                |
| ------ | ----------------------- | ---- | ---------------------------------------------------------------------------------------------------------- |
| `GET`  | `/auth/github`          | No   | Get GitHub OAuth URL (requires `redirect_uri`, `code_challenge` query params)                              |
| `POST` | `/auth/github/callback` | No   | Exchange GitHub auth code for JWT tokens                                                                   |
| `GET`  | `/auth/google`          | No   | Get Google OAuth URL (requires `redirect_uri`, `code_challenge` query params)                              |
| `POST` | `/auth/google/callback` | No   | Exchange Google auth code for JWT tokens                                                                   |
| `GET`  | `/auth/apple`           | No   | Get Apple OAuth URL (requires `redirect_uri`, `code_challenge` query params). HTTPS redirect URI required. |
| `POST` | `/auth/apple/callback`  | No   | Exchange Apple auth code for JWT tokens                                                                    |
| `POST` | `/auth/apple/native`    | No   | Verify Apple native id_token and return JWT tokens plus `accountStatus` (requires `idToken`, `nonce`)      |
| `POST` | `/auth/email`           | No   | Login with email/password and return JWT tokens plus `accountStatus` for an existing provisioned account   |

Successful responses from these two login endpoints include top-level `accountStatus: "created" | "existing"`.
Apple reports `created` only when that request creates the Sesori account; email/password accounts are provisioned
before login and therefore report `existing`. Token refresh responses do not include `accountStatus`.

### OAuth (anti-phishing confirmation flow)

The newer flow keeps the client in control of when tokens are issued. The client generates a random 64-char hex `X-Sesori-Session-Token` (case-insensitive on input, canonicalized to lowercase server-side), sends the **raw** value in the header on every request to `/auth/{provider}/init` and `/auth/session/status`, and the server stores only the SHA-256 digest internally — the raw token never touches disk or logs. The browser-side confirmation page describes the device that started the sign-in — its type/OS (from the enum-bounded `clientType`) plus an optional human-readable device name — and the user explicitly confirms before tokens are issued. The device name is an untrusted recognition aid (HTML-escaped); the trustworthy signal is `clientType`.

| Method | Path                            | Auth | Description                                                                                                  |
| ------ | ------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------ |
| `POST` | `/auth/github/init`             | No   | Start pending GitHub OAuth (requires `X-Sesori-Session-Token` header, `clientType` body; optional `device` `{ name, osVersion?, appVersion? }`) |
| `GET`  | `/auth/github/callback`         | No   | Provider redirect → renders the confirmation interstitial HTML                                               |
| `POST` | `/auth/github/callback/confirm` | No   | User confirms/denies sign-in (form-encoded body `state`, `action`, `confirmationToken`)                       |
| `POST` | `/auth/google/init`             | No   | (same shape as github)                                                                                       |
| `GET`  | `/auth/google/callback`         | No   | (same)                                                                                                       |
| `POST` | `/auth/google/callback/confirm` | No   | (same)                                                                                                       |
| `GET`  | `/auth/session/status`          | No   | Long-poll status (requires `X-Sesori-Session-Token`) — complete responses include `accountStatus`; may return pending / denied / expired / error, or `503 service_restarting` during shutdown |

A complete `/auth/session/status` response includes top-level `accountStatus: "created" | "existing"`; repeated polls
return the same value until the completion is acknowledged.

`/auth/session/status` answers `503` with `{"status":"error","message":"service_restarting"}` once shutdown has released its
waiters. It is a refusal, not a verdict: the pending session was neither
confirmed nor denied, and the in-memory store is about to be discarded. Clients
must treat it as retryable — reconnect to a healthy instance and resume polling
with the same `X-Sesori-Session-Token` — and must not surface it as a denied or
expired sign-in. Because the pending store is process-local, a session started
on an instance that restarts cannot be recovered and the client should restart
the flow if polling then reports `expired`.

### Tokens

| Method | Path               | Auth   | Description                                                     |
| ------ | ------------------ | ------ | --------------------------------------------------------------- |
| `POST` | `/auth/refresh`    | No     | Refresh access token (requires `refreshToken` body)             |
| `GET`  | `/auth/me`         | Bearer | Get current user profile + registered `bridges[]`, and `accountDeletion: true` |
| `POST` | `/auth/logout`     | Bearer | Sign out everywhere (increments token version; old refresh tokens are rejected, open relay connections close). An app that signs out only its own device doesn't call it |
| `POST` | `/auth/revoke`     | Bearer | Sign out everywhere, as above, and soft-revoke all registered bridges |
| `GET`  | `/auth/public-key` | No     | Get RS256 public key (PEM) — used by relay for JWT verification |

Signing out everywhere ends open connections: the server asks the relay (`POST /internal/account-signed-out`) to close
all relay connections of the account and to refuse its older access tokens until they expire. Signing in again works
right away. The call runs in the background with a 3-second timeout and at most three attempts, so the sign-out never
waits for it or fails because of it. A failure is logged with its error type only and counted under
[Server failures](#server-failures).

Every `user` object (sign-in replies, `/auth/refresh`, `/auth/session/status` and `/auth/me`) carries `email`: the
account's own address, or `null` when the provider never shared one (for example a GitHub account with a private
email) or the account's addresses disagree. It is read through the optional-email recipient resolver, so a legacy Apple
account that holds its address only in `providerUsername` resolves too; no other provider's username counts. Released
clients ignore the extra key.

### Desktop link email

| Method | Path                  | Auth   | Description                                                            |
| ------ | --------------------- | ------ | ---------------------------------------------------------------------- |
| `POST` | `/desktop-link/email` | Bearer | Email the desktop link to the signed-in account's own address; no body |

Sends one transactional email through Resend: the `https://sesori.com/desktop/` link, the macOS/Linux and Windows
install commands, and "Sign in with ‹provider› as you did on your phone". The recipient always comes from the account
record, never from the request. Replies `200 { "email": "<address sent to>" }`; `409 { "error":
"account_email_missing" }` when the account has no address on record; `429 { "error": "quota_exceeded", "service":
"desktop_link_email" }` past 3 requests per account per UTC day (`dailyUsage.desktopLinkEmailCount`; refused sends
count too); `502` when Resend fails. No list and no follow-up mail.

### Product analytics preference

These dedicated endpoints keep product state out of auth profiles, tokens, and
login/refresh responses. New accounts start at `enabled`, revision `1`.

| Method | Path                            | Auth   | Description |
| ------ | ------------------------------- | ------ | ----------- |
| `GET`  | `/product-analytics/preference` | Bearer | Returns `{ "preference": "enabled" | "disabled", "revision": number, "userKey": string }`; `userKey` is the server-derived pseudonymous identity for enabled client events. |
| `PUT`  | `/product-analytics/preference` | Bearer | Compare-and-set update with `{ "preference": "enabled" | "disabled", "expectedRevision": number, "operationId": uuid }`. |

A successful PUT returns the same shape as GET with the incremented revision.
Repeating the same operation ID with the same preference and original expected
revision returns the committed result without another increment. A stale
revision, mismatched operation-ID reuse, or attempted re-enable after permanent
export suppression returns HTTP `409` with the current state:

```json
{
  "error": "conflict",
  "preference": "disabled",
  "revision": 2,
  "userKey": "<64-character lowercase HMAC>"
}
```

`productAnalyticsExportSuppressedAt` is a permanent privacy-deletion tombstone,
not an ordinary opt-out. Reads are forced to `disabled`, re-enable requests
conflict, and the migration backfill persists `disabled` when that tombstone is
present. There is no public endpoint that creates or clears the tombstone.

### Product analytics events

This is the desktop app's route for product events, because it has no Firebase SDK. The closed schema is the privacy
boundary: every parameter is a closed enum, except `harness_turn_usage`'s token counts, which are decimal strings of up
to 10 digits. The server derives `userKey` from the JWT.

`POST /product-analytics/events` takes one event as JSON, up to 1024 bytes, and is limited to 60 requests per minute per
account. `schemaVersion: 1` is a permanent contract with installed apps, so changes must stay additive.

```json
{
  "schemaVersion": 1,
  "platform": "MACOS",
  "appVersion": "1.2.3",
  "name": "session_permission_answered",
  "occurredAtMicros": 1790000000000000,
  "params": { "decision": "once" }
}
```

`platform` is `MACOS`, `LINUX` or `WINDOWS`. `occurredAtMicros` must be the event's real time, within 72 hours before to
300 seconds after the server clock, so the example's fixed value is rejected if copied. `params` is required, with
exactly the keys that event defines, or `{}` where it defines none. Unknown fields are rejected everywhere. The events
and their values are in `src/types/product-analytics.ts`.

- `204`, empty: stored, already stored, or dropped by the account's preference. These are deliberately not distinguished.
- `400`: failed validation. Only each issue's code and path are logged, never values or unrecognized key names.
- `401`: bad token. `404`: the account no longer exists. `413`: oversized. `429`: rate limited.

Accepted events go in `productAnalyticsEvents`, unique on `{userKey, eventName, occurredAtMicros}` so a retry is
idempotent, and expire 9 days after `receivedAt`.

### Bridges

Bridges authenticate with the user's access token everywhere (relay included) — there are no bridge-specific tokens. The API returns `BridgeSummary` objects (`id`, `name` (the nickname when set, otherwise the hostname), `hostname`, `platform`, `addedAt`, `lastSeenAt`, `status`, `kind`); `status` is the persisted connectivity (`active` or `inactive`): `inactive` at registration and updated by relay reports, so it can lag a relay crash until the bridge reconnects. `kind` is the install kind the bridge last reported (`desktop` or `cli`), or `null` for a bridge that has never reported one. `identityKey` is the bridge's Ed25519 identity key (see Key directory), or `null` until it registers one. `legacyHandshakeAllowed` is `true` only for a bridge record created before the key directory shipped that still has no identity key; apps may accept the unsigned legacy handshake only from such a bridge. Every record created since carries the `identityKeyRequired` marker, so a record re-created after a revoke is never legacy, and a key once set is never cleared, so the flag only ever goes from `true` to `false`.

A bridge may send `hostKey`, a sha256 hex digest of its OS machine identifier, so a reinstall on the same computer reuses its entry. The `{ userId, hostKey }` index is deliberately non-unique: cloned machine images can share a key and must still register.

Up to **50 non-revoked bridges per user**; registration beyond the cap returns 400. A `bridgeId` belonging to another user is deliberately treated as unknown (a new bridge is minted) rather than returning 403 — this prevents `POST /auth/bridges` from being used to probe bridgeId existence across accounts.

| Method   | Path                       | Auth   | Description                                                                                                                              |
| -------- | -------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`   | `/auth/bridges`            | Bearer | Idempotent registration. Body: `{ name, platform, bridgeId?, hostKey?, kind? }`, where `kind` (`desktop` or `cli`) records the install kind (returned in summaries and used for analytics) and an absent value leaves any stored kind unchanged. An owned non-revoked `bridgeId` updates that bridge (200), storing a non-null `hostKey`; otherwise a non-null `hostKey` updates the caller's non-revoked bridge with that key, most recently seen first (200); otherwise a new bridge is minted server-side (201). An absent or `null` `hostKey` never matches and never clears a stored key. |
| `GET`    | `/auth/bridges`            | Bearer | List the user's non-revoked bridges                                                                                                       |
| `DELETE` | `/auth/bridges/:bridgeId`  | Bearer | Soft-revoke a bridge and close its open relay connection, no other one (404 if unknown, another user's, or already revoked)               |

### Key directory

Public keys that authenticate the relay handshake between apps and bridges. Every key is an Ed25519 public key as canonical standard base64 with padding (44 characters); anything else is a 400. Writes are authorized only by the account's **refresh token** in the body, which the relay never sees: the access token alone, a missing, malformed, expired or logged-out refresh token, or an access token sent in its place gets 401, and the account always comes from the refresh token. Reads need only the access token. All routes share the global rate limit, like `/auth/refresh`.

| Method | Path                                    | Auth          | Description |
| ------ | --------------------------------------- | ------------- | ----------- |
| `PUT`  | `/auth/bridges/:bridgeId/identity-key`  | Refresh token | Body `{ refreshToken, identityKey }`. Sets or replaces the identity key of a non-revoked bridge the account owns and returns its `BridgeSummary`; 404 otherwise. There is no way to clear a key. |
| `POST` | `/auth/device-keys`                     | Refresh token | Body `{ refreshToken, publicKey }`. Enrolls an app install's key, idempotent per account and key; returns `{ publicKey, createdAt }`. |
| `POST` | `/auth/device-keys/delete`              | Refresh token | Body `{ refreshToken, publicKey }`. Removes the key from this account only; succeeds when it is not enrolled. Apps call it at logout, before `/auth/logout`. |
| `GET`  | `/auth/device-keys`                     | Bearer        | `{ deviceKeys: [{ publicKey, createdAt }], legacyClientsRefused }`, oldest first. |

`legacyClientsRefused` tells bridges whether to refuse the unsigned handshake of apps that predate device keys. It is the user document's `legacyClientsRefused` when that is a boolean, otherwise the code default `LEGACY_CLIENTS_REFUSED_DEFAULT` (`false`). No endpoint writes it; set it by hand on a dev account to test the refusal path. `/auth/logout` and `/auth/revoke` leave device keys in place.

### Settings

Per-device application settings (currently notification toggles), keyed by a client-generated `deviceId` (UUIDv4) and always scoped to the authenticated user — a leaked `deviceId` cannot cross accounts. Settings are stored sparse and **resolved against server-side defaults on read**, so a device with no record (or one predating a newly added toggle) reads back a complete, all-enabled set with no migration.

| Method  | Path                       | Auth   | Description                                                                                                                                                     |
| ------- | -------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`   | `/auth/settings/:deviceId` | Bearer | Get the device's fully-resolved settings (defaults applied; returns 200 with defaults when nothing is stored)                                                  |
| `PATCH` | `/auth/settings/:deviceId` | Bearer | Merge-update settings. Body `{ notifications?: { aiInteraction?, sessionMessage?, connectionStatus?, systemUpdate? } }` — all toggles optional, at least one required |
| `DELETE` | `/auth/settings` | Bearer | Drop the stored overrides for **every** device on the account, returning them all to the server defaults. Idempotent — an account that stored nothing returns 200 |

`GET` and `PATCH` return the complete resolved shape:

```json
{
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "notifications": {
    "aiInteraction": true,
    "sessionMessage": true,
    "connectionStatus": true,
    "systemUpdate": true
  },
  "updatedAt": null
}
```

`updatedAt` is `null` until the device stores its first override, then an ISO 8601 timestamp. Missing or invalid bearer authentication returns 401. A malformed/non-v4 `deviceId`, an empty PATCH, unknown groups or toggles, and non-boolean toggle values return 400.

`DELETE` exists for account deletion and is account-wide rather than per-device: it removes the stored document for every device the account configured. It responds `{ "ok": true }` and removes those documents outright rather than rewriting them to all-true, so a subsequent `GET` for any of those devices reads back the defaults with `updatedAt` back to `null`. It never 404s: an absent document already resolves to the defaults, so an account that stored nothing reaches the same end state.

The account is taken from the verified access token, never from a caller-supplied id, so it can only ever clear the caller's own settings. Two accounts that share a `deviceId` hold separate documents, and one deleting its settings leaves the other's untouched.

`PATCH` and `DELETE` are each additionally limited to **30 writes per minute per account**, returning 429 beyond that. `deviceId` is client-generated, so each `PATCH` for an unseen device inserts a row; the limit bounds how fast one client can grow the collection. `DELETE` only ever shrinks it and carries the limit because it is still a mutation, not because it contributes to that growth. The counters are per route rather than pooled, so an account can spend 30 of each in the same minute rather than 30 across both. It is deliberately well above real use — a settings screen has four toggles — so normal clients never reach it. `GET` creates nothing and is not limited beyond the global allowance. This bounds growth rather than capping total devices: an earlier per-user cap was removed in `2e370cb` because the count-then-write pre-check it needed was a persistent source of races.

The allowance is keyed on the access token's `userId` claim rather than the token string, so refreshing does not hand out a new allowance. The signature is verified before that claim is trusted; a request whose token cannot be verified is keyed on the caller's address instead, so forged traffic carrying someone else's `userId` consumes only its own bucket and cannot deny a real account its writes.

Counters live in the process, so this is a bound on sustained abuse rather than a hard guarantee: multiple instances would each grant the full allowance, and the route's LRU holds 5000 keys, after which an evicted key starts a fresh window. That is adequate for the storage-growth concern it exists to address, but do not treat it as a correctness control.

### Feedback

Private feedback from the mobile app, one document per submission in the `feedback` collection.

| Method | Path        | Auth   | Description                                        |
| ------ | ----------- | ------ | -------------------------------------------------- |
| `POST` | `/feedback` | Bearer | Store one submission. Responds `201 { "ok": true }` |

```json
{
  "issues": ["connection_drops", "app_slow"],
  "message": "Optional free text",
  "source": "settings",
  "platform": "ios",
  "appVersion": "1.6.0"
}
```

`issues` is required but may be empty; its values are unique and drawn from `hard_to_navigate`, `connection_drops`, `notifications_missing` and `app_slow`. `message` is optional, trimmed, and 1–4000 characters after trimming; a whitespace-only message returns 400, so clients omit an empty one. An empty submission (no issues, no message) is valid. `source` is `automatic` or `settings`, `platform` is `ios` or `android`, and `appVersion` is 1–32 characters. Any other value for these fields returns 400, while unknown properties are ignored; missing or invalid bearer authentication returns 401.

The message may contain pasted code or secrets, so it is never logged. The account always comes from the verified access token. The route allows **10 submissions per hour per account** (429 beyond that), keyed exactly like the settings writes above, with the same in-process caveats.

[Account deletion](#account-deletion) removes the account's feedback.

### Issue reports

User-approved issue reports from the apps, one document per report in the `issueReports` collection, each mirrored
to a private GitHub repository for triage.

| Method | Path             | Auth   | Description                                                                          |
| ------ | ---------------- | ------ | ------------------------------------------------------------------------------------ |
| `POST` | `/issue-reports` | Bearer | Store and mirror one report. `201 { "ok": true, "duplicate": false }`, or `200 { "ok": true, "duplicate": true }` for a resend |

```json
{
  "submissionId": "todo_abc123",
  "title": "Session list stays empty",
  "description": "After reconnecting, the session list is empty.",
  "source": "agent",
  "platform": "macos",
  "contactAllowed": true,
  "versions": { "appVersion": "2.0.1", "os": "macOS 26.1", "bridgeVersion": "2.0.0", "harness": "codex", "harnessVersion": "0.9" },
  "excerpt": "Optional error excerpt"
}
```

`submissionId` (1–100), `title` (1–200) and `description` (1–8000) are trimmed. `source` is `settings` or `agent`;
`platform` is `ios`, `android`, `macos`, `windows` or `linux`. `versions` and `excerpt` (1–16000, not trimmed) are
present only when the user attached them; inside `versions`, `appVersion` and `os` are required. `contactEmail`
(optional, an email address) is what a user without an account address typed; it is stored only when `contactAllowed`
is true. A resend with a `submissionId` this account already used is acknowledged as a duplicate with no new document
or issue (unique index on `{ userId, submissionId }`). Limited to **10 reports per hour per account**, like
`/feedback`.

After the insert, the server opens an issue in `ISSUE_REPORTS_GITHUB_REPO` as a dedicated GitHub App
(`ISSUE_REPORTS_GITHUB_APP_ID`, `ISSUE_REPORTS_GITHUB_APP_PRIVATE_KEY`, `ISSUE_REPORTS_GITHUB_INSTALLATION_ID`; all
required) with labels `needs-triage`, `source:<source>`, `platform:<platform>`. The issue carries the report id and the
submitted fields, never the account id, the account's email or `contactEmail`. A failed mirror leaves the report with
`githubIssueNumber: null` for the sweep, which runs at server start and then every 10 minutes. The request and the sweep
share one lease (`mirrorClaimedUntil`), so two instances never open the same issue. If GitHub creates the issue but
storing its number fails, a later sweep opens a second one; that is accepted. The description, excerpt and
`contactEmail` are never logged.

The MongoDB documents are the only link from an account to its GitHub issues, so
[account deletion](#account-deletion) saves the report ids and issue numbers before it deletes the documents.

### Server failures

| Method | Path                    | Auth   | Description |
| ------ | ----------------------- | ------ | ----------- |
| `GET`  | `/auth/server-failures` | Bearer | `{ "failures": [{ "day", "route", "status", "errorType", "count" }] }`, newest day first. `403` unless the account is in `SERVER_FAILURES_READER_USER_IDS` |
| `GET`  | `/auth/account-deletions/open` | Bearer | `{ "open", "database", "githubCopies", "statistics", "pushIds", "oldestOpenDays" }`: how many [account deletions](#account-deletions) still have a part to do. Counts only. Same readers |
| `GET`  | `/auth/sign-in-steps` | Bearer | `{ "steps": [{ "day", "step", "provider", "origin", "account", "count" }] }`, newest day first. Same readers as `/auth/server-failures` |

Every answer of 500 or above adds one to a counter per UTC day, route template, status and error type in the
`serverFailures` collection. Nothing else is stored: no account, address, text or message. `errorType` is the name of
one of our own error classes, otherwise `unknown`. Six failures that no answer shows are counted the same way, with
status 500 and one of these names as `route`: `background soniox-cleanup` (Soniox kept a file or job we tried to
delete), `background issue-report-mirror` (a stored report did not reach GitHub, the sweep tries again),
`background transcription-usage-write` (a transcription was not added to the daily usage),
`background relay-connection-close` (the relay was not reached to close an account's connections),
`background account-deletion` (a pass of an account deletion stopped, the sweep tries again) and
`background push-id-deletion` (Firebase did not confirm a deleted push id, tried again every hour). MongoDB deletes a
counter 30 days after its day.

### Account deletions

The apps delete an account in two steps: one of three proofs gives a deletion pass, and the pass deletes the account.
Every route needs the access token of the account. `GET /auth/me` answers `"accountDeletion": true`, so an app can tell
that these routes exist.

| Method | Path | Body | Success |
|--------|------|------|---------|
| `POST` | `/auth/account-deletion/browser` | `{ "clientType", "device"? }`, with a new `X-Sesori-Session-Token` | `{ "authUrl", "expiresIn" }` |
| `GET`  | `/auth/account-deletion/browser/status` | same `X-Sesori-Session-Token` | Long poll: `{ "status": "pending" \| "complete" \| "different_account" \| "denied" \| "expired" \| "error" }`; `complete` carries `deletionPass` and `expiresIn` |
| `POST` | `/auth/account-deletion/apple` | `{ "idToken", "nonce", "authorizationCode"? }` from the system sheet | `{ "deletionPass", "expiresIn" }` |
| `POST` | `/auth/account-deletion/password` | `{ "password" }`, at most 5 a minute per account | `{ "deletionPass", "expiresIn" }` |
| `POST` | `/auth/account-deletion` | `{ "deletionPass" }` | `{ "status": "deleted", "appleAccess": "removed" \| "not_removed" \| "not_applicable" }` |

- **Refusals:** `409 browser_proof_unavailable` (an email account), `409 different_account`, `403 proof_rejected` and
  `403 deletion_pass_invalid`. `401` only ever means the access token.
- **The pass** is valid for 10 minutes, for this account and only for its deletion. No proof creates an account or issues
  tokens. Proofs and passes live in process memory, so a restart means proving again.
- **In the browser** the provider returns to the same callback address as for a sign-in, and the state tells the two
  apart. The pass is issued once the button on that page was pressed, and only the app that polls gets it.
- **Repeating the last call is safe:** a recorded deletion answers `200` again. A `5xx` means nothing was recorded, and
  the same pass can be sent again.
- **Apple:** the refresh token behind the proof is revoked once the deletion is recorded, and never stored. If Apple
  doesn't answer, the account is deleted all the same and `appleAccess` says `not_removed`.

`AccountDeletionService` then deletes the account in passes that can run twice:

1. It records the request in `accountDeletions`, with the statistics keys derived from the account id. If this fails,
   nothing was deleted.
2. It ends the sign-ins: refresh tokens become invalid, the sign-in methods are deleted and the relay closes the
   account's connections.
3. It saves the ids of the issue reports, sent emails and push installations in the record, deletes the push
   installations at Firebase, then the account's documents in every collection, the `users` document last.
4. A second pass 35 minutes later removes what was written in between. An access token is valid for 15 minutes, and a
   voice session started with it saves its usage up to 15 minutes later.

A push id leaves the record once Firebase confirmed it is gone. Firebase may also answer "not found" to a caller without
the permission, so that answer counts only when Firebase confirmed at least one other id of the account. Until then the
server logs a warning, tries again every hour, and the request stays open. The service account in `FCM_SA_JSON` needs the
permission `firebaseinstallations.instances.delete`. At startup the server logs `May delete push ids: yes`, `no` or
`unknown` (it couldn't ask Google).

A sweep at startup and every 5 minutes continues what stopped and runs the second passes. `src/types/account-data.ts`
says for every collection whether it holds account data and in which order they are deleted; a new collection doesn't
compile until it is listed there.

Two parts lie outside the database and are finished by an operator: the GitHub copies of the issue reports, and the
analytics warehouse. Both commands run in the production environment:

```bash
npm run account-deletions -- list
npm run account-deletions -- done <request id> github_copies
npm run account-deletions -- done <request id> statistics
npm run account-deletions -- done <request id> push_ids
```

- **GitHub copies:** delete the listed issue numbers, then search the reports repository for every listed report id.
- **Statistics:** hand over the saved keys by running
  [`suppress-product-analytics-export`](#permanent-product-analytics-suppression) with `{"requestId":"<request id>"}` and
  no `userId`, then run the analytics platform's privacy deletion for that request id.
- **Push ids:** the server does this part itself. Mark it only if a request keeps its `openPushIds`, and only after
  checking that the service account has the permission above. Firebase then really has none of the ids left.

A part can be marked as done once the second pass is through. With the last one the record drops the account id and all
keys. It keeps the request id and dates, and MongoDB deletes it 365 days later.

### Notifications

Push notifications are forwarded to Firebase Cloud Messaging. Every notification carries a `category`, and the server **drops it per device** when that device has switched the matching toggle off in `/auth/settings/:deviceId`.

| Wire category      | Settings toggle    | Origin                                        |
| ------------------ | ------------------ | --------------------------------------------- |
| `ai_interaction`   | `aiInteraction`    | Bridge, via `POST /notifications/send`        |
| `session_message`  | `sessionMessage`   | Bridge, via `POST /notifications/send`        |
| `system_update`    | `systemUpdate`     | Bridge, plus activation reminders             |
| `connection_status`| `connectionStatus` | Server, on bridge connect/disconnect          |

`connection_status` is server-originated and is rejected on `POST /notifications/send`. Its pushes name the bridge
("<name> is online" / "<name> went offline"). They share the FCM collapse key `connection_status`, because FCM stores at
most four distinct collapse keys per offline device and drops the rest arbitrarily, while the Android `tag` and the APNs
`apns-collapse-id` are `connection_status:<bridgeId>`, so one computer's push never replaces another's in the tray.
`POST /notifications/send` accepts an optional `data.bridgeId` (a `br_` id) for every client-sendable category and
forwards it in the FCM data. `data.inboxItemId`, `data.inboxItemKind` and `data.profileId` name the question page or
To-do a push is about and are forwarded the same way. macOS bridges may attach an
advisory connection-notification policy: detected full wakes use a short online settlement delay, DarkWake-only socket
episodes suppress connection pushes, and missing/failed detection retains the conservative two-minute debounce. An online push is only sent to answer an earlier offline push, so a
restart inside the two-minute offline debounce is silent. A
socket established while normally awake remains eligible for the two-minute offline debounce if it disconnects during
sleep suppression; same-socket full wake also promotes a DarkWake socket. Policy and per-socket observation state are in memory only;
no database fields are added. A mobile surface that restores the exact E2E connection may exclude only its own device
ID from that pending online push. Other notification categories never accept or apply this exclusion.

| Method   | Path                            | Auth   | Description                                                                                     |
| -------- | ------------------------------- | ------ | ----------------------------------------------------------------------------------------------- |
| `POST`   | `/notifications/register-token`  | Bearer | Register a push address. Body `{ token, platform, deviceId? }` or `{ fid, platform, deviceId? }` |
| `DELETE` | `/notifications/tokens/:token`   | Bearer | Unregister an FCM token                                                                          |
| `DELETE` | `/notifications/fids/:fid`       | Bearer | Unregister a Firebase Installation ID                                                            |
| `POST`   | `/notifications/send`            | Bearer | Forward a notification to the user's opted-in devices. Body `{ category, title, body, collapseKey, data? }` |
| `POST`   | `/notifications/dismiss`         | Bearer | Take a Sesori notification back on all of the user's devices with a silent push. Body `{ collapseKey }`, the one it was sent with. The key is unique per announcement, not per item, so this takes back exactly that announcement |

**Firebase Installation IDs.** `firebase_messaging` 17 deprecates `getToken` in favour of `register()`. `register()` itself returns nothing; the app receives a Firebase Installation ID (FID) through `onRegistered` and registers that value here instead of an FCM registration token. `register-token` takes exactly one of `token` or `fid`, each a non-empty string; sending both or neither is a 400 `{ "error": "bad_request" }`. Omit the field you do not send — `null` is a 400, as it already is for `deviceId`. Released apps keep sending `token`, and that path is unchanged. Each `deviceTokens` row records its `kind` (`token` or `fid`), and sends use an FCM `fid` message for FID rows and a `token` message for the rest, in the same `sendEach` batch. When FCM reports a FID as `messaging/installation-id-not-registered`, its row is deleted, just as a dead token is.

Registering a FID with a `deviceId` deletes this user's token rows for that `deviceId`, and also this user's token rows that have no `deviceId` at all, so a device that moves to FIDs gets each push once rather than once per address. Apps before v1.8.0 never sent a `deviceId`, so the token row a device registered before upgrading can only be matched this way. The cost is accepted: another not-yet-updated pre-1.8.0 device of the same user also loses its row, and gets no push until it next registers its token (on its next signed-in launch or token refresh); each FID registration from an updated device repeats this. A pre-1.8.0 install that is never opened again never re-registers, so it stays silent permanently. This is the same live-token deletion that the **Known gap while `deviceId` is still optional** section below weighs, applied automatically and scoped to one user; that section's advice to prefer attrition covers deleting every user's `deviceId: null` rows at once, not this rule. A FID registered without a `deviceId` is still accepted but deletes nothing, because the server cannot tell which rows are its own. FID rows, token rows with a different `deviceId`, and other users' rows are never touched. `DELETE /notifications/fids/:fid` removes only the caller's FID row with that value and returns `{ ok: true }` whether or not one existed, like the token route. Rows from before FID support are backfilled to `kind: "token"` at startup.

Filtering is applied to every producer, since they all funnel through `NotificationService.sendToUser` — including activation reminders, which a user can silence via the `systemUpdate` toggle.

**`deviceId` rollout.** `deviceId` on `register-token` is the join key between a push token and its settings document, and it is optional while clients roll it out. A token registered without one cannot be matched to a stored preference, so it **keeps delivering unfiltered** rather than going silent. Per-device filtering only takes full effect once clients send `deviceId`; until then those devices behave exactly as before. A token that changes owner has its `deviceId` cleared, so a recycled token is never filtered against the previous account's settings.

`/notifications/register-token` is not a new endpoint — every shipped client already calls it on sign-in and on FCM token refresh, currently sending only `{ token, platform }`. That is why `deviceId` starts optional: requiring it before clients send it would return 400 on every registration and leave those users with **no push notifications at all**, which is worse than leaving them unfiltered.

Sequence the cutover with `AUTH_REQUIRE_DEVICE_ID_IN_TOKEN_REGISTRATION`:

1. **Deploy this version** with the flag unset. The server stores `deviceId` when a client sends one and filters only those devices.
2. **Ship the client** that includes its existing `deviceId` in the `register-token` body, and wait for the install base to roll over. Tokens still arriving without one remain unfiltered in the meantime.
3. **Flip the flag to `true`.** Registrations without a `deviceId` are then rejected with 400, so every push token is filterable.

Do not flip it before step 2 completes. Registration failures do not degrade filtering — they remove the client from push entirely until it updates, because the token never reaches the server. Flipping back to unset restores the previous behaviour immediately; no data migration is involved either way.

**Known gap while `deviceId` is still optional.** `deviceTokens` is unique on `token`, not on `deviceId`, so one device can hold more than one row. When FCM rotates a token the client registers the new one, and the previous row survives until FCM reports it unregistered on a later send. A row registered before the client sent `deviceId` therefore still has `deviceId: null`, fails open, and can deliver a category that device has switched off. It resolves itself once the stale token is cleaned up, but it is a real window in which an opt-out is not honoured.

Step 3 stops new rows from being created without a `deviceId`; it does **not** retroactively fix rows that already have `deviceId: null`. Those keep failing open until FCM disowns them.

If you need the gap closed immediately rather than by attrition, delete the remaining `deviceId: null` rows after step 3. Deleting a row that is still a live token does remove push for that install until it registers again, so the cost depends on what triggers re-registration:

- **App start.** The client registers on launch for a signed-in user, so a device that is opened again recovers on that launch. This is the normal case and bounds the outage to the user's next session.
- **Sign-in or FCM token refresh.** Also triggers registration, but neither is time-bounded on its own.

A device whose app is never opened again does not self-heal, and the loss there is real rather than theoretical: its token is live and still receiving push today, precisely because an unmatched token fails open. Deleting that row stops notifications the device would otherwise have kept getting, permanently until the app is next opened.

So the choice is between leaving a filtering gap open while it drains by attrition, and closing it immediately at the cost of silencing installs that are still reachable but no longer launched. Run the deletion only where recovering registrations can be observed, and prefer attrition when that recovery cannot be confirmed.

### Realtime voice

Realtime transcription defaults to enabled when `SONIOX_API_KEY` is configured
and `REALTIME_TRANSCRIPTION_ENABLED` is omitted. A deployment without the key
defaults to disabled, and an explicit `false`/`0` disables the route even when a
key is present. The current mobile app does not consume this endpoint, so its
voice traffic remains on `POST /voice/transcribe`. Public
`GET /voice/capabilities` is always available, requires no token, and carries no
account or provider data:

```json
{"realtime":{"enabled":false,"protocolVersions":[1]}}
```

| Method | Path                   | Auth                        | Description                                                                                                       |
| ------ | ---------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/voice/capabilities`  | No                          | Capability discovery. Always registered, exempt from the global rate limit. `enabled` mirrors `REALTIME_TRANSCRIPTION_ENABLED`; `protocolVersions` is always `[1]`. |
| `GET`  | `/voice/realtime`      | Bearer (upgrade header)     | WebSocket upgrade for protocol v1 streaming. Only registered when `REALTIME_TRANSCRIPTION_ENABLED` is true; otherwise upgrades receive HTTP 404. |

Clients connect with the standard `Authorization: Bearer <access-token>` upgrade
header; tokens are never accepted in the URL or in frames. Authentication is
fixed at upgrade time, and a live socket is not closed merely because its access
token later expires. Every reconnect requires a fresh valid access token.

Protocol v1 accepts one strict JSON `start` control as the first frame, then
bounded PCM16 binary audio frames, followed by strict `finish` or `cancel`
controls. Binary frames before `ready`, after finish, empty, odd-sized, or over
65,536 bytes are rejected as protocol errors. `finish` asks the provider to
finalize and keeps the socket open until a single `complete` or `error` terminal
event closes it.

#### Session length

One session is capped at `min(REALTIME_SESSION_MAX_SECONDS, remaining daily
quota)` seconds of accepted audio, not at a flat 900. Both halves matter:

- The **configured ceiling** defaults to 900 seconds and is the maximum the
  variable itself accepts, so 900 is the upper bound rather than the value.
- The **remaining daily quota** is `DAILY_TRANSCRIPTION_LIMIT_SECONDS` minus
  seconds already used today. When it is zero the session is refused at
  admission with `quota_exhausted` **before** any provider connection is opened,
  so an exhausted quota costs nothing at the provider.

The effective cap is reported to the client as `maxSessionSeconds` on `ready`,
and both `ready` and `complete` carry `dailySecondsRemaining`. `ready` reports
the remaining quota observed at admission; `complete` reports it after this
session's usage has been written. Reaching the cap ends the session with a
`complete` whose `reason` says which limit bound it.

#### Server events

| Event        | Payload                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------- |
| `ready`      | `{ type, protocolVersion: 1, maxSessionSeconds, dailySecondsRemaining }` — provider is connected and audio may start |
| `transcript` | `{ type, confirmedDelta, provisional }` — at least one is non-empty; each at most 32,768 characters |
| `complete`   | `{ type, reason, dailySecondsRemaining }` — terminal, closes with 1000                        |
| `error`      | `{ type, code, retryable }` — terminal, close code per the table below                        |

`complete.reason` is one of:

| Reason          | Meaning                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------ |
| `finished`      | The client sent `finish` and the provider finalized normally                                    |
| `session_limit` | The session reached `REALTIME_SESSION_MAX_SECONDS`, which was the binding limit at admission     |
| `quota_limit`   | The session reached the remaining daily quota, which was the binding limit at admission          |

#### Error codes

Every `error` event carries a `retryable` boolean, enforced against this table by
the response schema, so a client may trust the flag rather than switch on the
code. The close code follows deterministically from the error code.

| Code                   | Retryable | Close | Raised when                                                                                       |
| ---------------------- | --------- | ----- | --------------------------------------------------------------------------------------------------- |
| `invalid_message`      | no        | 1008  | A text frame is not a valid `start`/`finish`/`cancel`, exceeds the text frame cap, or arrives while `start` is still resolving |
| `unsupported_protocol` | no        | 1008  | A `start` frame names a `protocolVersion` other than `1`                                            |
| `invalid_audio`        | no        | 1008  | A binary frame arrives before `start` resolves, is empty, is odd-sized, exceeds 65,536 bytes, arrives after `finish`, or runs further ahead of real time than the pace budget allows |
| `quota_exhausted`      | no        | 1008  | The daily quota is already spent at admission; no provider connection is attempted                  |
| `provider_rejected`    | no        | 1011  | The provider rejected our credentials or configuration                                              |
| `audio_timeout`        | yes       | 1011  | No accepted audio frame within `REALTIME_FIRST_AUDIO_TIMEOUT_MS` of `ready` or of the previous accepted frame |
| `provider_timeout`     | yes       | 1011  | The provider exceeded `REALTIME_CONNECT_TIMEOUT_MS` or `REALTIME_FINISH_TIMEOUT_MS`                 |
| `internal_error`       | yes       | 1011  | A server-side fault, including provider output that fails our validation boundary                   |
| `start_timeout`        | yes       | 1013  | No `start` frame within `REALTIME_FIRST_FRAME_TIMEOUT_MS` of the upgrade                             |
| `provider_capacity`    | yes       | 1013  | A concurrency ceiling was hit, or the provider reported capacity exhaustion                          |
| `provider_unavailable` | yes       | 1013  | The provider connection failed or dropped for an unclassified reason                                 |
| `slow_client`          | yes       | 1013  | Outbound buffering exceeded `REALTIME_OUTBOUND_BUFFER_MAX_BYTES`                                      |
| `service_restarting`   | yes       | 1013  | The server is shutting down; see the shutdown section                                                |

Close codes are `1008` (policy violation — the client sent something invalid or
exceeded a quota), `1011` (internal error — the failure was ours or the
provider's), and `1013` (try again later — transient, and the only group worth
an automatic reconnect). A non-retryable code will fail the same way on
reconnect; fix the request or wait for the quota to reset instead.

A client implementing against this contract should switch on `retryable`, back
off before reconnecting on `1013`, and treat any unknown future code as
non-retryable.

Realtime upgrade admission has two process-local limits: a pre-auth default of
120 upgrades per minute for the process, and a fixed post-auth limit of 12
starts per verified user per minute. Forwarding headers, `trustProxy`, and
socket IP do not affect either realtime limiter; authentication and rate keys
come only from the verified bearer token after the pre-auth gate. Realtime
active sessions, first-frame/first-audio timers, and shutdown drains are also
process-local. Keep auth single-instance while realtime is enabled unless these
limits and session drains are moved to shared infrastructure.

Rate limits bound how often a session may be *started*, not how many may be held
at once, so admission also enforces concurrency ceilings
(`REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER`, `REALTIME_MAX_CONCURRENT_SESSIONS`)
before it reads the daily budget. Both are counted synchronously, including
sessions still resolving `start`, and a session over either ceiling is refused
with a retryable `provider_capacity`. The daily budget is read but never
reserved, so concurrent sessions still each observe the same remaining seconds:
a user can overshoot the daily limit by at most
`REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER × REALTIME_SESSION_MAX_SECONDS`
before the terminal usage writes land. That overshoot is bounded and accepted;
closing it fully requires reserving budget at admission and reconciling at
terminal, which changes daily-usage accounting and its crash semantics.

Two per-session limits bound what one admitted session can hold. The audio
deadline (`REALTIME_FIRST_AUDIO_TIMEOUT_MS`) is armed when the provider becomes
ready and rearmed on every accepted frame, so a session that goes silent ends
with `audio_timeout` instead of pinning both sockets until the wall-clock cap.
Inbound audio is additionally paced: accepted bytes must stay within
`elapsed session seconds + REALTIME_AUDIO_PACE_BURST_SECONDS` of audio, and a
client beyond that is terminated with `invalid_audio`. The frame that crosses
the cumulative session cap is truncated to the bytes that still fit and the
session completes on `session_limit`/`quota_limit`; pacing measures that
accepted prefix, so a client's ordinary final frame is not refused as a protocol
error for overshooting a limit the server was about to enforce anyway. Live
capture produces one
second of audio per elapsed second, so a client that buffers during a network
stall stays within budget — the stall advances the elapsed clock by the same
amount it buffered. Without pacing the cumulative session cap alone allows an
entire session of audio to be delivered as fast as the client uplink permits,
which queues on this process's heap once the provider applies backpressure.

## Environment variables

Managed via the SOPS-encrypted `env/app/prod.env`. See `.sops.yaml` for key configuration.

The deployed image decrypts `env/app/prod.env` itself at startup (`src/lib/encrypted-env.ts`, opted in by
`ENV DECRYPT_ENV_FILE` in the Dockerfile), so a new key ships with the code: set it with `sops set` (or
`npm run env:edit`) in the same PR, and add nothing in DigitalOcean.

- **Deploys:** the image carries the encrypted file and a pinned `sops`. DigitalOcean App Platform holds one secret,
  `SOPS_AGE_KEY`: the private key of the "DigitalOcean deploy" recipient in `.sops.yaml`, used for nothing else.
  Without it, startup fails. Variables already set by the platform win over the file.
- **Locally:** `npm run dev`, `npm start` and the tests never decrypt anything. Only `npm run start:prod` loads the
  production env, with your own age key file.
- After adding or removing a recipient in `.sops.yaml`, run `npm run env:update-keys` and commit the env file.

| Variable                       | Description                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                         | Server port (default: 3001)                                                                                                                                                                 |
| `MONGODB_URI`                  | MongoDB connection string                                                                                                                                                                   |
| `JWT_PRIVATE_KEY`              | RS256 private key (PEM string, `\n`-escaped)                                                                                                                                                |
| `JWT_PUBLIC_KEY`               | RS256 public key (PEM string, `\n`-escaped)                                                                                                                                                 |
| `GITHUB_CLIENT_ID`             | GitHub OAuth app client ID                                                                                                                                                                  |
| `GITHUB_CLIENT_SECRET`         | GitHub OAuth app client secret                                                                                                                                                              |
| `GOOGLE_CLIENT_ID`             | Google OAuth app client ID                                                                                                                                                                  |
| `GOOGLE_CLIENT_SECRET`         | Google OAuth app client secret                                                                                                                                                              |
| `APPLE_CLIENT_ID`              | Apple Services ID client ID (web OAuth)                                                                                                                                                     |
| `APPLE_IOS_CLIENT_ID`          | Apple iOS bundle ID (native sign-in)                                                                                                                                                        |
| `APPLE_TEAM_ID`                | Apple Developer Team ID                                                                                                                                                                     |
| `APPLE_KEY_ID`                 | Apple Sign in with Apple key ID                                                                                                                                                             |
| `APPLE_PRIVATE_KEY`            | Apple `.p8` private key (PEM string, `\n`-escaped)                                                                                                                                          |
| `RELAY_URL`                    | Required. Relay server WebSocket URL (`wss://…`). The server's own calls go to the same host over HTTPS. |
| `GIT_COMMIT_SHA`               | Optional fallback for the commit reported by `GET /version`, used only when the image carries none (a build context without `.git`). Docker builds from a git checkout, including DigitalOcean App Platform deploys, need nothing set. Any value that is not a hex commit id is ignored; it never fails startup. |
| `AUTH_BASE_URL`                | Public base URL of this service. Used to build the OAuth `redirect_uri` for the pending-confirmation flow. Must match each provider's registered URI. Defaults to `https://api.sesori.com`. |
| `PENDING_AUTH_MAX_SESSIONS`    | Max concurrent pending OAuth sessions in-memory. Default `10000` (~10 MB).                                                                                                                  |
| `PENDING_AUTH_POLL_TIMEOUT_MS` | Max long-poll duration on `/auth/session/status`. Default `30000`.                                                                                                                          |
| `RELAY_WEBHOOK_SECRET`         | Required. Secret shared with the relay. It authenticates the relay on our `/internal/*` endpoints and our calls to the relay's. |
| `RESEND_API_KEY`               | Required. Resend API key for transactional email (`POST /desktop-link/email`). |
| `TRANSACTIONAL_EMAIL_FROM`     | Required. From address for transactional email, as `address` or `Name <address>`, on a domain verified in the same Resend account. |
| `ASYNC_TRANSCRIPTION_PROVIDER` | Async transcription provider: `openai` (default) or `soniox`. Selected once at startup; a failed request is never retried against the other provider. |
| `SONIOX_API_KEY`               | Soniox API key. Required when `ASYNC_TRANSCRIPTION_PROVIDER=soniox` **or** when `REALTIME_TRANSCRIPTION_ENABLED` is true — realtime always runs on Soniox, so enabling it on the default OpenAI async provider still requires this key or startup fails. Keep it in the encrypted env only. |
| `SONIOX_REGION`                | Soniox project region: `us` or `eu`. Must match the API key's project region. Default `us`. |
| `OMNIO_ALLOWED_EMAILS`         | **Required.** Comma list of accounts allowed to use the Omnio voice test routes: account emails, matched case-insensitively, or `github:<id>` with a GitHub account's numeric user id (for accounts without a public email). Any other entry fails startup, blank ones included. Exactly empty means nobody. |
| `SERVER_FAILURES_READER_USER_IDS` | **Required.** Comma list of the user ids allowed to read `GET /auth/server-failures`. Missing, empty or not a user id fails startup. |
| `OMNIO_VOICE`                  | Soniox voice id for Omnio, from `GET /v1/interaction-models`. Default `Emma`. The Omnio routes need `SONIOX_API_KEY` and `SONIOX_REGION=us`. |
| `OPENAI_VOICE_SUMMARY_MODEL`   | OpenAI model for `POST /sessions/voice-summary`. Default `gpt-6-luna`. |
| `SONIOX_ASYNC_MODEL`           | Soniox async model. Default `stt-async-v6`. |
| `SONIOX_ASYNC_TIMEOUT_MS`      | Budget covering upload, processing, and transcript fetch. Default `100000` (range 1,000-110,000). |
| `SONIOX_CLEANUP_TIMEOUT_MS`    | Independent budget for deleting provider-side audio. Default `10000` (range 1,000-30,000). |
| `SONIOX_REALTIME_MODEL`        | Soniox realtime model. Default `stt-rt-v6`. |
| `SONIOX_BASE_DOMAIN`           | **Not a setting.** Declared in the schema only so that setting it *fails startup* with `SONIOX_BASE_DOMAIN is forbidden`. The Soniox SDK reads this variable itself and it outranks `SONIOX_REGION` when deriving the default host of every Soniox service, so honouring it would silently move any endpoint we have not pinned. Leave it unset. See "Soniox endpoint pinning" below. |
| `REALTIME_TRANSCRIPTION_ENABLED` | Enables the additive `/voice/realtime` WebSocket route. When omitted, defaults to `true` if `SONIOX_API_KEY` is present and `false` otherwise. Explicit `false`/`0` disables it even with a key; explicit `true`/`1` without a key fails startup. Disabled deployments still expose protocol 1 capability discovery. Any other value — including an empty string, `TRUE`, or `yes` — fails startup. |
| `REALTIME_CONNECT_TIMEOUT_MS`  | Soniox realtime connect timeout. Default `10000` (range 1,000-30,000). |
| `REALTIME_FINISH_TIMEOUT_MS`   | Provider finalization timeout after client finish/session cap. Default `10000` (range 1,000-30,000). |
| `REALTIME_DISPOSE_TIMEOUT_MS`  | Realtime service shutdown drain timeout. Default `15000` (range 1,000-20,000). |
| `REALTIME_SESSION_MAX_SECONDS` | Maximum accepted audio duration per realtime session. Default `900` (range 1-900). |
| `REALTIME_FIRST_FRAME_TIMEOUT_MS` | Deadline for the first WebSocket `start` frame. Default `5000` (range 1,000-15,000). |
| `REALTIME_FIRST_AUDIO_TIMEOUT_MS` | Deadline for first audio after provider ready. Default `5000` (range 1,000-15,000). |
| `REALTIME_OUTBOUND_BUFFER_MAX_BYTES` | Slow-client outbound buffer threshold. Default `1048576` (range 65,536-8,388,608). |
| `REALTIME_UPGRADE_MAX_PER_MINUTE` | Process-wide pre-auth realtime upgrade allowance. Default `120` (range 12-1000). |
| `REALTIME_MAX_CONCURRENT_SESSIONS_PER_USER` | Concurrent realtime sessions one user may hold in this process, counting sessions still resolving `start`. Default `3` (range 1-50). Exceeding it is refused with `provider_capacity`. Must not exceed `REALTIME_MAX_CONCURRENT_SESSIONS`. |
| `REALTIME_MAX_CONCURRENT_SESSIONS` | Concurrent realtime sessions this process will hold across all users. Default `200` (range 1-10,000). Each session holds a client socket, a provider socket, and timers. |
| `REALTIME_AUDIO_PACE_BURST_SECONDS` | How many seconds of audio a client may deliver ahead of real time before the session is terminated with `invalid_audio`. Default `5` (range 1-60). |
| `CLIENT_IP_SOURCE`             | Source used for per-client rate-limit keys. `socket` (default) ignores proxy headers; `cloudflare` uses `CF-Connecting-IP` only when syntactically valid.                                  |
| `CLOUDFLARE_INGRESS_CIDRS`     | Optional comma-separated Cloudflare ingress CIDRs/IPs. In `cloudflare` mode, `CF-Connecting-IP` is honored only when the socket peer matches this list; otherwise the socket IP is used.       |
| `AUTH_DEV_BYPASS_ENABLED`      | **Local development only — disables JWT verification on every authenticated route.** Default `false`. Accepted values: `false`, `0`, `true`, `1`. Startup fails unless `NODE_ENV=development`. See "Development auth bypass" below. |
| `PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY` | Canonical base64 for at least 32 random bytes. The web/export/suppression runtimes must use the same long-lived key to derive stable HMAC user keys. The web server also derives from it, with a label of its own, the account reference that OpenAI and Soniox get instead of the account id. |
| `AUTH_REQUIRE_DEVICE_ID_IN_TOKEN_REGISTRATION` | Transition gate for per-device notification filtering. When `true`, `POST /notifications/register-token` rejects a body without `deviceId` (400). Default `false`. Flip only after clients send `deviceId`; doing so earlier drops those clients from push entirely. See the Notifications section. |
| `ACTIVATION_REMINDERS_ENABLED` | Master switch for activation reminder polling. Default `false`. Enable on only one server instance until distributed leasing exists.                                                         |
| `ACTIVATION_SWEEP_INTERVAL_MS` | Reminder polling interval in milliseconds. Default `900000` (15 minutes).                                                                                                                    |
| `ACTIVATION_BRIDGE_REMINDER_1_DELAY_MS` | Delay from the bridge reminder baseline to the first bridge reminder. Default `7200000` (2 hours).                                                                                           |
| `ACTIVATION_BRIDGE_REMINDER_2_DELAY_MS` | Delay from the bridge reminder baseline to the second bridge reminder. Default `86400000` (24 hours).                                                                                        |
| `ACTIVATION_SESSION_REMINDER_DELAY_MS` | Delay from the session reminder baseline to the first-session reminder. Default `86400000` (24 hours).                                                                                       |
| `ACTIVATION_SWEEP_BATCH_LIMIT` | Maximum candidates queried per reminder kind per sweep. Default `100`; delivery is sequential, so raise only after measuring FCM latency.                                                    |

Relay reports to `POST /internal/bridge-status` must include the registered `bridgeId`; missing or malformed IDs are rejected with `400`.

### Client IP source and rate limiting

Global rate limiting keys clients by the socket peer by default. This preserves
the historical behavior and ignores all proxy-supplied headers.

Set `CLIENT_IP_SOURCE=cloudflare` only when the service is reached through
Cloudflare. In that mode, the limiter reads `CF-Connecting-IP` as the client IP
when it is exactly one valid IPv4 or IPv6 address. Missing, empty, malformed, or
comma-separated values fall back to the socket address. The server does not set
Fastify's global `trustProxy`; `X-Forwarded-For`, `request.host`,
`request.hostname`, `request.protocol`, and `request.ips` keep their normal
socket-derived behavior.

> **Warning:** Enabling `cloudflare` mode without restricting origin ingress to
> Cloudflare (firewall or `CLOUDFLARE_INGRESS_CIDRS`) makes rate limiting
> *weaker* than leaving it on `socket`, because a direct-to-origin attacker can
> forge the header for unlimited fresh buckets.

For defense in depth, set `CLOUDFLARE_INGRESS_CIDRS` to the current Cloudflare
ingress CIDR list, published at <https://www.cloudflare.com/ips/>. When
configured, `CF-Connecting-IP` is honored only if the socket peer matches one of
those ranges; direct-origin traffic falls back to the unspoofable socket
address. Cloudflare changes these ranges occasionally, so treat the value as
operational config to re-check rather than a constant.

`/health`, `/version` and `POST /internal/bridge-status` are exempt from the global limiter.
A throttled liveness probe can get a container restart-looped, and the relay
reports every bridge connect/disconnect from a single source IP, so a reconnect
storm would otherwise exceed the limit and stall bridge status updates.
`/internal/bridge-status` remains authenticated by `RELAY_WEBHOOK_SECRET`.

The loopback exemption (`127.0.0.1`, `::1`) is evaluated against the socket
address, never the resolved client IP, so it cannot be claimed by sending
`CF-Connecting-IP: 127.0.0.1`.

Post-deploy verification: send repeated requests through Cloudflare from two
different client networks and confirm they receive independent rate-limit
budgets, then send a direct-origin request with a forged `CF-Connecting-IP` and
confirm it shares the socket-IP budget rather than the forged header value.

### Development auth bypass

> **Warning:** `AUTH_DEV_BYPASS_ENABLED=true` turns off authentication for the
> entire service. Every route that normally requires a bearer token skips JWT
> verification and runs as one fixed local user, across bridges, voice,
> sessions, settings, analytics and `/auth/me`. It is not a debug log level or a
> verbosity switch. Never set it on a deployed instance.

The bypass is an explicitly injected, default-off option on
`createAuthMiddleware`. The middleware itself reads no environment variable, so
the only way to enable it is to set `AUTH_DEV_BYPASS_ENABLED` **and** run with
`NODE_ENV=development`; the server refuses to start otherwise. The match on
`NODE_ENV` is exact — `Development`, `dev` and `staging` will not enable it.

Earlier revisions of this service bypassed authentication whenever
`NODE_ENV=development` was present, with no second flag and no startup
validation. Any process that happened to carry that value served every
unauthenticated request as a hardcoded user. If you operate a deployment that
predates this change, audit `NODE_ENV` in its environment before assuming it was
unaffected.

Activation reminder timers and single-flight state are process-local. Keep `ACTIVATION_REMINDERS_ENABLED=false` on every instance except the single designated sender; multiple enabled instances can duplicate notifications.

## Graceful shutdown

`SIGTERM` and `SIGINT` run one ordered shutdown: release long-poll waiters, tell
realtime to stop admitting, drain in-flight background work, close the HTTP
server, then close MongoDB. Callers that cannot be answered truthfully in that
window are refused rather than guessed at — `/auth/session/status` and
`/auth/app-clients/status?wait=true` return `503 service_restarting`, and
authenticated realtime sockets, including those waiting for their first frame,
receive a `service_restarting` error frame and close 1013.

**The deployment platform must allow at least 25 seconds of SIGTERM grace.** The
process enforces its own 22-second hard deadline (`SHUTDOWN_HARD_DEADLINE_MS` in
`src/shutdown.ts`), which is the only mechanism that reports "could not stop
cleanly" — it exits 1 when the ordered shutdown does not finish in time. A grace
period shorter than 22 seconds makes that deadline unreachable: the platform
SIGKILLs first, in-flight work is lost without a signal, and the container
records an abnormal termination instead. `scripts/ci-auth-container-smoke.sh`
stops the container with `docker stop --time 25` and asserts the normal path
finishes well inside it. Configure Kubernetes
`terminationGracePeriodSeconds`, Cloud Run request timeouts, or the equivalent
accordingly.

**The tunable drains must sum to less than the fixed deadline.** The deadline is
a constant; the drains that must fit inside it are not:

| Drain                        | Budget                                        | Ordering                                        |
| ---------------------------- | --------------------------------------------- | ----------------------------------------------- |
| Realtime session disposal    | `REALTIME_DISPOSE_TIMEOUT_MS` (default 15s, max 20s) | Awaited to completion **before** the HTTP server closes |
| Bridge notification debounce | 15s, fixed in code                            | Started early, awaited after the HTTP server closes |
| Activation reminders         | 15s, fixed in code                            | Started early, awaited after the HTTP server closes |
| Relay connection calls       | 13s, fixed in code                            | Started early, awaited after the HTTP server closes |

Realtime disposal is the only one on the critical path, because a session's
terminal frame must be written before `@fastify/websocket` closes the client
sockets. Raising `REALTIME_DISPOSE_TIMEOUT_MS` to its 20-second maximum leaves
roughly 2 seconds for the remaining steps, so raise the platform grace period
and revisit the hard deadline together if you need a longer realtime drain.

**A drain that fails or times out is degraded, not fatal.** It is logged as
`[Shutdown] disposal degraded` and shutdown continues to close MongoDB and exit
`0`. This is deliberate: exiting 1 on a slow drain turned a routine SIGTERM that
happened to land mid-sweep into a failed container termination, while the
immediate exit killed the very in-flight work the still-open database connection
was supposed to protect. Failures of the steps that own resources and ordering —
closing the HTTP server, draining released reads, closing MongoDB — remain
fatal, as does the hard deadline. Treat a nonzero exit on shutdown as a real
fault to investigate; treat a `disposal degraded` log line on an otherwise clean
exit as informational.

## Retired project glossary

The project glossary no longer exists. Bridges up to 1.16 still call `GET`,
`POST` and `DELETE /voice/glossary`; the routes require authentication, answer
empty and store nothing. Apps up to 1.16 still send a `projectKey` with
`POST /voice/transcribe` and in the realtime start message; it is ignored.

The words stored before the removal were deleted on 28 December 2026. The
`glossaryEntries` collection is empty; the server neither reads nor writes it,
so an account deletion has nothing to remove there.

## Product names for speech recognition

Every transcription, live or after recording, sends the provider the same fixed list of names: Sesori, VESPR and the AI
tools Sesori runs (`SPEECH_PRODUCT_NAMES` in `src/types/transcription.ts`). Soniox gets them as context `terms`, OpenAI
as `keywords`. The list never holds anything from users and is not stored.

## Async transcription providers

`POST /voice/transcribe` runs on exactly one provider, chosen at startup by
`ASYNC_TRANSCRIPTION_PROVIDER`. There is no automatic fallback: if the selected
provider fails, the request fails with a provider-neutral error. Switching
providers is a configuration change plus a restart.

OpenAI remains the default. **Do not select Soniox in production until the
Soniox DPA is signed, a regional project and key matching `SONIOX_REGION` are
provisioned, the matching privacy disclosure is published, and the mobile app's
request timeout exceeds the server budget.**
Soniox async processing can take longer than the app's current 30-second
timeout.

Before rolling back to a binary that predates US-region support, first set
`ASYNC_TRANSCRIPTION_PROVIDER=openai` and `SONIOX_REGION=eu`, then restart and
verify OpenAI transcription on the current binary. The older binary rejects
`SONIOX_REGION=us`; never start it before this configuration transition.

Provider failures map to bounded errors, each carrying an additive `retryable`
boolean that older apps may ignore:

| Condition | Status | Error | Retryable |
| --- | --- | --- | --- |
| Provider rejected the audio | `400` | `bad_request` | no |
| Provider returned no usable speech | `502` | `transcription_provider_error` | no |
| Provider balance or budget is exhausted | `503` | `transcription_unavailable` | no |
| Provider capacity or outage | `503` | `transcription_unavailable` | yes |
| Provider exceeded the time budget | `504` | `transcription_timeout` | yes |
| Provider rejected our credentials or configuration | `500` | `transcription_configuration_error` | no |
| Provider returned an unparseable response | `502` | `transcription_provider_error` | yes |
| Unexpected provider/client failure | `500` | `internal_server_error` | no |

`Retry-After` accompanies the retryable statuses. When the provider states its
own cooldown (a `Retry-After` on its 429) that value is honored, clamped to at
most 300 seconds so a misconfigured provider cannot stall clients. A capacity
rejection the provider did not quantify falls back to 5 seconds; every other
retryable failure uses 1 second. The daily Sesori quota remains a separate
`429 quota_exceeded` with `retryable: false` and is never reported as provider
capacity.

The table is the Soniox detailed policy. OpenAI now classifies the same closed
failure reasons internally, but its compatibility policy preserves the released
`500 internal_server_error` status/error for every provider failure. Only the
additive `retryable` boolean varies by reason, and that legacy policy adds no
`Retry-After` header.

Authenticated multipart validation and upload-limit failures preserve their
existing `400`/`413` status and error text with `retryable: false`. The route's
per-user `429` rate limit preserves its existing error text and `Retry-After`
header with `retryable: true`. Authentication remains the shared `401` contract
and is handled separately by clients.

Each request deletes its provider-side transcription and then its uploaded file.
A hard crash, or a job creation whose outcome never came back, can strand those
resources, so audit them periodically:

```bash
sops exec-env env/app/prod.env 'npm run purge-soniox-transcription'
```

The command audits by default and only deletes with `--apply`. It prints counts
and an outcome, never IDs, filenames, or transcript content.

> **Warning:** `--apply` deletes every file and job the project lists, including
> one an in-flight request just created. Run it only after switching the
> provider away from Soniox or draining auth traffic, and after confirming no
> Soniox transcription is still in flight.

```bash
sops exec-env env/app/prod.env 'npm run purge-soniox-transcription -- --apply'
```

The report shape is `{ mode, outcome, fileCount, transcriptionCount,
deletedFileCount, deletedTranscriptionCount }`. Any `outcome: "failed"` exits
nonzero and should be investigated before a rerun. Deletes are issued with
bounded concurrency, and the file sweep is held back whenever any job delete or
list item failed, so the command is safe to rerun and is idempotent once a sweep
completes.

### Soniox endpoint pinning

Regional data residency is enforced with a closed server-owned endpoint
allowlist; official production uses the US project. Both the async and realtime
Soniox clients are constructed with explicit endpoints — `base_url`
for REST and, for realtime, `realtime.ws_base_url` — because `SONIOX_REGION`
alone is not sufficient. The SDK resolves each endpoint in this order, highest
precedence first:

1. The explicit option we pass (`base_url`, `realtime.ws_base_url`)
2. The matching environment variable (`SONIOX_API_BASE_URL`, `SONIOX_WS_URL`)
3. A host derived from `SONIOX_BASE_DOMAIN`, which **overrides the region**
4. A host derived from `region`

`SONIOX_API_BASE_URL` and `SONIOX_WS_URL` are therefore harmless in our
deployments: each targets one endpoint, and our explicit option outranks it.
They are deliberately left alone rather than rejected.

`SONIOX_BASE_DOMAIN` is different. It rewrites the base that *every* default
Soniox service host is derived from, so it moves any endpoint that is not pinned
explicitly. Rather than depend on every present and future SDK call site
remembering to pass a URL, the config schema **rejects it outright**: setting it
fails startup with `SONIOX_BASE_DOMAIN is forbidden`. It appears in the schema
only for that purpose — it is not a tunable, and deleting the declaration would
silently re-open the hole. `tests/config.test.ts` covers the rejection and
asserts the precedence claims against the real SDK.

## Activation backfill

Deploy the activation-state schema and indexes before running the existing-user backfill. The command requires `MONGODB_URI`, defaults to dry-run, and does not create indexes or write documents unless `--apply` is present.

```bash
# Preview with the production encrypted environment.
sops exec-env env/app/prod.env \
  'npm run backfill-activation -- --batch-limit 500 --jitter-window-ms 86400000'

# Persist after reviewing the preview report.
sops exec-env env/app/prod.env \
  'npm run backfill-activation -- --apply --batch-limit 500 --jitter-window-ms 86400000'
```

Before applying, require `usersFailed: 0` and review `byStage` and `byReminder` against the expected cohort. A reminder baseline is the command start time plus deterministic per-user jitter; the configured reminder delay is added afterward. With the default jitter, bridge reminder 1 is due roughly 2-26 hours after the command, while bridge reminder 2 and the session reminder are due roughly 24-48 hours afterward.

The command fixes its cohort at startup, so accounts created while it runs continue through organic enrollment. It logs cumulative counters after every batch and exits nonzero on fatal or per-user failures. Apply is idempotent: each successful user is atomically stamped with `backfilledAt`, and a rerun skips that user while retrying unstamped failures. If the command is interrupted, rerun it with `--apply`; do not edit activation records manually. Proposed and applied stage counts can differ when an organic milestone lands during the run because the atomic write assigns the baseline to the stage current at write time.

The backfill itself sends no notifications. Delivery still requires the default-off activation reminder scheduler to be enabled on exactly one server instance; monitor `[ActivationBackfill]` and `[ActivationReminderService]` logs during rollout.

## Product analytics preference rollout

This is a write-first migration. Deploy the version that writes all preference
fields on every new account to every serving instance before applying the
backfill. The command pages candidates in `_id` order, limits each read/write
batch, logs cumulative progress, and writes only when `--apply` is present.
The default batch limit is 500 and the maximum is 1000.

```bash
# Validate only. This exits nonzero while any legacy account is incomplete.
sops exec-env env/app/prod.env \
  'npm run backfill-product-analytics-preference -- --batch-limit 500'

# Apply bounded, idempotent batches.
sops exec-env env/app/prod.env \
  'npm run backfill-product-analytics-preference -- --apply --batch-limit 500'

# Validate again after apply; repeat this check before enforcing the schema.
sops exec-env env/app/prod.env \
  'npm run backfill-product-analytics-preference -- --batch-limit 500'
```

Before Step 2 enforcement, verify newly created users contain
`productAnalyticsPreference`, `productAnalyticsPreferenceUpdatedAt`,
`productAnalyticsPreferenceRevision: 1`, and
`productAnalyticsPreferenceLastOperationId: null`. Then require
the validation report to show `usersFound: 0` and `missingAfter: 0` on repeated
runs. Do not enforce the required schema based only on a successful apply exit.
Apply mode is safe to rerun after interruption: it preserves existing values,
fills only missing migration fields, and keeps permanently suppressed accounts
disabled.

The enforcing server now fails startup if any required preference field is
missing or a permanently suppressed account is still stored as enabled. Deploy
it only after the write-first version is live everywhere and repeated validation
reports zero candidates. Roll back to the write-first release—not an older
schema—if enforcement must be reverted.

This version also requires `PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY` at web
startup because the authenticated preference API returns the server-derived
HMAC user key. Configure the shared secret before merge/auto-deploy; do not let
the web, export, and suppression runtimes receive different values.

## Product analytics auth export

The one-shot auth export is isolated from the web process and is intended for a
least-privileged daily Cloud Run Job. The web server never constructs BigQuery
clients. The job uses Application Default Credentials and accepts only its
auth-private dataset plus one fully qualified, read-only internal-exclusion
view:

- `PRODUCT_ANALYTICS_GCP_PROJECT_ID`
- `PRODUCT_ANALYTICS_AUTH_DATASET_ID`
- `PRODUCT_ANALYTICS_INTERNAL_EXCLUSION_VIEW`
- `PRODUCT_ANALYTICS_BIGQUERY_LOCATION`
- `PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY`
- optional `PRODUCT_ANALYTICS_EXPORT_BATCH_LIMIT` (default 500, maximum 1000)
- optional `PRODUCT_ANALYTICS_INTERNAL_EXCLUSION_MAX_KEYS` (default 10000, maximum 100000)
- `MONGODB_URI`

Generate the pseudonymization key once with `openssl rand -base64 32`, store it
as a secret, and provide the exact same value to the web, export, and suppression
runtimes. It is an HMAC key, not a public salt. Do not rotate it without a
coordinated re-key migration for client events, auth snapshots, and deletion
targets; a mismatched key breaks privacy joins.

The control view must return `user_key`, `is_active`, and a common
`control_updated_at`. It must include one row with a nullable `user_key` as a
version sentinel even when there are no active exclusions. Missing, future-dated,
malformed, duplicate, mixed-version, or oversized controls abort publication.
The job stages only pseudonymous/aggregate rows in tables expiring within 24
hours, reconciles late preference changes, validates both products, and
transactionally replaces `auth_user_milestones` and
`auth_weekly_setup_cohorts`. Failed runs leave the previous publication intact.

The same run copies desktop product events from `productAnalyticsEvents` into
`desktop_product_events`, so a published `run_cutoff` implies the desktop rows
for that cutoff are complete. It loads the 7 closed UTC days before the cutoff's
date, by `receivedAt`, and replaces those `source_export_date` partitions, so a
midday manual run reads the same window as the daily one, and re-running changes
nothing. Rows aren't filtered by preference or internal status here, because the
warehouse owns those exclusions. An outage of up to 7 days recovers fully; a
longer one loses the oldest desktop days: the job reads only 7 days, and rows
expire after 9. A desktop failure fails the whole run. The one exception is a
stored event whose name the export image doesn't know yet, accepted by a newer
auth server deployed first: the run skips it and reports the count and names as
`unknownDesktopEventsSkipped` and `unknownDesktopEventNames` in its completion
log. Once the image is rolled to a build that knows the name, the next run
rewrites those days and includes the skipped events.

The promotion transaction appends aggregate source, exclusion, reconciliation,
cutoff, and freshness metadata to
`product_analytics_export_runs`; it contains no source account identifiers.

The deployment identity—not the export job—must provision and own the permanent
schemas for `auth_user_milestones`, `auth_weekly_setup_cohorts`,
`desktop_product_events`, `product_analytics_export_runs`, and the singleton
`product_analytics_export_state`. At startup the job requires exact schemas,
then acquires a distributed lease in the state table. Promotion verifies lease
ownership and a strictly newer `run_cutoff` in the same transaction, preventing
an older or overlapping run from republishing stale privacy state. The runtime
creates only expiring staging tables. Because of the exact-schema check, an image
containing the desktop export fails at startup until `desktop_product_events` is
deployed, with its columns in the order of `productAnalyticsPermanentTableSchemas`.
A new desktop parameter column, such as `file_count` and `file_source` for
`prompt_files_sent` or `harness` for the two message events, therefore ships
in lockstep: the warehouse appends the
column right after a good export, and the export image is rolled and run once
straight away, because the old image fails from that moment. The analytics
platform runbook's "Adding a desktop parameter column" has the steps. The web
server has no such dependency and can deploy first.

The final preference pass records its start as `preference_scan_cutoff` and
conservatively scans every current preference timestamp after `run_cutoff`
without an upper bound. This is deliberate: a later write cannot hide an
earlier in-window change when Mongo stores only the latest timestamp. A change
after scan start may be excluded early when observed; otherwise it belongs to
the next successful run. An observed source-suppression change aborts. The job
also reloads the internal control immediately before cohort write/promotion and
aborts when that snapshot differs; a control update after this final snapshot is
applied by the next run rather than coordinated through a cross-dataset lock.

Build the production image normally and override its command with:

```bash
node dist/scripts/export-product-analytics.js
```

The equivalent source command is `npm run export-product-analytics`. Keep the
job disabled until the same-location private dataset, authorized exclusion
view, and split IAM described by the analytics rollout exist. Do not give the
web identity any BigQuery role or provide service-account JSON keys.

## Permanent product analytics suppression

`npm run suppress-product-analytics-export` is a protected operator command,
not an HTTP route or a Cloud Run job. Operators run it from the auth repo root
under the app's production environment, whose Mongo credential can write the
auth database. Its BigQuery credential is an impersonated suppression identity
with append/read-status access only to
`privacy_private.product_analytics_deletion_targets`; that identity must not
receive auth export, control, raw-event, curated, or reporting access. Supply a
verified request as bounded JSON on protected stdin—never argv or shell history:

- `MONGODB_URI`
- `PRODUCT_ANALYTICS_GCP_PROJECT_ID`
- `PRODUCT_ANALYTICS_PRIVACY_DATASET_ID`
- `PRODUCT_ANALYTICS_BIGQUERY_LOCATION`
- `PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY` (the same long-lived key used by the web and export job)

```json
{"userId":"<verified Mongo account id>","requestId":"<external privacy request id>"}
```

This command covers analytics only and needs the `users` document to exist. A full
[account deletion](#account-deletion) saves the same keys itself and hands them over afterwards.

The command first atomically disables and permanently tombstones the source
account, then derives the new HMAC pseudonym plus the deletion-only legacy
SHA-256 Firebase user ID and hands only those values, the external request ID,
tombstone time, and pending status to the restricted target table. Between the
two it deletes the account's rows from `productAnalyticsEvents`, so its Mongo
credential has to write that collection, and operators must run a checkout
containing this delete: an older one leaves the rows to re-export for up to 9
days. The legacy
value exists only so the downstream processor can delete data created before
the HMAC migration; it must never enter new analytics exports. Output contains
only request ID and status. If the event delete or target
handoff fails, the source tombstone remains and rerunning the same request is
idempotent. Do not run it before the restricted target dataset/table and that
BigQuery identity exist.

## Account deletion

The apps delete an account through [these routes](#account-deletions). For an owner who can't use the apps, it is a
manual operator process for a verified request. One run saves the keys that lead to the account's
data in other systems, then deletes the sign-ins, the remaining documents and the `users` document, in that order. A
second run at least 40 minutes after the first one ended removes what was written in between: an access token is valid
for 15 minutes, and a voice session started with it saves its usage up to 15 minutes later. The analytics and GitHub
parts follow with the saved keys.

The account's data in the `oauth` database, in deletion order:

| Collection | Holds | Found by |
| --- | --- | --- |
| `productAnalyticsEvents` | Desktop product events | `userKey`, the derived statistics key |
| `oauthAccounts`, `passwordAccounts` | Sign-in methods, with provider identity or email address | `userId` |
| `deviceTokens` | Push registrations | `userId` |
| `deviceKeys` | Enrolled device keys | `userId` |
| `bridges` | Computers, including removed ones | `userId` |
| `settingsConfiguration` | Notification settings per device | `userId` |
| `activationStates` | Activation progress | `userId` |
| `dailyUsage` | Usage per day | `userId` |
| `optionalEmailPreferences`, `optionalEmailSends` | Optional email choice and send history | `userId` |
| `feedback` | App feedback | `userId` |
| `issueReports` | Issue reports, mirrored to GitHub | `userId` |
| `users` | The account itself | `_id` |

Ids are stored as `ObjectId`; a filter with a string matches nothing. `optionalEmailDailyQuota`,
`optionalEmailWebhookEvents`, `serverFailures` and `signInSteps` hold nothing that belongs to an account. A new collection
that stores account data belongs in this table and in the commands below.

### Before the first run

- Verify that the request comes from the account's owner, and find the account by the provider's own user id
  (`oauthAccounts.providerUserId`) or the sign-in address. A provider username can change hands. Stop if more than one
  account matches.
- Ask the owner to quit Sesori on every phone and computer, including the bridge.
- Note the email address outside the database if another system below has to be searched by it. It is gone afterwards.
- Pick a time when the daily analytics export isn't running.
- Create a folder for the keys file that only the operator can read, outside any repository and any backup.

Open `mongosh --nodb` in the production environment, which provides `MONGODB_URI` and
`PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY`, with `ACCOUNT_ID` set to the account's MongoDB id and `KEYS_FILE` to a file in
that folder. Then paste:

```js
const { createHash, createHmac } = require("crypto")
const fs = require("fs")
const oauth = connect(process.env.MONGODB_URI).getSiblingDB("oauth")
const id = process.env.ACCOUNT_ID.toLowerCase()
const userId = ObjectId(id)
const secret = Buffer.from(process.env.PRODUCT_ANALYTICS_PSEUDONYMIZATION_KEY, "base64")
const keyFor = (accountId) => createHmac("sha256", secret).update(accountId, "utf8").digest("hex")
const targets = [
  ["productAnalyticsEvents", { userKey: keyFor(id) }],
  ...[
    "oauthAccounts", "passwordAccounts", "deviceTokens", "deviceKeys", "bridges", "settingsConfiguration",
    "activationStates", "dailyUsage", "optionalEmailPreferences", "optionalEmailSends", "feedback", "issueReports",
  ].map((name) => [name, { userId }]),
  ["users", { _id: userId }],
]

function count() {
  for (const [name, filter] of targets) print(name, oauth.getCollection(name).countDocuments(filter))
}

function checkSecret() {
  const stored = new Set(oauth.productAnalyticsEvents.distinct("userKey"))
  if (stored.size === 0) return "not checked: there are no events to compare with"
  const ids = [id]
  for (const user of oauth.users.find({}, { _id: 1 }).toArray()) ids.push(user._id.toString())
  if (!ids.some((accountId) => stored.has(keyFor(accountId)))) throw new Error("The statistics secret fits no account")
  return "the statistics secret fits"
}

function saveKeys() {
  const reports = oauth.issueReports.find({ userId }, { githubIssueNumber: 1 }).toArray()
  const emails = oauth.optionalEmailSends.find({ userId }, { _id: 0, providerEmailId: 1 }).toArray()
  const devices = oauth.deviceTokens.find({ userId }, { token: 1 }).toArray()
  const entry = {
    userKey: keyFor(id),
    legacyFirebaseUserId: createHash("sha256").update(id, "utf8").digest("hex"),
    issueReports: reports.map((report) => ({ id: report._id.toString(), issue: report.githubIssueNumber })),
    resendEmails: emails.map((email) => email.providerEmailId),
    // A push id, or a registration token that starts with one: "<push id>:<rest>".
    pushIds: devices.flatMap((device) => /^([\w-]{22})(?::|$)/.exec(device.token)?.[1] ?? []),
  }
  fs.appendFileSync(process.env.KEYS_FILE, JSON.stringify(entry) + "\n", { mode: 0o600 })
  return { issueReports: reports.map((report) => report._id), deviceTokens: devices.map((device) => device._id) }
}

function deleteAccount() {
  print(checkSecret())
  const saved = saveKeys()
  for (const [name, filter] of targets) {
    // What arrives meanwhile isn't in the keys file yet, so it stays for the next run.
    const only = saved[name] ? { ...filter, _id: { $in: saved[name] } } : filter
    print(name, oauth.getCollection(name).deleteMany(only).deletedCount)
  }
}
```

### The two runs

1. **Look first.** `checkSecret()` must answer that the secret fits. A wrong secret of the right format finds no events,
   which looks like an account without any, so stop if it throws, and clear up why if it couldn't check. Then `count()`
   must show 1 for `users` and at least 1 for `oauthAccounts` or `passwordAccounts`. Stop if `oauth.getCollectionNames()`
   lists a collection this section doesn't name.
2. **First run.** `deleteAccount()` saves the keys, then deletes everything in the order of the table, the `users` document
   last. From then on no refresh token of the account is accepted. `count()` must show only zeros. If the run stopped or
   something is left, run it again: the keys file only grows.
3. **Second run.** At least 40 minutes later, run `deleteAccount()` and `count()` again. Only zeros may remain. If
   `checkSecret()` can't compare any more, the result from the first run counts, as long as `userKey` is the same on every
   line of the keys file.

### Afterwards, with the saved keys

1. **GitHub issue copies.** Delete every saved issue number
   (`gh issue delete <number> --repo <ISSUE_REPORTS_GITHUB_REPO>`), or verify it is already gone. Then search for every
   saved report id, also those without a number (`gh search issues "<report id>" --repo <ISSUE_REPORTS_GITHUB_REPO>`), and
   delete any hits: a mirror whose number was never stored, or a second issue a later sweep opened.
2. **Hand over the statistics keys.** Add one row to the restricted `product_analytics_deletion_targets` table, with a new
   request id that says nothing about the person, `userKey` and `legacyFirebaseUserId` from the keys file, the current time
   and the status `pending`. The [suppression command](#permanent-product-analytics-suppression) writes the same row, but
   only while the account exists.
3. **Warehouse and Google Analytics.** Wait for a daily auth export that is newer than that row. Then run the analytics
   platform's privacy deletion for the request id, first as a dry run and then for real. If it reports `retryable` with
   `auth_export_not_ready`, run it again after the next export. The recurring sweep doesn't start a new request by itself.
   This part is done when a repeated run reports `already_completed`.
4. **Push ids at Google.** The next day, delete every saved push id with `deleteInstallation(<push id>)` from
   `firebase-admin/installations`. The caller needs the permission `firebaseinstallations.instances.delete`. The errors
   `404` and `409` mean that an id is already gone. If the first run deletes none although there are saved ids, stop and
   keep the keys file: Google may answer `404` to a caller without the permission. Then run it again: this second run
   must delete 0.
5. **Delete the keys file** once all parts that need it are done.

Other systems:

| System | What to do |
| --- | --- |
| Resend | Look up the saved email ids and remove what Resend allows to be removed |
| Singular and ad platform customer lists | Remove the account's identifiers and address, or request their removal |
| Firebase | Push ids: see step 4 above. Crash reports expire |
| Support mailbox | Delete the conversations once the request is closed |
| Server and relay logs | They can contain account ids, and expire |
| Database backups | They expire. After restoring one, repeat the deletions made since it was taken |

Don't promise the owner a date: the analytics part depends on the next export. Confirm the deletion when it is done.

## npm scripts

| Script                    | Description                                               |
| ------------------------- | --------------------------------------------------------- |
| `npm start`               | Start server using the current process environment        |
| `npm run start:prod`      | Start with SOPS-decrypted production configuration        |
| `npm run dev`             | Start with file watching                                  |
| `npm test`                | Run all tests (requires MongoDB)                          |
| `npm run build`           | TypeScript compile                                        |
| `npm run env:init`        | First-time sops/age setup                                 |
| `npm run env:decrypt`     | Decrypt `env/app/prod.env` → plaintext `.env`             |
| `npm run env:edit`        | Edit encrypted production env in `$EDITOR`                |
| `npm run env:update-keys` | Re-encrypt all env files after adding a team member's key |
| `npm run backfill-activation` | Preview activation backfill; pass `-- --apply` to persist |
| `npm run backfill-product-analytics-preference` | Validate preference migration; pass `-- --apply` to persist bounded batches |
| `npm run export-product-analytics` | Run one isolated auth-private export using ADC (unscheduled until analytics IAM exists) |
| `npm run suppress-product-analytics-export` | Read one protected suppression request from stdin and hand off a restricted deletion target |
| `npm run purge-soniox-transcription` | Audit Soniox async residue; `-- --apply` deletes it. Reports counts only |

## Project structure

See the **STRUCTURE** section in [AGENTS.md](AGENTS.md) — it is the maintained, authoritative map of the codebase.

## Tests

```bash
# Requires MongoDB running on localhost:27017
npm test
```

## Related

- [Sesori Mobile App](https://github.com/sesori-ai/sesori_mobile) — Flutter mobile client
- [Sesori Relay](https://github.com/sesori-ai/sesori_relay_server) — WebSocket relay server
- [Sesori Bridge](https://github.com/sesori-ai/sesori_bridge) — Laptop-side bridge CLI
