# Service and middleware Map inventory

This inventory covers the 70 `new Map()` sites in `src/services` and `src/middleware`
on the base revision for #2238. Sites with the same owner, key source, and lifecycle
are grouped. API-key validation in `src/models` is included because middleware uses it.

| Owner | Sites | Key source | Bound and lifecycle |
|---|---:|---|---|
| API-key validation middleware | 1 | Hash of presented key | Consolidated into the model cache. |
| API-key model | 1 additional | Hash of presented key | 5,000 entries by default, LRU, at most 5 seconds. Revocation and rotation publish invalidation. |
| Body deduplication middleware | 1 | Hash of key, verb, path and body | 10,000 process-local entries, LRU, configured deduplication window. The shared backend keeps its configured TTL. |
| Rotation lock middleware | 3 | Lock name chosen by calling code | State and warning caches hold 64 entries each and expire by their configured intervals. Pending reads coalesce up to 64 names and are removed on completion or invalidation. |
| Inbound webhook middleware | 1 | Webhook sources registered at startup | Deployment configuration, fixed during normal requests. |
| Method and schema registries | 3 | Router method/pattern, registered schema name | Route and schema declarations, fixed during normal requests. |
| Audit log export service | 1 | Export job ID | Removed unused in-memory export copies. |
| Sequence manager | 1 | Stellar account | 1,000 entries per manager, 60-second TTL. The transaction route creates a manager per request. |
| API-key usage service | 4 | API key plus temporary endpoint/day/bucket grouping keys | Recent-history view holds 1,000 keys and up to 1,000 events per key, with 30-day inactivity expiry. Aggregation Maps are released after use. |
| Anomaly detection service | 2 | API-key ID | Each view holds 1,000 keys and up to 1,000 events per key, with 24-hour inactivity expiry. |
| Memory rate-limit store | 1 | Namespaced quota identity | At most 100,000 fixed windows, expired lazily and swept. New identities are denied at capacity until windows expire. |
| Webhook email notification service | 1 | Queued notification ID | Active work queue, removed on completion or terminal failure. |
| Account monitor service | 2 | Configured account and subscription identities | Live monitor state, managed by monitor teardown. |
| SSE manager and WebSocket service | 4 | Live client, connection, and stream identifiers | Live connection registrations, removed on disconnect, unsubscribe or manager teardown. |
| Pub/Sub adapter | 1 | Application-defined subscription channels | Channel handlers for adapter lifetime. |
| Impact metric service | 3 | Configured tags and SDGs | Mapping snapshots, replaced on reload. |
| Price oracle service | 1 | Stablecoin issuer names | Fixed literal registry. |
| Donation, totals repository, backup and routing services | 5 | Result-row, record, or pool identifiers | Temporary groupings released after a call. |
| Leaderboard statistics and statistics services | 12 | Date buckets, account IDs, or tags in result rows | Temporary groupings released after a call. |
| Mock Stellar service and mock accounts, assets, balances, and offers | 23 | Test ledger objects and mock listeners | Mock service state or temporary calculations. Production prohibits mock mode. |

The `bounded_cache_entries{cache}` gauge reports resident entries for instrumented
process-local caches. An expired entry can remain resident until accessed or evicted.
Usage and anomaly responses reflect the bounded in-memory history; database writes
still persist events. The ESLint rule asks modules to document the lifetime and key
source of new top-level Maps.

## API-key revocation

Configure `PUBSUB_ADAPTER=redis` and point all replicas at the same `REDIS_URL`.
Successful invalidating writes evict locally and publish only the key hash. Each
subscriber evicts its own copy. A bulk revoke can invalidate the whole validation
cache. Rotation evicts cached status while preserving the configured grace period.

Without Pub/Sub delivery, a cached validation can survive for at most five seconds.
An authorization decision already in progress can finish under the old state.
`API_KEY_CACHE_TTL_MS=0` disables caching. The older seconds setting remains an
override and is also capped at five seconds. `api_key_cache_lookups_total{result}`
reports hits and misses without recording key identifiers.
