# SOS Relay: API contract for the mobile app

This is the one document the app team needs to talk to the SOS Relay. It covers every endpoint the
app calls, what to send, every answer the relay can give, and what the app should do with each one.

It describes the relay as built for the **live SOS pilot**: signed-in users, one-tap SOS, an optional
voice recording, and live call and unit status over a WebSocket. Values that are random (ids, tokens)
will differ in your runs. If this document and the relay disagree, the relay is right and this
document has a bug: tell the relay team.

Full design context: [`docs/live-sos-plan.md`](live-sos-plan.md).

## Happy path (in order)

1. **Sign up or sign in** (`POST /v1/auth/signup` or `POST /v1/auth/signin`) — store the session;
   use the **access token** on every SOS and live call. Details: [`docs/auth-contract.md`](auth-contract.md).
   On every app open, also refresh the **coverage bundle** with `GET /v1/coverage`
   ([§4.5](#45-get-v1coverage)). Never make an SOS wait for it.
2. **Call `GET /v1/me`** and read `user.demo`. For a [demo account](#10-demo-accounts), skip the coverage
   check and show the demo banner. Legacy clients may still use `GET /v1/intake/:intakeCode`.
3. **One tap:** **`POST /v1/sos`** with `Authorization: Bearer <accessToken>`, body
   `{ "location", "address?" }` (a demo account may send an address alone). Start recording at the same moment.
4. **Keep the receipt** (`receiptId`, `reference`, `status`) — there is **no** `statusToken`.
5. **Open `GET /v1/live`** (WebSocket): authenticate, **`subscribe`** with `receiptId`, send
   **`location`** and **`ping`** every 25 s; apply each `{type:"state"}` snapshot (§6.3).
6. When recording stops (or hits the cap), **`POST /v1/sos/{receiptId}/recording`** with the
   `.m4a` bytes.
7. If the socket is down briefly, **`GET /v1/sos/{receiptId}/status`** returns the same snapshot shape
   as the socket. Prefer the socket while the app is watching.

Three companion files:

- [`docs/auth-contract.md`](auth-contract.md): sign-up, sign-in, refresh, sign-out, `GET /v1/me`.
- [`docs/openapi.json`](openapi.json): machine-readable schema (see [OpenAPI document](#7-openapi-document)).
- [`docs/attestation-contract.md`](attestation-contract.md): **retired** for the pilot; kept as history only.

## Contents

1. [The rules that matter most](#1-the-rules-that-matter-most)
2. [Basics](#2-basics)
3. [The error body](#3-the-error-body)
4. [Endpoints](#4-endpoints)
   - [`GET /v1/intake/:intakeCode`](#41-get-v1intakeintakecode)
   - [`POST /v1/sos`](#42-post-v1sos)
   - [`GET /v1/sos/:receiptId/status`](#43-get-v1sosreceiptidstatus)
   - [`POST /v1/sos/:receiptId/recording`](#44-post-v1sosreceiptidrecording)
   - [`GET /v1/coverage`](#45-get-v1coverage)
5. [Live status: `GET /v1/live` (WebSocket)](#5-live-status-get-v1live-websocket)
6. [The idempotency key, retries and the outbox](#6-the-idempotency-key-retries-and-the-outbox)
7. [OpenAPI document](#7-openapi-document)
8. [What each SOS status means](#8-what-each-sos-status-means)
9. [Rate limits](#9-rate-limits)
10. [Demo accounts](#10-demo-accounts)
11. [What is deliberately not available](#11-what-is-deliberately-not-available)

---

## 1. The rules that matter most

- **A 503 from `POST /v1/sos` means "not sent, and never will be".** Show "Call {emergencyPhone}"
  at once and do not retry by yourself. The relay never delivers that SOS later.
- **A 202 means "saved, the relay is still delivering it".** The SOS is not at dispatch yet. Watch
  it on the live socket (or poll status).
- **One `Idempotency-Key` per SOS**, reused on every retry of that SOS. That stops a retry from
  creating a second emergency call.
- **Name and callback number come from the account**, not from the SOS body. The recording carries
  what happened.
- **A location older than 10 minutes is refused.** Retries from the outbox must refresh it
  ([§6.3](#63-location-on-retry)).
- **A 422 `out_of_coverage` response supplies `fallbackPhone`** for the call button.
- **When `GET /v1/me` says `demo: true`**, skip the coverage check and keep the banner
  "DEMO — no help will come" on screen ([§10](#10-demo-accounts)).
- **The coverage check on the phone is advisory.** It never needs the network, never sends the
  caller's location, and with a bundle older than about 24 h it never blocks a send. The relay's
  answer to the SOS is final ([§4.5](#45-get-v1coverage)).
- **On the live socket, ignore snapshots with an older `version`.** Replace local state with each
  newer snapshot.

---

## 2. Basics

| Topic | Rule |
|---|---|
| Base URL | Per build variant (`EXPO_PUBLIC_RELAY_BASE_URL`). Auth uses the same base URL ([`auth-contract.md`](auth-contract.md)). |
| TLS | HTTPS only. No cleartext traffic. |
| Pinning | Pin the public keys (SPKI SHA-256) of the **Let's Encrypt roots ISRG Root X1 and ISRG Root X2**, one as primary and one as backup. Do **not** pin the relay's own certificate. |
| Format | JSON for HTTP bodies unless noted. Send `Content-Type: application/json` with JSON requests. Responses are `application/json; charset=utf-8` unless noted. |
| Credentials | The user's **access token** (`Authorization: Bearer`) on `POST /v1/sos`, status, recording, and on the live WebSocket (upgrade header or in-band `auth`). |
| App version | Send `X-App-Version` on any request when available. The relay records it for diagnostics; it does not enforce a minimum version. Missing or empty values are accepted. |
| Unknown fields | A request body with a field the relay does not know is refused with 400. Send only the fields listed here. |
| Body size | At most 16 384 bytes for JSON request bodies. Recording upload: at most 400 000 bytes (400 KB) raw audio. Larger bodies get 413. |
| Times | RFC 3339 / ISO 8601 in UTC. |
| Answer time | `POST /v1/sos` answers within 8 seconds. Use a 10-second client timeout. |

---

## 3. The error body

Every HTTP response that is not 2xx has this shape:

```json
{ "error": { "code": "rate_limited", "message": "Too many requests.", "retryAfterSeconds": 3600 } }
```

| Field | Meaning |
|---|---|
| `error.code` | Stable machine code. Branch on this and on the HTTP status, never on `message`. |
| `error.message` | Short English text for logs. Not meant for the caller's screen. |
| `error.retryAfterSeconds` | Present on every 429 and 503. An integer of at least 1. The same value is in the `Retry-After` header. |

The 409 from `POST /v1/sos` adds the open SOS's receipt fields next to `error` (see [409](#409-an-sos-from-this-user-is-already-open)).
The 422 coverage refusal adds `fallbackPhone` next to `error` (see [422](#422-out-of-coverage)).

A 403 never says why, by design. Error bodies never contain personal data.

Auth endpoints (`/v1/auth/*`, `/v1/me`) use their own codes in [`auth-contract.md`](auth-contract.md).

Error codes on the SOS HTTP routes:

| HTTP | `code` | Where |
|---|---|---|
| 400 | `invalid_request` | Malformed JSON, unknown field, wrong `Content-Type` (unsupported type → **415** with the same code). |
| 400 | `address_too_long`, `address_required`, `location_invalid`, `location_required` | SOS body checks ([§4.2](#42-post-v1sos)). |
| 401 | `unauthorized` | SOS, status, recording: access token missing, unknown or expired ([`auth-contract.md`](auth-contract.md) for `token_expired` on `/v1/me`). |
| 403 | `forbidden` | SOS: the user or phone number is blocked. No reason given. |
| 404 | `not_found` | Unknown intake; unknown route; status or recording for another user's receipt (same as unknown). |
| 409 | `sos_already_open` | SOS: this user already has an open SOS. |
| 409 | `recording_limit` | Recording: cap reached (`RECORDINGS_PER_SOS`, default 1). |
| 409 | `sos_closed` | Recording: SOS is `closed` or `failed`. |
| 410 | `intake_disabled` | The configured intake is switched off. On SOS, demo accounts only: the demo intake is switched off or not configured. |
| 413 | `payload_too_large` | Body or recording too large. |
| 415 | `invalid_request` | Unsupported `Content-Type` on JSON routes. |
| 422 | `out_of_coverage` | SOS: no active department covers the fix or is within the allowed margin. |
| 422 | `idempotency_key_reused` | Recording: same `Idempotency-Key`, different bytes. |
| 429 | `rate_limited` | A rate limit ([§9](#9-rate-limits)). |
| 500 | `internal_error` | A relay bug. Treat like a network failure where retry is allowed. |
| 503 | `unavailable` | SOS: the relay cannot deliver to dispatch right now. |
| 503 | `intake_busy` | SOS: the whole intake is receiving too many SOS at once. |

---

## 4. Endpoints

### 4.1 `GET /v1/intake/:intakeCode`

Returns the configured demo or legacy intake's display name, emergency number, emergency type labels,
and availability. No authentication. For real SOS, the response describes the legacy intake.
Coverage and availability for a specific fix are determined by `POST /v1/sos`.

**Path parameter:** `intakeCode`, the department's code, exactly as configured (case-sensitive).
Intake codes are 6 to 32 characters of `A-Z a-z 0-9 -`.

**Headers:** none required.

**Responses**

| HTTP | Body | What the app does |
|---|---|---|
| 200 | The intake (below) | Show the intake’s `emergencyPhone` where applicable. Use the real SOS response to handle coverage and availability for the caller’s fix. |
| 404 | Error, `not_found` | Unknown code. Replace the SOS with "This service is not available. Call {emergencyPhone}". |
| 410 | Error, `intake_disabled` | Intake switched off. Same as 404. |
| 429 | Error, `rate_limited` | Keep the cached config; try again later. |

**200 body** (unchanged shape; `natures` are labels for the UI only)

| Field | Type | Meaning |
|---|---|---|
| `intakeCode` | string | The code. |
| `displayName` | string | Department name to show. |
| `emergencyPhone` | string | The number for the "Call" button. Show it on every screen. |
| `natures` | array of `{ id: string, label: string }` | Display list. Not sent on SOS in the live flow. |
| `requireVerifiedPhone` | boolean | Always `false` in the pilot ([§11](#11-what-is-deliberately-not-available)). |
| `available` | boolean | Real intake: `false` only while **no** department can take an SOS. `true` says nothing about the caller's own location; only the SOS response does. Demo intake: always `true`. |
| `demo` | boolean | `true` for the demo intake. It does not make an account a demo account ([§10](#10-demo-accounts)). |
| `required.location` | boolean | `true` for the real intake and `false` for the demo intake. |
| `required.address` | boolean | Always `false`: the relay fills in a placeholder when needed. |
| `required.name` | boolean | Always `false`: name comes from the account. |

---

### 4.2 `POST /v1/sos`

Sends an SOS in **one tap**. The relay chooses a department from the caller's location, saves the SOS,
and tries to create a pending call for its dispatchers before answering. The SOS stays with that
department for its lifetime. The relay takes the callback name and phone from the signed-in user's account.
A [demo account](#10-demo-accounts)'s SOS is the exception: it has no department and is never sent to dispatch.

**When:** when the caller presses Send (and starts recording at the same time), and for each retry
from the outbox ([§6](#6-the-idempotency-key-retries-and-the-outbox)).

**Headers**

| Header | Required | Value |
|---|---|---|
| `Content-Type` | yes | `application/json` |
| `Authorization` | yes | `Bearer <accessToken>` |
| `Idempotency-Key` | yes | A UUID. **One per SOS, the same string on every retry of it.** |

**Body**

| Field | Type | Rules |
|---|---|---|
| `intakeCode` | string, 1 to 64 characters | Optional. Accepted from old clients and **ignored**: no code selects demo mode or a department. |
| `location` | object | Required, except from a demo account that supplies an address. |
| `location.lat` | number | Required in `location`. Degrees, -90 to 90. |
| `location.lon` | number | Required in `location`. Degrees, -180 to 180. |
| `location.accuracyM` | number | Optional. Horizontal accuracy in metres. A missing or negative value gives a zero routing margin. |
| `location.capturedAt` | date-time string | Required in `location`. **The fix's own timestamp**, not the time of sending. At most 10 minutes old when it reaches the relay, and not more than 30 seconds in the future. |
| `location.source` | `"gps"`, `"network"` or `"last_known"` | Required in `location`. |
| `address` | string | Optional dispatcher text, up to 500 characters. From a demo account only, an address can stand in for a missing or unusable location. |

There is no `nature`, `phone`, `name` or `details` field. Any of them is an unknown field → 400.

**Location and address**

- **Text** (`address`) is cleaned: control characters removed, whitespace collapsed, trimmed. Over
  500 characters → 400 `address_too_long`.
- **Real SOS** needs a usable fix. A missing fix returns 400 `location_required`, even with an address.
  Out-of-range coordinates, `0,0`, or a fix outside the allowed time window return 400
  `location_invalid`. A malformed location object fails request validation.
- **A demo account** may supply an address by itself. An unusable fix is dropped if there is a usable
  address. A request with neither returns 400 `address_required`. Its location is never routed, so
  it never gets 422 `out_of_coverage`.
- A fix inside an active or paused department's coverage goes to that department. Otherwise, the
  relay chooses the nearest such department within both the fix's accuracy and the department's allowed margin. If no
  department qualifies, the relay returns 422 `out_of_coverage`.
- The routed department can be unavailable: paused (for example its Core refused the relay's key),
  or its Core configuration is unverified or unhealthy. This returns 503 `unavailable`. A paused
  department still owns its area, so its callers get 503, not `out_of_coverage`, and are never
  routed to a neighbour. Only an inactive department (for example one newly added and not yet
  activated) is excluded from coverage.
- The burst breaker (30 SOS per 10 minutes by default) counts per department: when it trips, that
  department's new SOS get 503 `intake_busy`, and other departments are not affected.

**Order of checks** (first failure wins)

1. Access token valid → else **401**.
2. User not blocked → else **403**.
3. Headers and body valid → else **400**.
4. Demo account: demo intake configured and enabled → else **410**.
5. Same user and same `Idempotency-Key` seen before → **replay** of the current state.
6. This user already has an open SOS of the same kind → **409**.
7. Location freshness and required location → else **400**.
8. Phone number from the account allowed → else **403**.
9. Real SOS routes to active or paused coverage → else **422** `out_of_coverage`.
10. SOS limits → **429** or **503** `intake_busy`.
11. Routed department able to deliver → else **503** `unavailable`.
12. Saved, then one delivery attempt → **201**, **202** or **503**.

**Responses**

| HTTP | Body `status` | Meaning | What the app does |
|---|---|---|---|
| **201** | `received` | Dispatch has the SOS as a pending call. | Store receipt. Open live socket. |
| **201** | `failed` | Not delivered, and will not be. | Store receipt. Show "NOT DELIVERED", call button primary. Do not retry. |
| **201** | `dispatched` or `closed` | Replay: the SOS has moved on. | Store receipt and show that status. |
| **202** | `queued` | Saved; the relay keeps trying for up to 30 minutes. | Store receipt. Watch on socket. |
| **400**–**410**, **413**, **429**, **503** | error | See tables above. | As documented. |
| **401** | `unauthorized` | Token bad or expired. | Refresh session once ([`auth-contract.md`](auth-contract.md)), retry with same `Idempotency-Key`. |
| **409** | `sos_already_open` + receipt | Another open SOS for this user. | Show the returned receipt's status. |
| **422** | `out_of_coverage` + `fallbackPhone` | No eligible coverage for the fix. | Offer a call to `fallbackPhone`. Do not retry this SOS automatically. |
| **500**, timeout, no network | – | Outcome unknown. | Outbox with same key ([§6](#6-the-idempotency-key-retries-and-the-outbox)). |

**Success, replay and 409 body (the receipt)**

| Field | Type | Meaning |
|---|---|---|
| `receiptId` | string, `sos_` + ULID | The SOS id. Used in status, recording and `subscribe`. |
| `reference` | string, `SOS-` + 4 Crockford base32 chars | Code the caller quotes on the phone. Show it large. |
| `status` | `queued`, `received`, `dispatched`, `closed` or `failed` | Current status ([§8](#8-what-each-sos-status-means)). |
| `submittedAt` | date-time | When the relay accepted it. |

There is **no** `statusToken`. Status and live updates use the access token only.

##### 409: an SOS from this user is already open

A user may have one open SOS at a time (`queued`, `received` or `dispatched`), counted separately
for real and demo SOS. The 409 carries that receipt next to the error.

##### 422: out of coverage

The relay saves no submission and the refusal does not count toward SOS limits. Use the supplied
`fallbackPhone` for the call button. Its default is `112`.
The aggregate refusal metric is labelled with the GRID3 state code or `outside_ng` for locations
outside the reference layer.

```json
{
  "error": {
    "code": "out_of_coverage",
    "message": "This location is outside SOS coverage."
  },
  "fallbackPhone": "112"
}
```

**Example: one tap**

```http
POST /v1/sos
Content-Type: application/json
Authorization: Bearer <accessToken>
Idempotency-Key: 90c85a55-64d7-4d66-818c-da8939ab253b

{"location":{"lat":6.524417,"lon":3.379206,"accuracyM":12,"capturedAt":"2026-11-17T11:59:52.000Z","source":"gps"}}
```

```http
HTTP/1.1 201 Created

{
  "receiptId": "sos_01M7MP1NG0T7GGZBMN90N7V7EF",
  "reference": "SOS-A9TD",
  "status": "received",
  "submittedAt": "2026-11-17T12:00:00Z"
}
```

---

### 4.3 `GET /v1/sos/:receiptId/status`

Returns the **live snapshot** for one SOS ([§5.3](#53-snapshot-state-message)): exactly the
`{type:"state"}` message the WebSocket sends, `type` included, so the app can feed both into the same
code. Compare `version` the same way.

**When:** fallback when the socket is unavailable; not faster than once per 5 seconds per receipt.

**Headers:** `Authorization: Bearer <accessToken>`

**Responses**

| HTTP | Body | What the app does |
|---|---|---|
| 200 | Snapshot ([§5.3](#53-snapshot-state-message)) | Update UI. |
| 401 | `unauthorized` | Refresh and retry once. |
| 404 | `not_found` | Wrong user, unknown id, or purged (30 days). Stop watching. |
| 429 | `rate_limited` | Wait `retryAfterSeconds`. |

---

### 4.4 `POST /v1/sos/:receiptId/recording`

Uploads the voice recording for an SOS the user owns. The relay stores it and attaches it to the Core
call with `SaveCallFile` when the call exists (see [`integration.md`](../integration.md)).

**When:** when the user stops recording or the app hits the duration cap (at most 60 s).

**Headers**

| Header | Required | Value |
|---|---|---|
| `Authorization` | yes | `Bearer <accessToken>` |
| `Idempotency-Key` | yes | UUID, **one per recording attempt**, reused on every upload retry of that bytes |
| `Content-Type` | yes | `audio/mp4` |
| `X-Recording-Duration-Ms` | yes | Integer milliseconds, 1–60000 |

**Body:** raw `.m4a` bytes (AAC in MP4 container), not JSON. At most **400 KB**. The relay checks size,
the MP4 `ftyp` box, and the declared duration; it does not decode or transcode audio.

**Responses**

| HTTP | Body | Meaning | App does |
|---|---|---|---|
| **202** | `{ "recordingId", "seq", "status": "pending" }` | Accepted for attach | Show upload pending in live state (`recording.status`). |
| **200** | Same as 202, but `status` is the recording's current status | Replay: same key and same bytes | Treat as success. |
| **400** | `invalid_request` | Empty body, a body that is not an MP4 container, or a missing or bad `Idempotency-Key` / `X-Recording-Duration-Ms` | Fix client. |
| **401** | `unauthorized` | | Refresh, retry once with same key and bytes. |
| **404** | `not_found` | Not owner or unknown receipt | Stop. |
| **409** | `recording_limit` | Already has max recordings (default 1) | Do not send another. |
| **409** | `sos_closed` | SOS `closed` or `failed` | Discard local audio; cannot attach. |
| **413** | `payload_too_large` | Over 400 000 bytes | Re-encode or shorten before retry (new key if bytes change). |
| **415** | `invalid_request` | `Content-Type` is not `audio/mp4` | Fix client. |
| **422** | `idempotency_key_reused` | Same key, different bytes | Client bug: new key for new bytes. |

| Field | Meaning |
|---|---|
| `recordingId` | `rec_` + ULID |
| `seq` | 1-based sequence (pilot ships with max 1) |
| `status` | `pending` until attached or dropped (visible on live snapshot as `recording.status`) |

**What the relay does with it.** The `recordings` job attaches the audio to the Core call with
`SaveCallFile` as `{reference}-{seq}.m4a` once the call exists (a recording uploaded while the SOS is still
`queued` waits, and is checked again every 5 s). It retries 5xx, 429 and timeouts with the delivery backoff,
at most 5 attempts. `recording.status` becomes `attached` when Core has the file, or `dropped` (audio
discarded) when the call is closed first, the SOS ends `closed` or `failed`, Core refuses the file, the
attempts run out, or the SOS leaves the 24 h window with the recording still pending. A drop is final: a
dropped recording still counts toward `RECORDINGS_PER_SOS`.

**Format (app production target):** AAC in `.m4a`, mono, 16 kHz, 32 kbps, max 60 s (~240 KB/min).

---

### 4.5 `GET /v1/coverage`

The **coverage bundle**: the areas where the relay can take an SOS, with each department's name and
number. The app checks the caller's position against it **on the phone**. No authentication, no
parameters. The caller's location never leaves the phone until an SOS.

**When:** on every app open, in the background. Keep the latest bundle and its `ETag` on the device so
the check works offline.

**Headers**

| Header | Required | Value |
|---|---|---|
| `If-None-Match` | no | The `ETag` of the bundle the app holds, quotes included. |

**Responses**

| HTTP | Body | What the app does |
|---|---|---|
| 200 | The bundle (below) | Replace the stored bundle and `ETag`. Note the time. |
| 304 | none | The stored bundle is current. Note the time. |
| 429, 500, timeout, no network | error or none | Keep the stored bundle and do not note the time. Try again at the next open. |

Every 200 and 304 carries `ETag: "<version>"` and `Cache-Control: public, max-age=300`, so a change
can take up to 5 minutes to reach the app through a cache.

```json
{
  "version": "9f2c…",
  "generatedAt": "2026-12-01T09:00:00.000Z",
  "fallbackPhone": "112",
  "departments": [
    {
      "id": "bayelsa",
      "displayName": "Bayelsa 911",
      "emergencyPhone": "+15555550100",
      "geometry": {
        "type": "MultiPolygon",
        "coordinates": [[[[6.1, 4.8], [6.4, 4.8], [6.4, 5.1], [6.1, 4.8]]]]
      }
    }
  ]
}
```

| Field | Type | Meaning |
|---|---|---|
| `version` | string | Content hash. It changes when anything but `generatedAt` changes. Compare it for equality only. |
| `generatedAt` | date-time | When the relay built this bundle. **Not the bundle's age** (see below): an unchanged bundle can be days old by this field. It can differ between two answers with the same `version`. |
| `fallbackPhone` | string | The number for the "Call" button outside every covered area. |
| `departments` | array | The **active** departments, ordered by `id`. May be empty. |
| `departments[].id` | string | Stable id. Never send it with an SOS: the relay picks the department. |
| `departments[].displayName` | string | Name to show. |
| `departments[].emergencyPhone` | string | The number for the "Call" button in this area. |
| `departments[].geometry` | GeoJSON `MultiPolygon` | WGS 84, positions are `[longitude, latitude]`, at most 6 decimals. Simplified to about 150 m. Neighbouring areas keep a shared border. Inner rings are holes. |

**The app's rules**

- **Be generous.** Treat a position within about **1 km** of any covered area as covered. Prefer the
  department whose area contains the position, else the nearest one.
- **Outside that**, offer a call to `fallbackPhone`.
- **Refetch on every app open**, with `If-None-Match`.
- **Age** is the time since the app last received a 200 or a 304. A bundle older than about **24 h**
  never blocks a send. Neither does having no bundle, or no position to check yet: send the SOS and
  let the relay answer.
- **The relay's answer is final.** The check is for the screen before the tap and for offline use.
  Handle 422 and 503 from `POST /v1/sos` whatever the bundle said.

**Paused departments are not in the bundle.** A department the relay has paused (for example while
its dispatch system refuses the relay) disappears from the bundle and returns when it is resumed, so
the local check treats its area as not covered. The area still belongs to it: an SOS sent from there,
for instance with an older bundle, gets **503** `unavailable`, not 422, and is never handed to a
neighbour. On that 503, show the call button with the `emergencyPhone` of an older stored bundle if
the app still has the area, else `fallbackPhone`. A department that has not been activated yet is
not in the bundle either; routing ignores its area, so an SOS from there gets 422 unless an
active neighbour is within the allowed margin.

**Attribution.** The areas derive from GRID3 data (simplified by the relay), under CC BY 4.0. The app
must show this text, for example on its About or map screen:

> State boundaries: GRID3 NGA – Operational State Boundaries (GRID3, eHealth Africa), CC BY 4.0

---

## 5. Live status: `GET /v1/live` (WebSocket)

Upgraded WebSocket on the same host as the REST API (`GET /v1/live`). Delivers versioned snapshots
while the caller watches their SOS. Caller movement is sent on the socket and **stays on the relay**
(for distance only); it is never written to Core.

### 5.1 Connection and auth

- The upgrade is always accepted. Every refusal arrives as a **close code** on the socket (§5.4),
  never as an HTTP status, so a React Native client can read it. A plain HTTP `GET /v1/live` with no
  upgrade is a 404.
- Prefer **`Authorization: Bearer <accessToken>` on the HTTP upgrade**. A token in the URL is not read.
- If the upgrade had no `Authorization` header, the **first message within 5 seconds** must be
  `{ "type": "auth", "token": "<accessToken>" }`. No answer is sent for a good token: send your
  `subscribe` straight after it. Any other first message, or nothing within 5 s, is closed **4001**.
- A bad upgrade token (forged, malformed, expired) is closed **4001**. A token whose session has been
  revoked (sign-out, refresh-token reuse, the account deleted) is closed **4003**.
- **Re-authenticate in-band** with `{type:"auth"}` before the access token expires (15 minutes), for
  example right after each refresh. The new token must be the **same user's**; another user's is
  closed **4001**. If the token expires with no re-auth, the relay closes **4001** at its `exp`.
- Revoking the session closes its open sockets with **4003**, on every relay instance, within a moment
  of the revocation. A socket of the same user's other session (another device) stays open.
- At most **5 signed-in sockets per user per relay instance**. One more is closed **4029**. A socket
  the app has lost track of frees its place when it misses its pings (4008 after 60 s).

### 5.2 App → relay messages

Text frames of JSON, at most **8 KB** each. A bigger frame is closed **1009**. Messages are handled in
the order they arrive.

| Message | Effect |
|---|---|
| `{ "type": "auth", "token" }` | As above: the first message when the upgrade had no header, and a re-auth before each expiry. |
| `{ "type": "subscribe", "receiptId" }` | Watch one SOS. Relay answers with its snapshot and treats the SOS as watched for 60 s (fast polling). **One SOS per socket**; a second subscribe replaces the first, and no more snapshots of the first are sent. Not this user's SOS, unknown, purged, or not a receipt id → close **4004**. A `closed` or `failed` SOS → its final snapshot, then close **1000**. |
| `{ "type": "location", "lat", "lon", "accuracyM?", "capturedAt" }` | Caller position. Same rules as the SOS `location` (at most 10 minutes old, not in the future beyond 30 s of clock skew, not 0,0). Stored on the relay for the subscribed SOS while it is open, for `distanceM`; **never sent to Core**. At most one is stored every 5 s per SOS (across devices and relay instances); extras, and a fix older than the one stored, are ignored without an answer. A stored fix comes back as a new snapshot. |
| `{ "type": "ping" }` | Every **25 s**. Refreshes the 60 s watch of the subscribed SOS. Answered with `{ "type": "pong" }`. Only a `ping` counts as the heartbeat: no ping for 60 s → close **4008**. |

**Errors that keep the socket open.** The relay answers `{ "type": "error", "code" }` and does nothing
else with the message:

| `code` | When | App does |
|---|---|---|
| `bad_message` | Not JSON, a binary frame, an unknown `type`, or missing, extra or ill-typed fields. | Fix the client; do not resend as is. |
| `not_subscribed` | A `location` before any `subscribe` on this socket. | Subscribe first. |
| `invalid_location` | A `location` that fails the rules above. | Send a fresh fix. |
| `rate_limited` | More than **20 messages in 10 s** on one socket. | Slow down; the message was dropped. |
| `unavailable` | The relay could not reach its database for this message. | Send it again in a few seconds. |

Every message after auth also re-checks the session, so a revoked or expired token is closed (4003,
4001) on the next message even if the relay missed the revocation notice.

### 5.3 Snapshot (`state` message)

Relay → app: `{ "type": "state", … }` with:

```json
{
  "type": "state",
  "version": 17,
  "receiptId": "sos_01J…",
  "reference": "SOS-7KQ2",
  "status": "dispatched",
  "departmentName": "Lagos Fire and Rescue Service",
  "emergencyPhone": "112",
  "updatedAt": "2026-11-22T09:14:05Z",
  "recording": { "status": "attached" },
  "units": [
    {
      "key": "u_3f9a…",
      "type": "Ambulance",
      "status": "En Route",
      "lat": 4.9247,
      "lon": 6.2676,
      "distanceM": 3200,
      "updatedAt": "2026-11-22T09:13:58Z"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `version` | Monotonic; from `submissions.live_version`. **Replace state when `version` increases; ignore older.** |
| `status` | Same enum as the receipt ([§8](#8-what-each-sos-status-means)). |
| `departmentName` | Display name of the department handling this SOS. For a demo SOS, this is the demo intake's display name. |
| `emergencyPhone` | Callback/emergency number for the handling department. For a demo SOS, this is the demo intake's number. |
| `recording.status` | `none`, `pending`, `attached`, or `dropped` (last recording). |
| `units` | Only when `status` is `dispatched`. Unit **type**, status text, coordinates, straight-line `distanceM` (no names or call signs). Empty until a unit's Core destination is this call; until then the UI shows waiting copy (see plan D12). |
| `distanceM` | Haversine from caller's live location if under 2 minutes old, else incident location, else omitted. |
| `units[].key` | A stable opaque id for one unit (`u_` + 32 hex), the same on every snapshot, so the map can move one marker. It is not Core's unit id. |

**Freshness.** While the app is subscribed (subscribe, then a ping every 25 s), the relay reads the
call from the handling department's Core every 15 s while the department is active. For a
`dispatched` SOS it also reads units every `UNIT_POLL_INTERVAL_S` (default 10 s). When nobody has
watched for 60 s it falls back to the slow schedule (15 s received, 60 s dispatched, 5 min closed)
and stops reading units. The last units seen stay in the snapshot, each with its own `updatedAt`,
until the SOS leaves `dispatched`. The HTTP status route reads the database only and does not
count as watching.

HTTP `GET /v1/sos/:receiptId/status` returns this same object, `"type": "state"` included.

`updatedAt` is the time of the last **status** change (not of a unit or recording change; those
show in `version`).

Relay → app messages are `{ "type": "state", … }`, `{ "type": "pong" }` and
`{ "type": "error", "code" }` (§5.2). A socket never receives a `version` lower than one it has
already received for that SOS; after a relay reconnects to its database it may resend the current
snapshot with the same `version`, which the app can ignore.

### 5.4 Close codes

| Code | Meaning | App does |
|---|---|---|
| **1000** | SOS final (`closed` or `failed`). | Stop. Show final state. |
| **1009** | A frame over 8 KB. | Fix the client. |
| **1012** | Relay restarting (deploy). | Reconnect with backoff. |
| **1013** | The relay could not check the token (database unreachable). | Reconnect with backoff. |
| **4001** | No valid token in time, the token expired, or a re-auth was another user's. | Refresh session, reconnect. |
| **4003** | Session revoked. | Sign out. |
| **4004** | No such SOS for this user, or purged. | Stop. |
| **4008** | No ping for 60 s. | Reconnect. |
| **4029** | Already 5 sockets for this user on this relay instance. | Close the sockets you no longer use; reconnect with backoff. |

A socket that stops reading (more than 64 KB of snapshots unsent) is dropped without a close code
(1006). Snapshots are whole states, so nothing is lost: reconnect and subscribe again.

After the **24 h** tracking window the SOS becomes `closed`; subscribe delivers the final snapshot
then **1000**. After the **30-day** purge, subscribe yields **4004**.

### 5.5 End of stream

When `status` becomes `closed` or `failed`, the relay sends a **final snapshot** then closes with
**1000**. The app should not expect further updates for that receipt.

---

## 6. The idempotency key, retries and the outbox

### 6.1 One key per SOS

Generate one UUID when the caller presses Send, and use that exact string for every attempt of that
SOS. The relay matches **user + key** for replays and never compares bodies.

### 6.2 When to retry

| Outcome | Retry? |
|---|---|
| Timeout, no network, pin failure, 500 | Yes: outbox, same key. |
| 401 | Once, after refreshing the session, same key. |
| 400, 403, 404, 409, 410, 413, 422, 429, 503 | No. |
| 201, 202 | No. Watch live status. |

Outbox: same schedule as before (5 s, 15 s, 30 s, then every 30 s, up to **30 minutes** in the
foreground).

### 6.3 Location on retry

Refresh `location` before retrying a real SOS if the fix is more than 10 minutes old. Use the same
key so any accepted SOS keeps its original receipt and department. A demo account can retry with an address.

---

## 7. OpenAPI document

`GET /v1/openapi.json` returns OpenAPI 3.0 for the public API. Committed copy:
[`docs/openapi.json`](openapi.json).

---

## 8. What each SOS status means

| Status | Meaning | Final? |
|---|---|---|
| `queued` | Saved; not yet at dispatch. Up to 30 minutes, then `failed`. | No |
| `received` | Dispatch has a pending call. Do not say "help is coming" yet. | No |
| `dispatched` | A dispatcher has acted. Live `units` may appear. | No |
| `closed` | Call closed, or 24 h tracking window ended. | Yes for the app |
| `failed` | Never delivered. | Yes |

Only `queued`, `received` and `dispatched` count as "open" for the one-open-SOS rule.

---

## 9. Rate limits

Defaults (deployment may change). `retryAfterSeconds` says how long to wait.

| Limit | Default | Answer |
|---|---|---|
| SOS per user | 3 per 24 h | 429 |
| SOS per phone (account) | 3 per 24 h | 429 |
| SOS per network address | 10 per hour | 429 |
| Whole intake | 30 SOS per 10 min | 503 `intake_busy` |
| Status polls per receipt | 1 per 5 s | 429 |
| Any request per network address | 120 per minute | 429 |
| Live socket messages | 20 per 10 s per socket | `{type:"error", code:"rate_limited"}` |
| Live sockets | 5 per user per relay instance | close 4029 |
| Socket locations stored | 1 per 5 s per SOS | extras ignored |

The per-user, phone, network-address and whole-intake SOS limits count accepted submissions.
The HTTP request gate applies before the SOS checks and refunds requests that return
`out_of_coverage`. Demo SOS counters are separate. See [Auth limits](auth-contract.md).

---

## 10. Demo accounts

A demo account lets someone, such as an app-store reviewer outside Nigeria, run the whole SOS flow
without reaching any dispatcher. The relay's operator flags the account through the admin API. No
public endpoint, request field or intake code sets the flag or enters demo mode.

**How the app knows.** [`GET /v1/me`](auth-contract.md#44-get-v1me) returns `user.demo`. The user
objects from sign-up and sign-in do not carry it.

**The app's obligations**

- Call `GET /v1/me` after sign-up and sign-in, at every start and on return to the foreground. Keep the
  last `demo` value with the session, and clear it when the session ends.
- While `demo` is `true`, **skip the coverage check**: let the account send an SOS from anywhere, with
  or without a location.
- While `demo` is `true`, show a **permanent banner, "DEMO — no help will come"**, on every screen,
  the SOS and live-status screens included. It cannot be dismissed.

**What the relay does with a demo account's SOS**

| Topic | Behaviour |
|---|---|
| Routing | None, wherever the caller is. `intakeCode` is ignored. The SOS goes to the demo intake. |
| Dispatch | Never sent. No dispatcher sees the SOS or its recording. |
| Body | `location`, `address` or both ([§4.2](#42-post-v1sos)). |
| Status | `201 received` at once, then `dispatched` after 30 s and `closed` after 90 s by default. Status, the live socket and the recording upload work as usual. |
| Limits | Its own one-open-SOS rule and SOS limits, counted apart from real SOS. User and phone blocks still apply. |
| Strikes | None. |
| 410 `intake_disabled` | The demo intake is switched off or not configured. Nothing was saved. |

The flag is read at each SOS. If the operator clears it, the account's next new SOS is a real one; a
retry with an earlier `Idempotency-Key` still returns that earlier receipt.

---

## 11. What is deliberately not available

| Not available | Instead |
|---|---|
| Device registration (`/v1/devices/*`) | Removed in the pilot. Sign in only. |
| Attestation (`X-Attestation`) | Removed in the pilot. See plan §9 before public release. |
| `X-Status-Token` | Removed. Use the access token. |
| SMS phone verification | Not built. Numbers are unverified in Core notes. |
| Cancelling or editing an SOS | Phone the emergency number. |
| Push notifications | Live socket while watching; reconnect as needed. |
| Caller location to Core | Socket `location` only, for distance. |
| Reading Core dispatch lists | Units inferred from `GetAllUnitStatuses` only. |
