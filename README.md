# sos-relay

The relay is the only server the public SOS mobile app talks to. Signed-in users send a **one-tap SOS**; the relay routes real SOS by location, applies abuse limits, creates a **pending call** in the selected Resgrid (Core) department, accepts an optional **voice recording**, and reports call and unit status back to the app: `queued`, `received`, `dispatched`, `closed` or `failed`, plus a live snapshot (status, recording, units while watching). It holds the departments' Resgrid API keys; the app holds no secret. One Node 22 / Fastify 5 / TypeScript process, with Postgres as its only stateful dependency.

| Read this | For |
|---|---|
| [`sos-relay-PRD.md`](sos-relay-PRD.md) | What the relay does, the public API, delivery rules, limits, deployment, acceptance criteria, open risks. The source of truth for behaviour. |
| [`integration.md`](integration.md) | The contract with Resgrid Core: endpoints, auth, errors, the Core-side setup (section 10) and the live test checklist (section 11). Wins over the PRD on anything about Core. |
| [`docs/app-api-contract.md`](docs/app-api-contract.md) | **For the app team:** every endpoint the app uses, what to send, every answer and what to do with it, retries, limits, live WebSocket. The OpenAPI document is [`docs/openapi.json`](docs/openapi.json) (served at `/v1/openapi.json`, browsable as Swagger UI at `/v1/docs`; regenerate with `npm run openapi`). The `GET /v1/live` WebSocket is not in it: see the contract. |
| [`docs/live-sos-plan.md`](docs/live-sos-plan.md) | Design for the live SOS pilot: phone sign-in, one-tap SOS, recordings, live status, data model. |
| [`docs/live-sos-seams.md`](docs/live-sos-seams.md) | Module boundaries and contracts between the live-SOS slices. |
| [`docs/auth-contract.md`](docs/auth-contract.md) | **For the app:** sign-up, sign-in, sessions, `GET /v1/me`, with their own error codes. Auth is always on. Plan: [`docs/auth-implementation-plan.md`](docs/auth-implementation-plan.md). |

Also: [`sos-app-PRD.md`](sos-app-PRD.md) (the app), [`mock-core/README.md`](mock-core/README.md) (the mock Core and its `/__control` endpoints), [`.env.example`](.env.example) (every setting). [`docs/attestation-contract.md`](docs/attestation-contract.md) is **retired** (device attestation removed in the pilot).

## Status: read this before relying on anything below

Everything here is tested against the in-repo mock Core only. **Nothing has been run against a real Resgrid Core.** See [Before go-live](#before-go-live).

## Quick start (Docker Compose)

Needs Docker with Compose. This starts Postgres (with PostGIS), the mock Core, a one-shot migration, and the relay with the example intakes from `intakes.example.json` and the department definitions in `departments.local.json` (Bayelsa, pointed at the mock Core).

```sh
docker compose up --build
```

The database is Postgres 16 with PostGIS (`postgis/postgis:16-3.5-alpine`, amd64 only, emulated on arm64). A volume made by the older `postgres:16` image may not start under it: run `docker compose down -v` once to recreate it.

| What | Where |
|---|---|
| Public API | `http://localhost:3000` |
| Admin API | `http://localhost:3001` (bound to 127.0.0.1) |
| Mock Core | `http://localhost:4010` (control endpoints under `/__control`) |
| Legacy intake | `BAYELSA-SOS` |
| Dev admin token | `dev-only-admin-token-not-for-production-000000001` |

### Walk-through with curl

Needs `curl` and `jq`. On a **clean** database each run needs a **fresh E.164 phone** on sign-up (or `docker compose down -v` first). Each step uses the route schemas in `src/routes/`, `src/auth/routes/` and `src/sos/schemas.ts`.

```sh
RELAY=http://localhost:3000
MOCK=http://localhost:4010
CODE=BAYELSA-SOS
PHONE=+234802$(printf '%07d' $((RANDOM * RANDOM % 10000000)))
CAPTURED=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

# 1. The intake: department, natures (display only), whether it can take an SOS right now.
curl -s $RELAY/v1/intake/$CODE | jq

# 2. Sign up (phone + password). Keep the access token for every later step.
SIGNUP=$(curl -s -X POST $RELAY/v1/auth/signup \
  -H 'content-type: application/json' \
  -H "idempotency-key: $(uuidgen | tr 'A-Z' 'a-z')" \
  -d "{\"fullName\":\"Walk-through Caller\",\"phone\":\"$PHONE\",\"password\":\"correct horse battery staple\",\"device\":{\"platform\":\"android\",\"appVersion\":\"0.3.0\",\"installId\":\"$(uuidgen | tr 'A-Z' 'a-z')\"}}")
echo "$SIGNUP" | jq
TOKEN=$(echo "$SIGNUP" | jq -r .session.accessToken)

# 3. One-tap SOS: send a location inside the example Bayelsa coverage.
SOS_KEY=$(uuidgen | tr 'A-Z' 'a-z')
SOS=$(curl -s -X POST $RELAY/v1/sos \
  -H "authorization: Bearer $TOKEN" \
  -H "idempotency-key: $SOS_KEY" \
  -H 'content-type: application/json' \
  -d "{\"location\":{\"lat\":4.9267,\"lon\":6.2676,\"accuracyM\":12,\"capturedAt\":\"$CAPTURED\",\"source\":\"gps\"}}")
echo "$SOS" | jq
RECEIPT=$(echo "$SOS" | jq -r .receiptId)

# 4. Optional voice recording (.m4a). With ffmpeg:
# ffmpeg -y -f lavfi -i anullsrc=r=16000:cl=mono -t 1 -c:a aac -b:a 32k /tmp/sample.m4a
# Without ffmpeg, a minimal MP4 container the relay accepts (see test/recordings/fixtures.ts):
python3 -c "import struct; open('/tmp/sample.m4a','wb').write(struct.pack('>I',24)+b'ftypM4A '+b'\x00'*12+b'walk-through')"
REC_KEY=$(uuidgen | tr 'A-Z' 'a-z')
curl -s -X POST "$RELAY/v1/sos/$RECEIPT/recording" \
  -H "authorization: Bearer $TOKEN" \
  -H "idempotency-key: $REC_KEY" \
  -H 'content-type: audio/mp4' \
  -H 'x-recording-duration-ms: 1000' \
  --data-binary @/tmp/sample.m4a | jq

# 5. Live snapshot (database only; same shape as the WebSocket). Do not poll faster than once per 5 s.
curl -s "$RELAY/v1/sos/$RECEIPT/status" -H "authorization: Bearer $TOKEN" | jq

# 6. What the relay created in the mock Core: one pending call (InitialState 8).
curl -s $MOCK/__control/calls | jq '.[0] | {CallId, State, InitialState, Name, ExternalId, ReferenceId}'

# 7. Play dispatcher: dispatch that call in the mock (state 0; 1 to 7 are the close variants).
CALL_ID=$(curl -s $MOCK/__control/calls | jq -r '.[0].CallId')
curl -s -X POST $MOCK/__control/calls/$CALL_ID/state -H 'content-type: application/json' -d '{"state":0}'

# 8. Optional: script units heading to this call for GetAllUnitStatuses (see mock-core/README.md).
curl -s -X PUT $MOCK/__control/unit-statuses -H 'content-type: application/json' \
  -d "[{\"UnitId\":214,\"Type\":\"Engine\",\"State\":\"En Route\",\"DestinationType\":2,\"DestinationId\":$CALL_ID,\"Latitude\":4.9267,\"Longitude\":6.2676}]"

# 9. The status poller reads Core every 15 s while a call is `received`, then every 60 s while `dispatched`
# (faster while the app watches on GET /v1/live; see docs/app-api-contract.md).
sleep 20
curl -s "$RELAY/v1/sos/$RECEIPT/status" -H "authorization: Bearer $TOKEN" | jq

# 10. Recording attach uses the same worker loop as delivery; give it a few seconds, then check Core files.
sleep 5
curl -s "$MOCK/__control/files?callId=$CALL_ID" | jq
```

Expected: step 3 returns HTTP 201 with `"status": "received"` and **no** `statusToken`; step 6 shows one call with `InitialState` 8; step 9 shows `"status": "dispatched"` and a snapshot with `"type": "state"`, `version`, and `recording.status`. A **user** may have one open SOS at a time (`queued`, `received` or `dispatched`), so a second step 3 with a new key returns 409 until the first is closed: dispatch then close it in step 7 with `{"state":1}` and wait for `"status": "closed"`, or sign up again with a new phone. `units` in the snapshot are filled only while the caller is **watching** (WebSocket subscribe and ping); over HTTP-only curl they stay empty even after step 8.

To try the demo flow, configure a demo intake and flag the user as a [demo account](#demo-accounts): their SOS answers `received` at once and never touches the mock Core, then moves to `dispatched` after 30 s and `closed` after 90 s.

Stop with `docker compose down` (add `-v` to drop the database).

## Location routing

The relay matches real fixes to the coverage of active and paused departments in PostGIS (a
paused department keeps its area, so its callers get 503; inactive ones cover nothing). Within coverage, it uses
`ST_Covers`, including the boundary. Outside coverage, it picks the nearest eligible department
using geography distances in metres, capped by location accuracy and the department's margin.
Shared boundaries and exact distance ties use the department ID in ascending order.

For each new real SOS, the relay stores the department, whether the fix was inside or matched by
margin, and the outside distance in metres for a margin match. `routing_version` is the SHA-256
of the parsed department definitions sorted by ID, including their resolved GeoJSON, and
`MAX_MARGIN_M`. Existing and demo submissions have null routing metadata.

Delivery and recording attachments use the stored department. The delivery worker runs one lane
per department: one Core call at a time per department, and at most `CORE_HOST_MAX_IN_FLIGHT`
calls in flight per Core host across the departments sharing it. Both caps are advisory locks
taken in the transaction that claims the submission, so they hold across relay instances. A slow
or failing Core holds up only its own department. A 401/403 pauses only that department, pause and
resume are per department (`/admin/v1/departments/:id/pause`, `/resume`), and the burst breaker
counts per department. Startup and hourly checks and availability are per department too (see
[Department lifecycle and checks](#department-lifecycle-and-checks)). A real intake has no location,
so `GET /v1/intake/:code` says `available: true` while any department can take an SOS. Status and
unit polling use each department's own Core, and the 15 s `GetCall` floor is enforced per SOS
across relay instances.

## Coverage bundle

`GET /v1/coverage` (public, [PRD section 18.5](sos-relay-PRD.md#185-coverage-bundle-get-v1coverage))
gives the app the active departments' names, emergency numbers and areas, plus `fallbackPhone`, so it
can check coverage on the phone. The app's rules are in
[`docs/app-api-contract.md`](docs/app-api-contract.md) §4.5.

The areas of all defined departments are simplified together to about 150 m with
`ST_CoverageSimplify`, which needs **PostGIS 3.4 or later built with GEOS 3.12 or later**.
Coordinates are then rounded to six decimals. Neighbours keep one shared border only where their
definitions use the same vertices along it; where they differ, the two simplified borders can drift
apart by about the tolerance.

`version` hashes the content and is the `ETag`; a matching `If-None-Match` gets a 304, and shared
caches may keep an answer for 5 minutes. Each instance caches the built bundle and checks on every
request which areas are synced and active, so a pause or resume through any instance shows at once.
A paused department is left out of the bundle, although routing still answers 503 in its area.

## Local development (no Docker for the app)

Node 22 and npm. Postgres is needed for the tests and to run the relay.

```sh
npm ci
npm run typecheck        # tsc --noEmit
npm run lint             # biome check .
npm run format           # biome check --write .
npm test                 # vitest run
npm run mock-core        # mock Core on :4010 (PORT, MOCK_CORE_API_KEY override)
npm run openapi          # regenerate docs/openapi.json after changing a route schema (a test fails if it is stale)
npm run migrate:dev      # apply migrations to DATABASE_URL
npm run dev              # relay with file watching (reads the environment; see .env.example)
npm run build && npm start   # compiled build, as in the Docker image
```

**Tests and Postgres.** The suite starts one throwaway `postgis/postgis:16-3.5-alpine` container (Postgres 16, PostGIS 3.5, GEOS 3.14) through Testcontainers, so **Docker must be running**. The image is published for amd64 only; on an arm64 machine Docker runs it under emulation, which is slower but works. To use a database you already have instead, set `TEST_DATABASE_URL` (it needs the PostGIS extension available, and the tests empty its tables, so never point it at data you care about):

```sh
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/relay_test npm test
```

`test/e2e/` wires the real public app, the real Core client, the mock Core and Postgres together; only the clock is fake. `npx vitest run test/e2e` runs just those.

## Configuration

[`.env.example`](.env.example) documents every variable and its default; `src/config.ts` is the source of truth, and the process exits at startup with every problem listed if a required value is missing or malformed. The ones that matter most:

| Variable | Why it matters |
|---|---|
| `DATABASE_URL` | Required. The only stateful dependency. |
| `DEPARTMENTS_FILE` | The department definitions (default `departments.json`, in the image). See [Departments](#departments). |
| One API key variable per department | Named by the definition's `apiKeyEnv` (for Bayelsa, `BAYELSA_CORE_API_KEY`). Must start with `rgk_`, 40 to 100 characters. The relay refuses to start without it. The old `RESGRID_*` variables are gone; if any is still set the relay logs a warning and ignores it. |
| `MAX_MARGIN_M` | Default 2000 m, also capped by location accuracy. The definition's `maxMarginM` overrides it for that department. A value of 0 disables the margin. |
| `CORE_HOST_MAX_IN_FLIGHT` | Default 4. Delivery calls in flight at once per Core host (base URL origin), across the departments sharing it. Each department makes one call at a time regardless. |
| `FALLBACK_EMERGENCY_PHONE` | Default `112`. Returned as `fallbackPhone` on a 422 `out_of_coverage` and in the coverage bundle. |
| `INTAKES_JSON` or `INTAKES_FILE` | The intakes (see `intakes.example.json`). `INTAKES_JSON` wins when both are set. |
| `PHONE_HASH_SECRET`, `ADMIN_TOKEN` | At least 32 bytes each (`openssl rand -hex 32`). Changing the first orphans existing phone strikes and blocks. |
| `AUTH_TOKEN_SECRET` | Required, at least 32 bytes (`openssl rand -hex 32`). Auth is always on: the SOS routes need the signed-in user's access token. It signs access tokens and derives refresh tokens and live unit keys: changing it signs every user out. |
| `SOS_NATURE_TEXT` | The Nature of every SOS call in Core (default `SOS – caller recording to follow`), at most 200 characters. The caller sends no nature: the recording carries what happened. |
| `RECORDINGS_PER_SOS` | Voice recordings one SOS may hold (default `1`, at least 1). A further upload is refused with 409 `recording_limit`. |
| `LIMIT_SOS_PER_USER_PER_24H`, `LIMIT_SOS_PER_PHONE_PER_24H`, `LIMIT_SOS_PER_IP_PER_HOUR` | Abuse limits (defaults 3, 3, 10). One open SOS per user (demo and real counted separately). See [`docs/app-api-contract.md`](docs/app-api-contract.md) §9. |
| `CLIENT_IP_HEADER` | Header holding the caller's address. Unset locally. On Railway: `x-real-ip`. Wrong value means every caller shares one IP and the per-IP limits misfire. |
| `ALERT_WEBHOOK_URL` | Central webhook that receives every alert. Unset means only configured department webhooks receive department alerts; all alerts are still logged. |
| `RUN_JOBS` | `false` runs the HTTP servers only (jobs elsewhere). |
| `UNIT_POLL_INTERVAL_S` | Seconds between `GetAllUnitStatuses` calls per department (default 10, at least 1). One call covers the department's watched, dispatched SOS. |

## Departments

Each Resgrid department the relay serves has a **definition in the repo** ([PRD section 18.2](sos-relay-PRD.md#182-department-definitions)), reviewed in PRs and baked into the image: `departments.json` (production) and `departments.local.json` (docker-compose, Core = the mock). A definition holds:

| Field | Notes |
|---|---|
| `id` | Stable slug, e.g. `bayelsa`. Stored with every SOS the department handles. |
| `displayName`, `emergencyPhone` | Shown to callers in the coverage bundle and the live snapshot. The legacy intake endpoint still takes its own from the intake file. |
| `coreBaseUrl` | The department's Core, without `/api/v4`. |
| `apiKeyEnv` | Name of the env var holding the department's Core API key. The key is never in the repo. |
| `apiKeyExpiresOn` | `YYYY-MM-DD`. Core has no endpoint to read a key's expiry, so the definition gives it; the relay warns at 30 and 7 days. |
| `callTypeName`, `priorityId` | Must match Core exactly (the type name is case-sensitive). A mismatch makes the department unavailable. |
| `maxMarginM`, `alertWebhookEnv` | Optional. Routing margin override and the env var holding a department alert webhook (used by later releases; a named webhook variable must be set). |
| `geometry` | `{ "grid3State": "BY" }` uses the full GRID3 state. For a custom area, use `{ "withinGrid3State": "BY", "file": "departments/<id>.geojson" }` or supply `geojson` inline. Provide a GeoJSON Polygon or MultiPolygon as a geometry, Feature, or one-feature FeatureCollection. File paths are relative to the definitions file. |

At boot every instance syncs the GRID3 reference layer and department definitions into PostGIS under an advisory lock. Boot fails for an unknown state code, a custom area outside its claimed state plus a 50 m buffer, a missing or malformed department API key, geometry that cannot be repaired, or overlap above 10,000 m² between any two defined departments. PostGIS repairs invalid custom geometry where possible and the relay logs a warning naming the department. Department lifecycle and check results live in `department_state`. A new department starts `inactive`; an existing one keeps its state.

To carve a smaller department out of a parent, make one PR that adds the new department definition and changes the parent's geometry to leave a hole for it. Deploy that change, then activate the new department right after deployment; until activation, the carved-out area has no active coverage.

Production and Docker Compose use the GRID3 Bayelsa boundary (`BY`). Before deploying, set the production Core base URL, call type, priority ID, key expiry, and emergency phone in `departments.json`.

State boundaries: GRID3 NGA – Operational State Boundaries (GRID3, eHealth Africa), CC BY 4.0

Run `npm run grid3:import` to regenerate `data/grid3/states.json` from the committed download. The importer verifies the SHA-256 pinned in the script, rounds coordinates to six decimal places, removes consecutive duplicate vertices, and closes rings. It writes one record per state in code order. Run `npm run grid3:import -- --check` to verify that the import reproduces the committed file byte for byte. Download and license details are in [GRID3 source provenance](data/grid3/SOURCE.md).

### Department lifecycle and checks

`inactive` → `active` ⇄ `paused` ([PRD section 18.6](sos-relay-PRD.md#186-per-department-operation)).

| Lifecycle | Takes SOS | How it changes |
|---|---|---|
| `inactive` | No, and covers nothing: a fix inside it gets `out_of_coverage`, or goes to a neighbour within the margin. | A newly defined department starts here. `POST /admin/v1/departments/<id>/activate` makes it `active`. |
| `active` | While available (below). | A 401/403 from its Core, or `.../pause`, makes it `paused`. |
| `paused` | No: it keeps its area and its callers get 503. | `.../resume`. |

Each department is checked against **its own Core**, with its own key: at activation, at start and then hourly, unless paused.

| Check | Passes when |
|---|---|
| `core_reachable` | Core answers each of the three reads below. |
| `key_accepted` | Core does not answer 401 or 403. |
| `call_type` | A call type is named exactly `callTypeName`. |
| `priority` | Priority `priorityId` exists and is not deleted. |
| `field_policy` | The new-call field policy requires nothing the relay cannot send. |
| `key_expiry` | `apiKeyExpiresOn` is after today (the key is taken to stop at 00:00 UTC on that date). |

- **Activation** is refused with 409 `startup_check_failed` until every check passes. The body names each failure: `{"error": {...}, "failedChecks": [{"check": "call_type", "detail": "..."}]}`. Reading stops at the first refused or unanswered request, so a bad key costs one request. A successful activation records the check, so the department is available at once. Activating an `active` department is a 200 that calls nothing; a `paused` one is 409 `department_paused` (use resume).
- **A failed check** on an `active` department makes only that department unavailable (503) and raises a critical alert; a 401/403 pauses only it. On an `inactive` department the result is recorded and logged, with no critical alert and no pause, and a refused key is tried again an hour later. Key expiry warnings are sent for every department.
- **An unreachable Core** records nothing and is retried after 1, 2, 4, 8, then every 15 minutes. The department stays available while its last good check is under 24 hours old.
- **Boot never fails on a Core check.** A department that fails is unavailable; the others serve. Only the sync above (and invalid configuration) stops the process. Checks are a background job: with `RUN_JOBS=false` that instance runs none and relies on another instance (activation still checks).

## Auth

Phone sign-in is always on. The same **access token** goes on `POST /v1/sos`, status, recording, and the live WebSocket (`Authorization: Bearer`). Endpoints: `POST /v1/auth/signup`, `POST /v1/auth/signin`, `POST /v1/auth/refresh`, `POST /v1/auth/signout` and `GET /v1/me`, specified in [`docs/auth-contract.md`](docs/auth-contract.md) (section 7 is the acceptance checklist, walked by `test/e2e/auth.e2e.test.ts`). Sign-in: 20 attempts per hour per client IP and **10 per hour per phone** (E.164, counted by keyed hash).

- **One credential on the emergency path.** The access token (15 minutes) is what SOS, status, recording and live status use. There is no device token or `X-Status-Token`.
- **Own error codes.** Auth endpoints use the codes in the auth contract; SOS routes use [`docs/app-api-contract.md`](docs/app-api-contract.md).
- **OpenAPI.** `docs/openapi.json` documents auth and SOS under the `accessToken` security scheme.
- **Data retention.** Accounts are **not** purged: every pilot account is deleted by an operator before a public release (contract section 8). The purge job deletes refresh tokens 7 days after they expire or are revoked, sign-up idempotency records and phone attempt records 24 hours after they are created, and sign-in attempt records 1 hour after they are created. SOS data keeps its 30 days.

## Live status (WebSocket)

**`GET /v1/live`** is a WebSocket that pushes versioned snapshots of one SOS while the caller watches it ([`docs/app-api-contract.md`](docs/app-api-contract.md) §5 has the messages, error codes and close codes). The app authenticates with `Authorization: Bearer` on the upgrade (or a first `{type:"auth"}` message within 5 s), re-authenticates in-band before the 15-minute token expires, sends `subscribe` with its `receiptId`, a `ping` every 25 s and its `location`. Each subscribe and ping marks the SOS watched for 60 s, which switches on fast Core polling and unit positions. **`GET /v1/sos/{receiptId}/status`** returns the same snapshot over HTTP but does not count as watching.

- **Fan-out.** Every change the snapshot shows bumps `live_version` and sends `NOTIFY sos_live` in its transaction. Each instance holds one dedicated `LISTEN` connection (application name `sos-relay-live`, outside the pool, opened with its first socket), reads the snapshot once per notification and sends it to its sockets for that SOS; a socket never gets a lower version than it already has. If that connection drops it reconnects with backoff (0.5 s doubling to 30 s) and re-pushes every snapshot. This works on one instance and on several with no change.
- **Revocation.** A trigger on `token_families` (migration 008) sends `NOTIFY session_revoked` with the family id inside every transaction that revokes or deletes a session (sign-out, refresh-token reuse, account deletion, an operator's SQL); every instance closes that session's sockets with 4003. Each message on a socket also re-checks the token and session, as a backstop.
- **Caller location** is stored on the submission (`live_lat`, `live_lon`, `live_at`) for `distanceM` only, at most one fix per 5 s per SOS (enforced in the `UPDATE`, so across instances), and never sent to Core. Tokens and locations are on the log redaction list.
- **Limits.** Frames of at most 8 KB (bigger: close 1009); 20 messages per 10 s per socket; 5 signed-in sockets per user per instance (one more: close 4029); a socket with more than 64 KB unsent is dropped. These are constants in `src/live/socket.ts`, not environment variables.
- **Deploys.** On shutdown every socket is closed with 1012 (the app reconnects with backoff) before the database pool closes.

## Deploying on Railway

Follows [PRD section 14](sos-relay-PRD.md#14-deployment-railway). The repo carries a multi-stage `Dockerfile` and `railway.json` (Dockerfile build, pre-deploy migration `node dist/src/db/migrate.js`, health check `/healthz`). Nothing here has been deployed yet.

1. **Core first.** Do the Core-side setup below, so you have the key, call type name and priority id.
2. **Create the project and a Postgres service.** The relay needs the **PostGIS** extension (migration 009 runs `CREATE EXTENSION postgis`): use a Postgres image that ships it, such as Railway's PostGIS template or `postgis/postgis:16-3.5`, and a database user allowed to create the extension. Note the backup setting in step 8.
3. **Create the relay service from this repo.** Railway uses `railway.json`: builds the Dockerfile, runs the migration as a pre-deploy step (never at boot), and checks `/healthz`.
4. **Set the variables** on the relay service (secrets as secret variables):
   - `DATABASE_URL` = reference to the Postgres service's `DATABASE_URL`.
   - `NODE_ENV=production`.
   - One API key per department, named by the definition's `apiKeyEnv` (`BAYELSA_CORE_API_KEY`). Core's base URL, call type, priority id and key expiry are in `departments.json`, not variables. Remove the old `RESGRID_*` variables.
   - `INTAKES_JSON` = the intakes array on one line. Do **not** set `INTAKES_FILE` (the image has no intakes file).
   - `CLIENT_IP_HEADER=x-real-ip` (Railway's edge sets it and does not send `X-Forwarded-For`).
   - `AUTH_TOKEN_SECRET`, `PHONE_HASH_SECRET`, `ADMIN_TOKEN`, and `ALERT_WEBHOOK_URL`.
   - Leave `PORT` to Railway; leave `HOST` unset (it defaults to `::`, which Railway's private network needs). `ADMIN_PORT` defaults to 3001 and must differ from `PORT`.
5. **Static outbound IP, then the key allowlist.** Enable Railway's static outbound IPs on the relay service (Pro plan), then put those addresses in the Resgrid key's IP allowlist. They change if the service moves region and may be shared with other Railway customers, so the allowlist narrows where a leaked key works but does not tie it to this service alone. Core caches key changes for up to 60 seconds.
6. **Public domain.** Add a domain to the relay service targeting `PORT`. Railway issues and renews a Let's Encrypt certificate; the app pins the ISRG Root X1 and X2 public keys, not the relay's (PRD section 10.2). Do not add a public domain or TCP proxy for `ADMIN_PORT`.
7. **Check it.** A department added after the first deployment must be activated (see [Admin API](#admin-api)). `GET https://<domain>/healthz` returns 200. `GET https://<domain>/v1/intake/<code>` should show `"available": true` once the startup checks have passed (the real intake is unavailable until a check against Core has succeeded; see PRD section 6.4).
8. **Backups.** Set Postgres backup retention to **30 days or less**. The relay deletes data after 30 days; a longer-lived backup breaks that promise (PRD section 10.5).
9. **Admin API.** It is reachable only on the private network (`<relay service>.railway.internal:3001`). Run admin commands from inside it: from another service in the same project, or from a shell in the relay container. The image is `node:22-slim`, which has no `curl`, so from a shell in that container use Node:
   ```sh
   node -e 'fetch("http://localhost:3001/admin/v1/health",{headers:{authorization:"Bearer "+process.env.ADMIN_TOKEN}}).then(r=>r.text()).then(console.log)'
   ```
10. **Two instances** are safe (workers claim rows with `FOR UPDATE SKIP LOCKED`). Jobs may run on one or both; `RUN_JOBS=false` makes an HTTP-only instance.

### Core-side setup

From [`integration.md` section 10](integration.md#10-core-side-setup-configuration-only); a department admin does this once in the Resgrid web UI:

1. Create a call type named exactly as the definition's `callTypeName` (for example `Public SOS`).
2. Pick the call priority for SOS calls; note its numeric id (the definition's `priorityId`). It is also visible through `GetAllCallPriorites`.
3. Security, API Keys: create a key with scopes **`calls.create`, `calls.read`, `calls.update`, `units.read`, `reference.read`** only. Set the IP allowlist to the relay's egress IP. Set an expiry of 730 days or less and record the date as the definition's `apiKeyExpiresOn`.
4. Review the new-call field policy ([integration.md section 7](integration.md#7-required-field-policy-get-callsgetnewcallfieldpolicy)). If it requires `what3words`, `incidentId` or `destinationPoi`, the relay cannot meet it and the intake stays unavailable.
5. Confirm the department's managing user is allowed to create calls (true by default for a department admin).

## Operating it

### Admin API

Port `ADMIN_PORT` (default 3001), never public. Every request needs `Authorization: Bearer <ADMIN_TOKEN>`. Examples use the Compose dev token:

```sh
A=http://localhost:3001
H="authorization: Bearer dev-only-admin-token-not-for-production-000000001"

# Health: `paused` (any department), `available` (every active or paused department can take an
# SOS, and there is one), total queue figures, and the department list below.
curl -s $A/admin/v1/health -H "$H" | jq

# Each department: lifecycle, availability and why, pause reason, last check, required fields, key
# expiry, queue depth, oldest queued age and open SOS.
curl -s $A/admin/v1/departments -H "$H" | jq

# Activate a new (inactive) department. Runs its checks against its own Core first; 409 names
# what failed. See "Department lifecycle and checks".
curl -s -X POST $A/admin/v1/departments/bayelsa/activate -H "$H" | jq

# Pause one department's delivery by hand (optional JSON body {"reason": "..."}). Other
# departments keep delivering. An unknown department id is 404; an inactive one is 409.
curl -s -X POST $A/admin/v1/departments/bayelsa/pause -H "$H" -H 'content-type: application/json' -d '{"reason":"maintenance"}' | jq

# Resume one department: asks that department's Core (GetNewCallFieldPolicy) whether its key
# works; stays paused if it does not.
curl -s -X POST $A/admin/v1/departments/bayelsa/resume -H "$H" | jq

# One submission by its reference (no personal data).
curl -s $A/admin/v1/submissions/SOS-7KQ2 -H "$H" | jq

# Blocks: list, add (by user id or phone number), remove.
curl -s $A/admin/v1/blocks -H "$H" | jq
curl -s -X POST $A/admin/v1/blocks -H "$H" -H 'content-type: application/json' \
  -d '{"phone":"+2348012345678","reason":"repeat hoax","days":30}' | jq
curl -s -X POST $A/admin/v1/blocks -H "$H" -H 'content-type: application/json' \
  -d '{"userId":"0b6f3a4e-8d2c-4f1a-9e7b-5c3d2a1f0e9d","reason":"repeat hoax","days":30}' | jq
curl -s -X DELETE $A/admin/v1/blocks/<block id> -H "$H" | jq

# Erase submissions by phone number or by reference.
curl -s -X POST $A/admin/v1/erasure -H "$H" -H 'content-type: application/json' -d '{"reference":"SOS-7KQ2"}' | jq

# Prometheus metrics.
curl -s $A/metrics -H "$H"
```

Activate, pause and resume answer `{department, lifecycle, paused, pausedReason, pausedAt}`; an unknown department id is 404. Resume returns 409 `core_auth_failed` if the department's Core still refuses its key, and 503 `core_unreachable` if that Core cannot be reached. The old global `POST /admin/v1/delivery/pause` and `/resume` are gone (404).

### Demo accounts

For app-store reviewers and production smoke tests ([PRD §18.8](sos-relay-PRD.md#188-demo-accounts)). Every SOS from a demo account goes to the demo intake, wherever the caller is: no routing, location optional, never sent to Core, its own limits, no strikes. `intakeCode` in a request never selects demo mode; only this flag does.

1. Configure one intake with `"demo": true` in `INTAKES_FILE` or `INTAKES_JSON`, next to the real one. Without an enabled demo intake, a demo account's SOS is refused with 410.
   ```json
   { "code": "DEMO-SOS", "displayName": "Demo", "emergencyPhone": "112", "demo": true,
     "natures": [{ "id": "other", "label": "Other" }] }
   ```
2. Sign the account up in the app as usual. Its user id is `user.id` in the sign-up, sign-in and `GET /v1/me` responses.
3. Set the flag, and clear it when the account should send real SOS again. Both calls can be repeated, answer `{"userId", "demo"}`, and return 404 for an unknown user.
   ```sh
   curl -s -X POST $A/admin/v1/users/<user id>/demo -H "$H" | jq
   curl -s -X DELETE $A/admin/v1/users/<user id>/demo -H "$H" | jq
   ```

**Never flag the account of someone who may need real help:** their SOS reaches nobody. An SOS already accepted keeps its kind when the flag changes.

### Alerts

The central outbound webhook (`ALERT_WEBHOOK_URL`) receives every alert. A department may also configure the env var named by its `alertWebhookEnv`; its webhook receives alerts for that department. Department alerts include `department` in the body `{severity, code, text, reference, receiptId, department, at}`. The `text` field works as-is in Slack and Discord. An alert code is sent at most once per 15 minutes per department (or globally for alerts without a department), except a failed submission, which always sends. Every alert is also a log line.

| Code | Severity | Meaning | What to do |
|---|---|---|---|
| `delivery_paused` | critical | Core answered 401 or 403 to `SaveCall` or `SaveCallFile` (or an operator paused). Only that department pauses, and the alert names it: it receives no Core calls, and its callers get 503 (it keeps its area; nobody is routed to a neighbour). Other departments keep delivering. If the 401/403 came during a caller's own request, that caller was answered 503 too and the SOS was marked `failed` (never delivered, even after resume; `GET /admin/v1/submissions/<reference>` shows `failure_reason: not sent: ...`). SOS already answered 202 `queued` wait, and fail at 30 minutes unless delivery resumes first. Repeats every 15 minutes while paused. | Find out why Core refuses the key: expired, revoked, wrong environment, relay egress IP not in the key's allowlist, or the key lacks `calls.create` / `calls.update` (403). Fix the key (a new key means updating the department's key variable, e.g. `BAYELSA_CORE_API_KEY`, and redeploying). **Then** `POST /admin/v1/departments/<id>/resume`. Do not resume before the key is fixed: repeated unrecognised keys can trip Core's lockout. |
| `field_policy_unmeetable` | critical | A department's field policy in Core requires `what3words`, `incidentId` or `destinationPoi`. That department is unavailable. The alert names it. | Change the field policy in Resgrid. The next hourly check clears it. |
| `core_reference_mismatch` | critical | A department's call type name or priority id was not found in its Core. That department is unavailable. The alert names it. | Fix `callTypeName` / `priorityId` in the department's definition (`departments.json`) or the data in Resgrid. |
| `intake_breaker_tripped` | critical | More than 30 SOS in 10 minutes (defaults) for one department: that department refuses new SOS with 503; other departments are not affected. The alert names the department. | Check for a flood or a hoax campaign; see the blocks API. It clears as the window passes. |
| `submission_failed` | high | A submission ended `failed`, for example it was not delivered within 30 minutes. The caller was told, and should have phoned. | Look it up with `GET /admin/v1/submissions/<reference>`; find why Core was unreachable. |
| `core_rejected_call` | high | Core rejected a `SaveCall` with a 4xx; it is not retried. A message like `Required call fields are missing: ...` is a field-policy problem. | Fix the Core configuration or the relay mapping; this is a configuration problem or a relay bug. |
| `recording_rejected` | high | Core rejected `SaveCallFile` for a recording; the audio was dropped. | Check the call is still active, the key has `calls.update`, and Core's file limits. |
| `recording_dropped` | warning | A recording was dropped: it could not be attached after repeated retries, or Core answered "call closed" (400, or 200 `not_found`) while the relay still saw the call as open. | Look up the SOS reference. If no dispatcher closed that call, Core is refusing the file for another reason (size, body): check `SaveCallFile` against the live checklist. |
| `resgrid_key_expired` | critical | A department's `apiKeyExpiresOn` has passed while Core still accepts the key. That department is unavailable. | Issue a new key, update the variable and the expiry date (or correct a wrong date), redeploy. |
| `resgrid_key_expiring` | warning | A department's key expires within 30 days, again within 7, and once it has expired; at most once a day per stage. | Issue a new key, update the variable and the expiry date, redeploy. |
| `unknown_call_state` | warning | Core returned a call `State` the relay does not know; the status is left unchanged. | Check which state it is; it may need adding to the mapping. |
| `queue_backlog` | warning | Queue depth or oldest queued age is over the threshold (`QUEUE_DEPTH_WARN`, `OLDEST_QUEUED_WARN_S`). | Check Core health; see `delivery_paused`. |
| `automatic_block` | warning | A **user** was blocked after repeated unfounded or false-alarm closures, or such a block was lifted because a closure was reversed in Core. | Review it; unblock through the blocks API if it was a real caller (PRD risk R5). |
| `phone_hoax_threshold` | warning | A phone number reached `HOAX_STRIKES_TO_BLOCK` unfounded or false-alarm closures. It was **not** blocked: phone numbers are unverified, so a hoaxer could use another account. The alert names the SOS reference, never the number. | Look the reference up in Resgrid, review the calls, and block the user or number through the blocks API only if warranted (PRD section 9.2). |

### Metrics

`GET /metrics` on the admin port (Prometheus text format), behind the admin token. Department-scoped metrics use only stable department IDs: submissions by outcome, Core calls by endpoint and result, Core latency, queue depth, oldest queued age and delivery-paused state; the burst-breaker refusal also carries its department. Other counters include rate-limit refusals by rule, `auth_signups_total` (created, replay), `auth_signins_total` (success, invalid_credentials, rate_limited), `auth_refreshes_total` (rotated, grace, reuse_detected, revoked, invalid, rate_limited), `auth_signouts_total` (revoked, noop), `recordings_uploaded_total` (accepted, replay, recording_limit, sos_closed, key_reused), `recordings_attached_total`, and `recordings_dropped_total` by reason (`call_closed`, `sos_closed`, `sos_failed`, `attempts_exhausted`, `core_rejected`, `window_ended`, `no_bytes`). The `POST /v1/sos` latency histogram is global. Metrics and logs carry no phone number, name, coordinate, recording bytes or free text.

The attach worker (`recordings` job) sends each stored recording to Core with `SaveCallFile` once the call exists; a Core 401/403 on attach pauses that department's delivery like `SaveCall` does.

## Before go-live

None of this is done. Do not point a public app at this relay until each item is ticked.

1. **Live checklist against a real Core.** [`scripts/live-checklist.ts`](scripts/live-checklist.ts) automates [`integration.md` section 11](integration.md#11-integration-test-checklist) against a real Resgrid **test** department. It **creates real pending calls** in the department the key belongs to, and Core's API offers the relay no way to delete them, so you must close or delete them by hand. It needs an explicit flag:
   It reads Core's base URL, the call type and the priority id from the department's definition (`departments.json`, or `DEPARTMENTS_FILE`; pick one with `--department <id>` when several are defined), and the key from the env var the definition names, from the shell or from `.env` in the repo root (the shell wins):
   ```sh
   npm run live-checklist -- --yes-create-test-calls                    # interactive: asks you to dispatch, close, delete, paste throwaway keys
   npm run live-checklist -- --yes-create-test-calls --no-interactive   # skips every item that needs a human
   ```
   Items that need a human or another key (no notification sent, a key without `calls.create`, an address outside the IP allowlist, revoking a key, changing the field policy, dispatching and closing a call) are printed as manual steps; a `--no-interactive` run leaves them **unproven**. It also records the two measurements the PRD wants: what `GetCall` returns for a deleted call, and the longest `Name`, `Nature`, `Address` and `Note` Core accepts, and exercises `SaveCallFile` and `GetAllUnitStatuses`. It has been run only against the mock Core.
2. **Acceptance criteria.** Walk through [PRD section 15.3](sos-relay-PRD.md#153-acceptance-criteria) (AC1 to AC16) in the deployed environment, including killing the process and restarting, and a Core 401.
3. **Before a public release** ([`docs/live-sos-plan.md`](docs/live-sos-plan.md) §9): SMS phone verification before a Core-bound SOS; app attestation (or equivalent) bound to the user session on store builds; run **two relay instances** against one database and verify jobs and live fan-out; re-check decision **D11** (live unit positions to the public) with the department; Core backlog (key-readable dispatch list for a call, narrow endpoint for caller movement without full `EditCall` replace).

### Open risks, not yet verified

From [PRD section 17](sos-relay-PRD.md#17-risks-and-open-items), updated for the live pilot where noted:

- **R2 Not run against a real Core.** Everything passes against the mock, which was written from `integration.md`, not from a real instance. Where the two differ, Core wins.
- **R3 Core text length limits are unknown.** The live checklist measures them.
- **R4 Deleted calls.** What `GetCall` returns for a deleted call is unverified. The relay maps both plausible answers to a sensible status.
- **R5 Automatic user blocks can lock out a real caller.** Two unfounded closures block the **user** for 30 days; tune `HOAX_STRIKES_TO_BLOCK` (0 = no automatic blocks and no strike alerts) and review during the pilot. Phone numbers are never blocked automatically.
- **R6 24-hour forced close.** A call still active after 24 hours shows as closed in the app.
- **R7 Phone numbers are unverified.** The per-phone limit and manual phone blocks affect the account phone; SMS verification is required before a public release (plan §9). Phone strikes only alert (`phone_hoax_threshold`).
- **R8 Shared static egress IP.** See Railway step 5.
- **R9 Single department.** A second department needs a schema migration and per-department config.
- **Live unit positions (D11).** Showing unit coordinates to the public caller is a pilot decision to re-validate before general release.
