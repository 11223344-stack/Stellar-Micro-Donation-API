# Kubernetes Liveness and Readiness Probes

The API exposes two dedicated health endpoints designed for container orchestration probes.

## Endpoints

| Endpoint | Purpose | Rate limited |
|---|---|---|
| `GET /health/live` | Liveness — confirms the process is running (process-only, no dependencies) | No |
| `GET /health/ready` | Readiness — confirms all dependencies are healthy | No |
| `GET /health` | Full health detail for humans/monitoring (admin: verbose mode) | Yes |

The same three endpoints are also available under `/api/v1` (`/api/v1/health`,
`/api/v1/health/live`, `/api/v1/health/ready`).

### Canonical usage

| Consumer | Endpoint |
|---|---|
| Docker `HEALTHCHECK` (Dockerfile) | `/health/live` |
| Docker Compose `healthcheck` | `/health/live` |
| Kubernetes `livenessProbe` | `/health/live` |
| Kubernetes `readinessProbe` | `/health/ready` |
| Humans / monitoring dashboards | `/health` |

### `GET /health/live`

Returns `200 OK` as long as the Node.js process is alive. Never checks external
dependencies. Kubernetes uses this to decide whether to **restart** a pod.

```json
{ "status": "alive", "timestamp": "2024-01-15T10:30:00.000Z" }
```

### `GET /health/ready`

Returns `200 OK` only when this instance can actually process donations. Returns
`503 Service Unavailable` during startup, graceful shutdown, or when a critical
dependency is unavailable. Kubernetes uses this to decide whether to **route traffic**
to a pod.

#### Readiness checks

Readiness is deliberately stricter than liveness: an instance that passes readiness but
cannot write to the database, apply migrations, or sign transactions would accept
donations and fail them, which is worse than receiving no traffic at all.

| Check | What it verifies | Effect on readiness |
|---|---|---|
| Database reachable and writable | SQLite is reachable and the single writer can acquire a write lock (a write probe succeeds) | Failure → `503` |
| No pending migrations | All known migrations have been applied to the database | Pending migrations → `503` |
| Signing provider healthy | The configured signing provider (KMS or local key) can sign; validated via a **cached test signature** so probes do not hit KMS on every call | Failure → `503` |
| Horizon reachable | Stellar Horizon responds within a timeout | Outage → **degraded**, readiness still `200` |

Notes:

- **Database / writer**: SQLite allows only one writer. If the writer is unavailable or
  the database is read-only, readiness fails so the orchestrator stops sending traffic.
- **Migrations**: if any migration is pending, the schema may not match the code, so the
  instance reports not-ready until migrations are applied.
- **Signing**: the signing provider is checked with a cached test signature. A failure
  here means donations could be accepted but never signed, so it fails readiness.
- **Horizon**: Horizon is treated as a *degraded* dependency. A Horizon outage is
  reported in the readiness payload as `degraded` but does **not** fail readiness, so a
  transient Stellar network issue does not remove all pods from service.

Liveness (`/health/live`) remains **process-only** and never checks any of the above.

**Healthy response (200):**
```json
{ "status": "ready", "timestamp": "2024-01-15T10:30:00.000Z" }
```

**Degraded response (200 — Horizon unreachable, critical checks pass):**
```json
{
  "status": "ready",
  "degraded": true,
  "checks": {
    "database": "ok",
    "migrations": "ok",
    "signing": "ok",
    "horizon": "degraded"
  },
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

**Not-ready response (503):**
```json
{
  "status": "not_ready",
  "reason": "one or more critical dependencies are unavailable",
  "checks": {
    "database": "ok",
    "migrations": "pending",
    "signing": "unavailable",
    "horizon": "ok"
  },
  "timestamp": "2024-01-15T10:30:00.000Z"
}
```

Possible `reason` values include `"database is not writable"`, `"pending migrations"`,
`"signing provider unavailable"`, and `"one or more critical dependencies are unavailable"`.
During graceful shutdown the reason is `"server is shutting down"`, so Kubernetes stops
routing new requests before the process exits.

## Kubernetes Probe Configuration

```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 3000
  initialDelaySeconds: 15
  periodSeconds: 20
  timeoutSeconds: 5
  failureThreshold: 3

readinessProbe:
  httpGet:
    path: /health/ready
    port: 3000
  initialDelaySeconds: 10
  periodSeconds: 10
  timeoutSeconds: 5
  failureThreshold: 3
```

### Guidance

- **liveness** only restarts the pod. Use a generous `initialDelaySeconds` (≥ 15 s) so
  the process has time to initialise before Kubernetes begins probing.
- **readiness** gates traffic. The endpoint returns 503 during shutdown, when migrations
  are pending, when the SQLite writer is unavailable, or when the signing provider cannot
  sign, so in-flight requests can drain before the pod is terminated (combine with a
  `preStop` sleep or `terminationGracePeriodSeconds` for zero-downtime rolling
  deployments). A Horizon outage is reported as `degraded` but keeps readiness at 200.
- Both endpoints are **excluded from `healthCheckRateLimiter`** because Kubernetes calls
  them every few seconds per pod; including them in rate-limit counts would skew abuse
  metrics. Only `/health` and `/api/v1/health` are rate-limited.
- Never point a liveness probe at `/health` or `/health/ready`: a dependency outage (or a
  rate-limit response) would restart healthy containers and turn a partial outage into a
  full one.

## Full Deployment Example

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: stellar-micro-donation-api
spec:
  serviceName: stellar-micro-donation-api
  replicas: 1
  template:
    spec:
      containers:
        - name: api
          image: stellar-micro-donation-api:1.0.0
          ports:
            - containerPort: 3000
          env:
            - name: NODE_ENV
              value: production
            - name: SHUTDOWN_TIMEOUT_MS
              value: "30000"
          resources:
            requests:
              cpu: "1"
              memory: 512Mi
            limits:
              cpu: "2"
              memory: 1Gi
          livenessProbe:
            httpGet:
              path: /health/live
              port: 3000
            initialDelaySeconds: 15
            periodSeconds: 20
            timeoutSeconds: 5
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /health/ready
              port: 3000
            initialDelaySeconds: 10
            periodSeconds: 10
            timeoutSeconds: 5
            failureThreshold: 3
          lifecycle:
            preStop:
              exec:
                # Allow readiness changes to propagate before SIGTERM.
                command: ["/bin/sh", "-c", "sleep 5"]
      # 5-second preStop + 30-second shutdown budget + 5-second buffer.
      terminationGracePeriodSeconds: 40
```

The reference Kubernetes workload configuration is available at
`deploy/kubernetes/deployment.yaml`.

## Docker / Compose Health Check

The `Dockerfile`, `docker-compose.yml` and `docker-compose.prod.yml` all define a Docker
healthcheck against the `/health/live` endpoint. This is separate from the Kubernetes
probes above and is used by the Docker daemon / Compose to mark the container as
`healthy` before dependent services start.

`/health/live` is used rather than `/health` because it is process-only (no external
dependency checks) and is exempt from `healthCheckRateLimiter`, so a dependency outage
never marks a healthy container as `unhealthy`.

```yaml
# docker-compose.yml / docker-compose.prod.yml (already configured)
healthcheck:
  test: ['CMD', 'wget', '-qO-', 'http://localhost:3000/health/live']
  interval: 30s
  timeout: 5s
  retries: 3
  start_period: 10s
```

```dockerfile
# Dockerfile (already configured)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/health/live || exit 1
```

For Kubernetes deployments use the dedicated `/health/live` and `/health/ready` probes
instead of `/health`, as they are not rate-limited and return the minimal payload that
the kubelet needs. Reserve `/health` for humans and monitoring, where the full
dependency detail (and rate limiting) is appropriate.

## StatefulSet reference

The checked-in `deploy/kubernetes/deployment.yaml` uses a single-replica StatefulSet
for SQLite. It probes `/health/live` for process liveness and `/health/ready` for
traffic readiness, with named port `http` (3000). The readiness probe intentionally
fails during startup, pending migrations, database/writer failures, signing-provider
failures, and graceful shutdown; a Horizon outage is reported as degraded without
failing readiness. The liveness probe does not depend on Horizon, SQLite, migrations or
signing and should only restart an unhealthy process.

The deployment uses a 5-second `preStop` sleep plus a 40-second termination grace
period. This gives the readiness transition time to propagate before the application
uses its shutdown budget. Verify probe state without changing the application:

```bash
kubectl -n <namespace> describe pod -l app.kubernetes.io/name=stellar-micro-donation-api
kubectl -n <namespace> get events --sort-by=.lastTimestamp
```

Do not replace these probes with `/health` in Kubernetes: `/health` is the detailed,
rate-limited endpoint, while the dedicated probe endpoints are intentionally minimal
and excluded from rate limiting.
