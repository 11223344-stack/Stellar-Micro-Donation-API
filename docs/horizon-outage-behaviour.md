# Horizon Outage Behaviour

This document defines the contract between the API and Horizon when Horizon is unavailable, slow, or rate-limiting. It is the reference for clients (retry semantics) and operators (what happens to donations).

Related code:

- `src/services/HorizonPool.js` — pooled Horizon clients, retries and failover
- `src/utils/circuitBreaker.js` — circuit breaker state machine
- `src/utils/queuedDonationHandler.js` — donation queue used when submission cannot reach Horizon
- `src/routes/health.js` — exposes circuit breaker state in `/health`

## Endpoint classes

Every endpoint that touches Horizon falls into one of three classes:

| Class | Examples | Horizon calls |
| --- | --- | --- |
| **Read** | `GET /transactions`, `GET /donations`, balance lookups, sync status | `GET` requests to Horizon (accounts, transactions, payments, balances) |
| **Submit** | `POST /donations`, donation submission endpoints | `POST /transactions` (submit signed transaction) |
| **Verify** | donation verification, transaction verification, sync reconciliation | `GET /transactions/{hash}`, `GET /transactions` lookups used to confirm inclusion |

## Failure modes

Horizon failures are normalised into three categories by `HorizonPool`:

| Category | Detection | Meaning |
| --- | --- | --- |
| **Timeout** | Request exceeds the configured Horizon timeout, or the socket is aborted | Horizon is slow or unreachable |
| **429** | Horizon responds `429 Too Many Requests` | Rate limited; safe to retry after the advertised delay |
| **5xx** | Horizon responds `500`, `502`, `503`, `504` | Horizon is unhealthy or overloaded |

`HorizonPool` retries idempotent reads across pooled clients before surfacing a failure. Submission is **not** retried blindly, because a retry after an ambiguous timeout can double-submit; instead the donation is queued (see below).

## Behaviour matrix

### Read endpoints

| Horizon failure | API response | `Retry-After` | Notes |
| --- | --- | --- | --- |
| Timeout | `503 Service Unavailable` | `Retry-After: 5` | Pool failover attempted first; if all clients time out, 503 |
| 429 | `503 Service Unavailable` | `Retry-After: <Horizon's Retry-After, default 5>` | Horizon's `Retry-After` is propagated when present |
| 5xx | `503 Service Unavailable` | `Retry-After: 5` | Pool failover attempted first |

Read endpoints never return a generic `500` for Horizon failures. The response body is a JSON error with `code: "HORIZON_UNAVAILABLE"` and a human-readable `message`.

### Submit endpoints

| Horizon failure | API response | `Retry-After` | Queueing |
| --- | --- | --- | --- |
| Timeout | `202 Accepted` | — | Donation is queued via `queuedDonationHandler`; response includes `queued: true` and a `queueId` |
| 429 | `202 Accepted` | — | Donation is queued via `queuedDonationHandler`; response includes `queued: true` and a `queueId` |
| 5xx | `202 Accepted` | — | Donation is queued via `queuedDonationHandler`; response includes `queued: true` and a `queueId` |

Submit endpoints **do not** return `503` for Horizon failures. A donation is never lost: if Horizon cannot be reached, the donation is persisted to the queue and a background worker retries submission when Horizon recovers. Clients should treat `202 Accepted` with `queued: true` as a successful acceptance and must not resubmit.

If the queue itself is unavailable (e.g. storage failure), the endpoint returns `503 Service Unavailable` with `Retry-After: 10` and `code: "QUEUE_UNAVAILABLE"`.

### Verify endpoints

| Horizon failure | API response | `Retry-After` | Notes |
| --- | --- | --- | --- |
| Timeout | `503 Service Unavailable` | `Retry-After: 5` | Verification cannot be confirmed; client should retry |
| 429 | `503 Service Unavailable` | `Retry-After: <Horizon's Retry-After, default 5>` | Propagated from Horizon when present |
| 5xx | `503 Service Unavailable` | `Retry-After: 5` | Verification cannot be confirmed; client should retry |

Verify endpoints are read-only and idempotent, so they follow the read contract: `503` with `Retry-After`, never a generic `500`.

## Circuit breaker

`src/utils/circuitBreaker.js` wraps Horizon calls per endpoint class. State transitions:

| State | Meaning | Behaviour |
| --- | --- | --- |
| **CLOSED** | Horizon healthy | Requests pass through normally |
| **OPEN** | Failure threshold reached | Requests fail fast without calling Horizon; read/verify return `503` with `Retry-After`, submit queues the donation |
| **HALF_OPEN** | Cooldown elapsed | A single probe request is allowed; success → `CLOSED`, failure → `OPEN` |

Transitions:

- `CLOSED → OPEN`: after `failureThreshold` consecutive failures (timeouts, 429s, 5xx) within the rolling window.
- `OPEN → HALF_OPEN`: after `resetTimeoutMs` has elapsed since opening.
- `HALF_OPEN → CLOSED`: probe succeeds.
- `HALF_OPEN → OPEN`: probe fails; `resetTimeoutMs` restarts.

While the breaker is `OPEN`, `HorizonPool` does not attempt network calls, so read and verify endpoints return `503` immediately with `Retry-After` set to the remaining cooldown (minimum 1 second), and submit endpoints queue donations immediately.

## Observability

`GET /health` includes a `horizon` section with the current circuit breaker state per class:

```json
{
  "status": "degraded",
  "horizon": {
    "read": { "state": "CLOSED", "failures": 0, "lastFailureAt": null },
    "submit": { "state": "OPEN", "failures": 5, "lastFailureAt": "2026-12-17T10:00:00.000Z" },
    "verify": { "state": "HALF_OPEN", "failures": 3, "lastFailureAt": "2026-12-17T09:59:30.000Z" }
  }
}
```

`status` is `"ok"` when all breakers are `CLOSED`, `"degraded"` when any breaker is `OPEN` or `HALF_OPEN`.

## Client guidance

- **Read / Verify**: on `503`, honour `Retry-After` before retrying. Retries are safe (idempotent).
- **Submit**: on `202` with `queued: true`, treat the donation as accepted and do **not** resubmit. On `503` with `code: "QUEUE_UNAVAILABLE"`, retry after `Retry-After`.
- Never retry a submit on timeout without checking the response — the donation may already be queued.

## Operator guidance

- Check `/health` for breaker state. `OPEN` on `submit` means donations are being queued, not lost.
- Inspect the queue via `queuedDonationHandler` metrics/logs to confirm queued donations are draining after Horizon recovers.
- See the [Incident Runbook](./incident-runbook.md#horizon-outage) for the response procedure.
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>