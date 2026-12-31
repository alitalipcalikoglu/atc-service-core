# atc-service-core

Shared cross-cutting infrastructure for the [atc-web](https://github.com/alitalipcalikoglu?tab=repositories) services: config parsing, a SQLite base class, audit-event forwarding, API-key auth, an outbound SSRF guard/signer/HTTP transport, graceful process shutdown, and small Fastify helpers. No domain logic, no service orchestration, no app factory — every service still owns its own `Fastify(...)` instance, schema, and business rules.

## Why this exists

Every atc-web service is its own independent repository (`atc-web/<name>/`, copy the folder, `npm ci`, run). That independence is deliberate, but it meant roughly 450 lines of identical or near-identical infrastructure code were copied into each one — a change to the audit-retry policy needed a commit in 11 repositories. This package extracts exactly the parts that really are identical or safely parameterizable, and leaves everything with real per-service behavior (differing key formats, differing shutdown order, differing signing schemes) where it was. Adopted by all 12 stateful services (ratelimit, geo, search, flags, shortlink, audit, media, notify, scheduler, webhook-out, auth, console). See each source repository's `docs/READINESS.md` for what that service specifically adopted.

## Boundaries

**Purpose:** shared, generic cross-cutting infrastructure — config parsing, a SQLite base class with migration/backup mechanics, audit-forwarding client, API-key auth, outbound HTTP guard/signing, process lifecycle, Fastify helpers, `/v1/info` registration.

**Responsibilities:** everything above, as composable classes/functions a service imports and wires itself.

**Non-responsibilities:** atc-service-core ≠ domain framework — no service-specific table names, route names, or business rules live here, and it defines no app factory a service inherits its whole shape from; each service still builds its own `Fastify(...)` instance, schema and domain logic. See "What deliberately stayed local" below for concrete examples of things that look shareable but were deliberately kept out.

## Install

Not published to any registry — installed straight from GitHub, pinned to a tag:

```
npm install github:alitalipcalikoglu/atc-service-core#v1.51.0
```

A service's `package.json` then has `"@atc-web/atc-service-core": "github:alitalipcalikoglu/atc-service-core#v1.51.0"`, and `npm ci` resolves and clones that exact tagged commit — no private registry, no simultaneous-upgrade requirement across services. Every consuming service pins its own tag independently; see [VERSIONING.md](VERSIONING.md).

## Modules

Each is a separate `exports` subpath so a service only pulls in what it uses. "Adopters" counts real, current importers, not services that merely *could* use it.

| Import | Contents | Adopters |
|---|---|---|
| `@atc-web/atc-service-core/config` | `EnvReader` (`optional`/`required`/`integer`/`boolean`/`list`, `port` — 1..65535, `0` only with `ALLOW_EPHEMERAL_PORT=true` for tests — `url` — `https:` only, `http:` with `ALLOW_INSECURE_URLS=true` for a local install — `enum` (one of a fixed set of words) and `duration` (milliseconds, or `30s`/`5m`/`12h`/`7d`)), `ConfigError`, `parseApiKeys`, `parseAudit`, `parseTarget`, `parseTrustedProxies` (`TRUSTED_PROXIES`, see "Client address behind proxies"), `parseActors` (`ACTOR_KEYS` + `ACTOR_SIGNING_KEY`, see "Acting for a person") | every service |
| `@atc-web/atc-service-core/db` | `Database` (subclass with your own `static MIGRATIONS`; ordered, transactional, tracked in `schema_migrations`, pre-migration snapshot with retention (`keepBackups`, default 3; `Database.listBackups(path)`), forward-version guard, `inTransaction`, idempotent `close()` — see below) | every service |
| `@atc-web/atc-service-core/audit` | `AuditClient` — buffered/batched mode (fail-safe forwarding to the audit service) for most services, or outbox mode (`{ outbox }`) for a service with a durability requirement on the event itself; shutdown is `drain({ timeoutMs })` (bounded retries) then `close()` (one request per pending batch, no backoff), `pendingCount()` says what is left — see "Shutdown order" below. What happens to events the target does not accept: "AuditClient: refused events". `AuditMetrics.lines(audit)` gives the `audit_forward_*` Prometheus lines every service's `/metrics` carries. `AuditOutbox` is the table of the outbox mode | every backend service (not audit itself) |
| `@atc-web/atc-service-core/auth` | `ApiKeyAuth` (bearer key auth; decoration shape is an option; the role scheme is `ROLES` = `read\|write\|readwrite\|admin` with the `GRANTS` lattice as the default of `require()`, registered as `preValidation`; optional key expiry `…@YYYY-MM-DD`, last-use tracking, `describe()` and `metricLines()` without secrets) | every backend service (not console — session+TOTP admin auth, no API keys) |
| `@atc-web/atc-service-core/actor` | `Actor` (who a request is attributed to; refuses a key that acts for people without a proven person), `ActorToken` (signs and verifies `X-Actor-Signature`), `ActorError` — see "Acting for a person" | content, export, flags, render (verify), console (sign) |
| `@atc-web/atc-service-core/proxy-chain` | `ProxyChain` — the client address behind the proxies named in `TRUSTED_PROXIES`; applied by `requestOptions`, used directly by a caller without Fastify — see "Client address behind proxies" | every service through `./fastify`, console directly |
| `@atc-web/atc-service-core/log-fields` | `LogFields` — what a log line may say about a request or an error; applied by `requestOptions` and `ConsoleLogger`, used directly by a caller that writes errors itself — see "What a line says about a request or an error" | every service through `./fastify` and `./log`, console directly |
| `@atc-web/atc-service-core/lifecycle` | `Lifecycle.install(...)` — signal handling, ordered shutdown steps, force-exit; SIGTERM/SIGINT exit 0 after the steps, an unhandled rejection runs the same steps and exits 1 (see "Shutdown order") | every service |
| `@atc-web/atc-service-core/fastify` | `jsonParser`, `createErrorHandler`, `registerProbes`, `metricsText`, `registerInfo`/`readServiceVersion`/`SERVICE_CORE_VERSION` (Stage 7: `/v1/info`); `requestOptions`/`registerRequestContext` (both need `trustedProxies`; Phase 5: the shared request-id/logger/`trustProxy` block — an inbound `x-request-id` of 1 to 128 characters is taken over, a longer one is replaced by a fresh UUID — and the per-request `RequestContext` + trace-aware log binding; the logger writes to standard output through `LogStream`, a buffer bounded at 4 MiB — see "Log output") | every service (including console, via `registerInfo` directly — see below) |
| `@atc-web/atc-service-core/http` | `HttpCaller`, `CallError`, `NetGuard`, `NetGuardError`, `Signer` (`t=<unix>,v2=<hex>` over `METHOD\npath\nbody`; the request scope is required and `v2` is the only tag produced or accepted, so a captured signature cannot be replayed against another route). `CallError` carries `statusCode` (`504` timeout, `502` otherwise) and keeps the upstream's status as `httpStatus` and its `Retry-After` as `retryAfterMs` (milliseconds, not capped: the caller sets the ceiling); `NetGuardError` carries `statusCode` `422` (target refused), `502` (transient DNS failure), `504` (`TIMEOUT`: the lookup outlived the caller's deadline) or `499` (`ABORTED`: the caller gave up). `NetGuard.resolve(url, { signal })` races the DNS lookup against the signal, so a resolver that never answers cannot outlast the caller's budget. Link-local and cloud metadata addresses (`NetGuard.isMetadataAddress`) are refused with `PRIVATE_ADDRESS` even with `allowPrivate`: in `check()`, for every address a name resolves to, and by `HttpCaller.send` on every connection. `OutboundCall` gives a guarded call one budget and `ResponseBody` bounds what is read of a `fetch` answer — see "Outbound calls" | every service with an outbound call |
| `@atc-web/atc-service-core/secrets` | `SecretBox` — AES-256-GCM sealing of a small secret at rest, versioned format (`v1.` single-key; `v2.` embeds a `keyId` for a caller managing more than one key — e.g. rotation), key supplied by the caller (never stored in the database); `open()` throws on anything that is not a sealed value, plaintext included | 2 services (webhook-out on `v1.`, console on `v2.` — its own `TotpKeyring` builds the current/previous rotation logic on top; this stays a single-key primitive) |
| `@atc-web/atc-service-core/trace` | `TraceContext` — W3C `traceparent` subset parse/generate, mirroring `atc-gateway/src/trace-context.js`'s convention exactly (source of truth; gateway itself has no dependency on this package) | every backend service (every backend consumer; not console, which imports it indirectly via `./request-context`) |
| `@atc-web/atc-service-core/request-context` | `RequestContext` — `AsyncLocalStorage`-based per-request correlation state (`requestId` + `TraceContext`), explicit opt-in `propagationHeaders()` for a trusted-internal outbound call | every service |
| `@atc-web/atc-service-core/idempotency` | `Idempotency` — `Idempotency-Key` for POST writes: first 2xx JSON answer stored per API key for 24 h in the service's own SQLite (`service_idempotency`; expired rows are deleted by the first write after a start and then by a write at most every 10 minutes), repeats replayed with `Idempotent-Replayed: true`, `409 IDEMPOTENCY_MISMATCH` / `IDEMPOTENCY_IN_PROGRESS`; opt-in per route with `config.idempotent: true` (never on routes that answer with secrets); scoped per API key plus caller identity (`X-Actor`, hashed end-user token); `AuditClient.hook` skips replays | every backend service with POST writes |
| `@atc-web/atc-service-core/ids` | `Ids` — the one generated id format `<prefix>_<base36 ms><16 hex>` (`Ids.create`, `Ids.pattern`, `Ids.is`) | every backend service that generates resource ids |
| `@atc-web/atc-service-core/pagination` | `Cursor` (`encode`/`decode` of an opaque base64url keyset position, `CursorError` carries `statusCode: 400` and `code: INVALID_CURSOR`, so `createErrorHandler` answers `400 INVALID_CURSOR` when it propagates from a route), `Page.of(rows, limit, cursorOf)` building `{ items, nextCursor }` from `LIMIT limit + 1` rows, `Page.limit`. `Cursor.decode(raw, check, { maxLength })` refuses a cursor longer than `maxLength` before decoding it; the default `Cursor.MAX_LENGTH` is 2048 characters, enough for a keyset position built from long natural keys | every backend service with a paged list |
| `@atc-web/atc-service-core/service-client` | `ServiceClient` — JSON client for one platform service: bearer key, per-attempt timeout plus total deadline (the guard's DNS lookup, connect and response share the attempt's budget: the lookup races the attempt's signal and its time is taken from the response, and a body that stops arriving is a `TIMEOUT` like a missing answer), bounded retries with backoff on network errors and 408/425/429/5xx (`Retry-After` honoured), optional `NetGuard` allowlist, response size cap (reading stops at it); `ServiceClientError` with the target's own `error.code`, the target's status as `status` and `statusCode` `504` (timeout/deadline, a DNS lookup past the budget included) or `502` | content (machine translation hook), render |
| `@atc-web/atc-service-core/events` | `EventPublisher` — best-effort events for atc-webhook-out from a bounded in-memory queue, `events_publish_*` metrics; `WebhookOutClient` — the one request both senders make, and `parseEnv` for `WEBHOOK_OUT_URL`/`_API_KEY`/`_TIMEOUT_MS` — see "Events for atc-webhook-out" | audit, auth, backup, content, flags, payments, queue, scheduler, status; the client also in media, notify |
| `@atc-web/atc-service-core/outbox` | `Outbox` — durable events for atc-webhook-out from a table of the service: backoff, dead events with listing and requeue, pruning, the delivery loop — see "Events for atc-webhook-out" | media, notify, payments |

Every module's own JSDoc explains the exact contract and which per-service behavior stays local (e.g. `ApiKeyAuth`'s `decorate` option, `Lifecycle`'s caller-supplied `steps` order, `createErrorHandler`'s `extra` hook).

## Log output

`requestOptions` points every service's Fastify (pino) logger at `LogStream.stdout()` (`src/log-stream.js`): standard output with a 4 MiB buffer. When the process that reads the logs (PM2's daemon, a container runtime) falls behind, lines past that buffer are dropped and counted, and once the buffer drains one `warn` line says how many (`"msg":"log lines dropped: the log reader fell behind","dropped":N`). On exit the rest is written synchronously for at most 2 s. pino's own default destination buffers without a limit: under a sustained few thousand requests a second the unread lines stayed in the heap until PM2's `max_memory_restart` restarted the service, and the exit-time flush of that backlog then held the process past its force-exit timer until PM2 killed it. A service that wants every line under such load should log less per request (`LOG_LEVEL=warn`), not buffer more.

### What a line says about a request or an error

`LogFields` (`./log-fields`, applied by `requestOptions` and `ConsoleLogger`) keeps other people's data and credentials out of the logs. A line is built from what is known to be harmless, so a new route or error type declares nothing:

- `req.url` is the pattern of the matched route (`/v1/suppressions/:email`), never the URL. A parameter is filled in only when it is a generated id (`Ids`): `/v1/files/fil_…/download`. The query string is left out; a request no route matched says `(no route)`.
- An error, under any key, bound to a child logger or logged on its own, keeps type, message, stack, cause, aggregated errors and technical properties (`code`, `status`, `statusCode`, `syscall`, …). Other properties, such as a response body, are left out.
- The message and every text of an error lose credentials, path and query of URLs and connection strings (`https://host/…` stays, or `https://…` when the host is not certain), e-mail addresses, bearer tokens and the input a JSON parser quotes.

A service passes no `serializers` of its own. What it logs under any other key it answers for itself: ids, counts, names of its own configuration, never a caller's value.

## Client address behind proxies

`TRUSTED_PROXIES` lists the reverse proxies whose forwarding headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated. Empty (the default) means none. Every proxy appends the address it accepted the connection from to `X-Forwarded-For`, so an entry is evidence only when a listed proxy wrote it. The socket peer must be listed; from there the header is read right to left over listed addresses, and the first one that is not listed is the client:

```
TRUSTED_PROXIES=10.0.0.5,198.51.100.0/24
socket peer      10.0.0.5                                 (listed)
X-Forwarded-For: 6.6.6.6, 203.0.113.9, 198.51.100.2       (client wrote 6.6.6.6, CDN appended 203.0.113.9, load balancer 198.51.100.2)
request.ip       203.0.113.9
```

| Request | Client address | `X-Forwarded-Host`, `-Proto` |
|---|---|---|
| peer not listed, whatever its headers say | socket address | ignored |
| peer listed, last entry is an address | first unlisted entry from the right; the leftmost when all are listed; an entry that is no address ends the walk | the last value counts |
| peer listed, no header or its last entry is no address | socket address | ignored |

So a service that is reachable directly and through the gateway needs no special case: a direct caller is its own address, a forwarded one is the client the gateway saw. A `traceparent` is continued for a listed peer only.

An entry that is not an address or range stops the start, and so do a range with host bits set (`10.0.0.5/24`), one wider than `/8` (IPv4) or `/7` (IPv6), and the unspecified address. IPv4-mapped IPv6 (`::ffff:10.0.0.5`) is the IPv4 address, on both sides of the comparison. Host names are refused, not resolved: an answer that changes, or that somebody changes, would move the trust boundary of a running process.

**List proxies only, never a range clients connect from**: a listed address can name any client. What to write:

- Same host (PM2): `127.0.0.1,::1`.
- Separate hosts: the address the gateway connects from, for example `10.0.0.5`.
- A Docker Compose network: give the gateway a fixed address and list that one. Container addresses otherwise change with every start.

  ```yaml
  networks:
    default:
      ipam: { config: [{ subnet: 172.30.0.0/24 }] }
  services:
    atc-gateway:
      networks: { default: { ipv4_address: 172.30.0.10 } }
    atc-auth:
      environment: { TRUSTED_PROXIES: 172.30.0.10 }
  ```

  Listing the whole subnet (`172.30.0.0/24`) is right only for a service that publishes no port. Connections to a published port can arrive from the network's bridge gateway (`172.30.0.1`, inside the subnet), so any outside caller could then name its own address.
- A reverse proxy on the Docker host in front of the gateway container: the gateway sees the bridge gateway, `TRUSTED_PROXIES=172.30.0.1`. Publish the port on loopback only (`127.0.0.1:3000:3000`), or outside callers arrive from the same address.
- A CDN: the ranges it publishes, on the outermost proxy.

```js
trustedProxies: parseTrustedProxies(r),                                  // string[]; a leftover TRUST_PROXY or TRUST_PROXY_HOPS is a ConfigError
Fastify({ ...requestOptions({ trustedProxies, logger, logLevel }), … }); // sets trustProxy; do not set it again
registerRequestContext(app, { trustedProxies });
new ProxyChain(trustedProxies).clientAddress(headers.get('x-forwarded-for'), socketAddress); // without Fastify
```

`requestOptions` cuts the forwarding headers down to the vouched part before anything reads them. atc-gateway has its own copy of the rules; both suites run the same table, `test/fixtures/proxy-cases.json`.

## Acting for a person

An API key listed in `ACTOR_KEYS` (the admin console) acts for people. Every write it sends must name the person in `X-Actor` and prove the name in `X-Actor-Signature: t=<ms>[,r=<role>],v1=<hex>`, where `v1` is HMAC-SHA256 under the shared `ACTOR_SIGNING_KEY` over the lines `atc-actor`, service id, person, API key id, `t`, role (empty when none). It is good for five minutes either way.

| Request of a key in `ACTOR_KEYS` | Answer |
|---|---|
| `X-Actor` or its signature missing or malformed | `400 ACTOR_REQUIRED` |
| signature for another person, key or service, under another secret, or too old | `403 ACTOR_SIGNATURE_INVALID` |
| proven person | attributed to the person; audit events carry `actor: { type: 'admin', id: <person> }` and `meta.via: <key id>` |

Keys not listed have both headers ignored. The service id in the signature keeps a token at the service it was made for even when several share a signing key; two instances of one service need different signing keys. Within its window a token is not bound to one request: it protects against a leaked API key, not against someone who can read the traffic.

```js
// verifying service
const actor = new Actor({ service: 'atc-content', actors: parseActors(r, apiKeys) });
app.addHook('onSend', actor.auditHook(audit));    // instead of AuditClient.hook(audit)
api.addHook('onRequest', auth.hook);
api.addHook('onRequest', actor.hook);             // refuses unproven writes, before validation and idempotent replays
actor.of(request);                                // name for records; actor.identify(request) → { keyId, person, role }

// signing caller
Object.assign(headers, ActorToken.headers(signingKey, { actor: 'ada', keyId: 'atc-console', audience: 'atc-content', role: 'admin' }));
```

## Migration standard

`Database` applies `static MIGRATIONS` in order, one `BEGIN`/`COMMIT` transaction per version. A fresh file and an existing one being upgraded run through the exact same loop, starting from whatever `PRAGMA user_version` already is (0 for a new file). Every applied migration is also recorded in `schema_migrations(version, name, applied_at, duration_ms)` — `version` is the primary key, so applying the same migration twice is a constraint violation, not a silent no-op. A migration that throws rolls back just that one transaction; `user_version` stays at the last successful version and the error propagates, so the service fails to start rather than run on a half-migrated schema.

Before the first pending migration on a database that already has data (`user_version > 0`), the file is snapshotted with `VACUUM INTO` to `<path>.pre-v<current>-<timestamp>` next to the database file (override the directory with the constructor's `backupDir` option) — skipped for `:memory:` and for a brand new file, since there is nothing to protect yet. `VACUUM INTO` takes its own consistent read snapshot, so this is safe to run against a live WAL database with concurrent readers. If a database's `user_version` is ahead of what the running build's `MIGRATIONS` array supports, the constructor throws `ConfigError` before touching anything — an old build refuses to open a newer schema.

After a snapshot is written, older `.pre-v*` snapshots of the same file beyond `keepBackups` (constructor option, default `Database.KEEP_BACKUPS` = 3, `Infinity` keeps all) are removed, oldest first, so a database upgraded release after release does not grow a full copy per release; `db.prunedBackupPaths` lists what this open removed and `Database.listBackups(path, backupDir?)` lists what is on disk, newest first (`{ path, version, takenAt, pid, bytes }`). `db.schemaVersion` exposes the current version (for `/v1/info`); `db.lastBackupPath` is the snapshot path from the open that just ran, or `null` when none was taken; `db.inTransaction` is true while a `transaction()` callback is running — check it before calling `transaction()` again on the same connection (SQLite has no nested transactions), the pattern an outbox-style insert needs to work correctly whether or not the caller already has one open (see `@atc-web/atc-service-core/audit`'s outbox mode below).

See `atc-stack/docs/UPGRADE.md` for how this fits together with `stack backup`/`stack restore` across the whole workspace.

## Outbound calls

Every outbound call has one time budget for the address lookup, the connect and the response body together, and reads a bounded answer.

- **To a guarded address** (anything a caller or an operator typed): `OutboundCall`.

  ```js
  const call = new OutboundCall({ timeoutMs, label: 'receiver', signal });
  const { httpStatus, response } = await call.send(guard, url, {
    method: 'POST', body,
    headers: (target) => ({ 'x-signature': Signer.sign(body, now(), secrets, { method: 'POST', path: `${target.url.pathname}${target.url.search}` }) }),
  });
  ```

  Failures are a `CallError`. `TIMEOUT` (retryable, `504`) names the whole budget: `receiver timed out after 5000ms`, with ` resolving the address` when the lookup used it up. A refused address keeps the guard's `code`, `retryable` and `statusCode`; the `NetGuardError` is the `cause`. The caller's `signal` gives `CANCELLED`. A second `send` on the same object runs on what is `left`, so retries share the budget. A connection that is not HTTP uses `resolve` and `left`.
- **To another service of the platform:** `ServiceClient`, or `fetch` with `AbortSignal.timeout` where a body is streamed. The signal covers the body as well. The answer is read with `ResponseBody`, never with `res.text()` or `res.json()`: `text` and `json` reject with `ResponseTooLargeError` past their limit (8 MiB by default), `snippet` keeps the start (16 KiB) and never rejects, `failure(res, name)` is the readable message of a failed answer, `discard` releases the connection.

## Events for atc-webhook-out

Two ways to hand an event to atc-webhook-out. Both send `POST /v1/events` with an `Idempotency-Key`, so a repeat never fans out twice.

| | `EventPublisher` | `Outbox` |
|---|---|---|
| kept in | memory, at most 500; the oldest waiting one is dropped | the service's own `outbox` table |
| written | `publish(type, data)`, never throws, never waits | `add(type, data)` in the transaction of the change it reports |
| a crash | loses what waits | loses nothing |
| retries | 3, from 0.5 s | up to `maxAttempts` (20), `1 s × 2^n` up to 10 min, then dead: listed, requeued or pruned |
| key | `<source>:<uuid>` | `<source>:<event_id>`, a UUID stored with the row, so a restored database never repeats a key |
| shutdown | `close()` sends what waits, 5 s at most; the rest is counted as dropped and logged | `stop()` waits for the one event on its way; the rest is sent after the next start |
| use it for | alerts and notices that the next occurrence repeats | events a subscriber must not miss |

`EventPublisher` counts in memory, or in a store the service injects (`counters: { add(name), get(name) }`) when the totals must survive a restart. `Outbox` documents the table it expects; with `bySubject` the events of one subject are delivered in order.

`WebhookOutClient.parseEnv(reader)` reads the target: URL and key both or neither, `https:` only unless `ALLOW_INSECURE_URLS=true`.

## Shutdown order

Every service shuts down in the same order, under `Lifecycle.install({ forceExitMs, steps })`:

1. `app.close()`: stop accepting requests and finish the in-flight ones.
2. Stop the service's own background work: workers release their leases or finish the current item, timers and pollers stop, outbound deliveries in progress complete or are abandoned to a retry.
3. `audit.drain({ timeoutMs: AUDIT_DRAIN_MS })`: keep sending the audit trail with the normal backoff until nothing is pending, the target refuses this service (waiting cannot fix a wrong key) or the budget is spent (once the backoff no longer fits, one try every 500 ms), then `audit.close()`: one request per batch still pending, no backoff. Events that still fail are lost in buffered mode and stay in the outbox table otherwise.
4. `db.close()` (idempotent) and whatever else holds a file or socket.

`forceExitMs` is derived, not guessed: the longest in-flight operation the service allows (its request timeout, a worker's per-item timeout, an upload's deadline) plus the audit drain budget plus a margin for the close calls; the Lifecycle force-exit fires after that and exits 1. PM2's `kill_timeout` in `ecosystem.config.cjs` must be larger than `forceExitMs` (the ecosystem file comment states the derivation), and a Dockerfile's `STOPSIGNAL`/stop grace period follows the same number, or the supervisor kills the process before the steps finish and the trail of the last seconds is lost. An unhandled rejection runs the same steps and exits 1; an uncaught exception exits 1 at once.

## AuditClient: refused events

One rejected event must not cost the events around it, and a wrong key must not cost any. In both modes:

| Answer of the target | What the client does |
|---|---|
| network error, 408, 425, 429, 5xx | retries with backoff (up to 6 tries), keeps the batch for the next flush |
| 401, 403, 404, any redirect (never followed), a 400 or 422 without the platform's `{ error: { code } }` body | the target is misconfigured or the key was rotated: **every event is kept**; the timer pauses 5 s, doubling to 5 min; each try logs an error; `client.refusal` = `{ status, since, attempts, retryAt }` until a batch is accepted |
| 400, 422 from the audit service, 413 | some event is bad: the batch is halved until it stands alone, so the others are delivered. A lone event is sent once more without what was refused — `TIMESTAMP_INVALID` (older than atc-audit's `AT_SKEW_PAST_MS`): without `at`, the time kept as `meta.occurredAt`; otherwise without its `meta` (`meta.metaRefused` says why). Refused again, it is dropped with an error line naming its id and action |

Before sending, fields are cut to the lengths atc-audit accepts (`AuditClient.clamp`, `AuditClient.LIMITS`); an actor or target id over 128 characters keeps its start plus a hash of the whole, and a NUL or half a surrogate pair becomes U+FFFD (atc-audit refuses both). `clamp` accepts any field value: one without a string form is left out, a `meta` that cannot be serialized becomes `{ metaRefused: 'NOT_SERIALIZABLE' }`, and an event that cannot be read at all is dropped alone (logged, counted), so a malformed event never holds up the ones behind it. The in-memory buffer holds 5 000 events; past that the oldest is dropped and counted. An outbox has no such limit here: its owner bounds it.

`AuditMetrics.lines(audit)` turns this into metrics: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status of the current refusal, 0 when there is none). Alert on `dropped` rising and on `refused_status` above 0. A service that wraps the client passes `refusal` on.

## AuditClient outbox mode

Buffered mode (the default) loses an event that was `record()`-ed but not yet flushed if the process crashes — fine for most audit events, which describe something that already happened and are best-effort by nature. A service with an event whose *own* durability matters (Stage 4: `atc-auth`, where a security event must survive a crash between the business mutation that caused it and the network call that reports it) passes `{ outbox: OutboxSource }` instead. `AuditOutbox` is that source over a table of the service (`id`, `at`, `payload`, `sent_at`):

```js
const outbox = new AuditOutbox(db, { table: 'audit_outbox', retentionMs });
const audit = new AuditClient({ target, outbox });
db.transaction(() => { store.change(); outbox.add(event); }); // the row commits with the change
```

`record()`, which the route hook calls, writes a row the same way. This client's timer drains the table instead of an in-memory buffer. An undelivered row is never deleted; a delivered one after `retentionMs`. A source of another shape implements the `OutboxSource` typedef in `src/audit-client.js`; without `add` its `record()` throws.

Delivery is at-least-once either way (buffered or outbox): a crash between a successful send and this client noting that down (clearing the buffer / calling `markSent`) resends on the next flush. The audit service's own `UNIQUE(source, client_id)` on the posted event's `id` is what makes a resend safe — the same stable `id` is sent every attempt, so a duplicate delivery becomes a no-op on the receiving end instead of a duplicate record.

### Removed before Stage 2 closed: zero-adopter modules

Two modules were built and shipped mid-stage on the assumption a real consumer would land, then removed once Stage 2's actual adoption order made clear neither one would:

- **`context` (`TraceContext`)** — moved here from gateway's own `trace-context.js` early in Stage 2. But gateway itself was never in Stage 2's adoption order (it's stateless, no config/db/audit/lifecycle module applies to it the same way), and no other service did `traceparent` handling at the time. Zero real adopters; removed rather than shipped as a speculative export. Gateway kept its own original file, unchanged, throughout. **Re-added in post-production Phase 5** as `./trace` + `./request-context`, this time with concrete adopters (all 11 backend Fastify consumers plus console) driven by a real audit finding, not a repeat of the same speculative bet — gateway still has no dependency on this package and still keeps its own, independent, behaviourally-identical copy.
- **`db`'s `StatementCache`** — a generalization of the ad hoc `Map`-based statement-caching idiom a couple of stores used. Every actual store, audit's `EventStore` included, kept its own existing pattern rather than adopting it (see audit's Stage 2 commit) — the shapes didn't match closely enough to be worth forcing. Zero real adopters; removed. The one genuinely load-bearing lesson from that idiom (never cache a statement used with `.iterate()`) is kept as a doc comment on `Database` instead of a class nobody used.

## What deliberately stayed local

Not everything that looks similar across services moved here:

- **Queues that look like an outbox and are not:** status's alert deliveries (rows leased and claimed, caps per channel, routing decided at sending, a newer alert replaces an older one), auth's mail queue (a row names the account; address and token are made at delivery, and a row expires) and shortlink's click webhooks (batches per receiver URL). `Outbox` would lose exactly what they exist for.

- **notify's outbound webhook signing** (`channels/webhook.js`) was not migrated to this package's `Signer`/`HttpCaller`. Its signature verification uses `Buffer.prototype.equals` instead of a timing-safe comparison — a known, already-tracked defect scheduled for its own fix in a later stage. Adopting core's (correct) `Signer` would have silently changed that behavior as a side effect of an "extraction" stage.
- **auth's error handler and JWT/password/session logic** — the login-lockout `retry-after` header lives inside the same branch `createErrorHandler` would dispatch on, not a separately classed case its `extra` hook cleanly covers; forcing that shape would touch security-relevant response behavior. All of JWT signing, password hashing and session/token stores were never candidates — this package has no such modules and none of it is cross-cutting.
- **console's readiness and error handling** — console's `/ready` checks live on every call with no cache window (every other service caches for 10–30s); its error handler dispatches on two domain classes with a `service` field on one of them. Genuinely different shapes, left local rather than forced.
- **scheduler's and webhook-out's domain delivery logic** — only the pinned-socket transport (`HttpCaller.send()`, which takes an optional `AbortSignal` so an operator can cancel an in-flight call: the request is destroyed and the caller gets a non-retryable `CANCELLED` error) and the SSRF guard (`NetGuard`) are shared. Arbitrary HTTP method and bearer-token-by-name lookup (scheduler), always-POST multi-secret signing and `x-webhook-*` headers (webhook-out), and each service's own retry/backoff policy stay in that service's own `net/http-caller.js`.
- **`crypto/password.js`, `crypto/opaque-token.js`** (auth ↔ console), **`rate-limiter.js`** (gateway ↔ console) and **`maintenance.js`** (auth/console/flags/shortlink/media/audit) are duplicated but were not pulled into this package — each is domain-adjacent enough (password hashing policy, a specific rate-limit algorithm, per-service maintenance windows) that centralizing it risked exactly the "giant framework" this package is meant not to become. They remain candidates for a future, separately-scoped extraction, not attempted here.

## License

MIT, see [LICENSE](LICENSE).
