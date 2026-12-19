# ADR-006: Supported Deployment Topologies

**Status:** Accepted  
**Date:** 2025-01-01  
**Deciders:** Core team  
**Relates to:** ADR-001 (SQLite as primary store), #2246

---

## Context

ADR-001 chose SQLite for self-hosted, single-instance deployments. The Kubernetes
manifest (`deploy/kubernetes/deployment.yaml`) runs `replicas: 1`. Yet the codebase
accumulated multi-replica machinery: leader election, `sequence_locks`, scheduler
locks, shared rate-limit stores, and pub/sub cache invalidation.

SQLite is a single-writer, in-process store. Multiple OS processes sharing one SQLite
file — especially over a network volume — is explicitly unsupported by SQLite and
leads to file corruption and data loss. The multi-replica code paths were never tested
against this constraint, and contributors cannot tell whether horizontal scaling is an
intended or supported use case.

## Decision

We define two supported topologies:

| Topology | Store | Replica count | Notes |
|---|---|---|---|
| **Single-instance** | SQLite (`DB_TYPE=sqlite`) | 1 | Supported, tested, and the default. |
| **High-availability** | PostgreSQL (`DB_TYPE=postgres`) | > 1 | Supported when a client-server database is configured. |

Running `DB_TYPE=sqlite` with more than one replica is **not a supported topology**.
The startup checks emit a warning when `REPLICA_COUNT` or `K8S_REPLICAS` is set to a
value greater than 1 and `DB_TYPE` is `sqlite`.

The multi-replica coordination code (leader election, `sequence_locks`, scheduler
locks, pub/sub cache invalidation) is retained in the codebase because it is needed
for the HA PostgreSQL topology. It is not exercised in the default SQLite
single-instance configuration.

## Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Remove the multi-replica code entirely | The HA topology is a stated roadmap goal. Removing the code now means rewriting it later. |
| Support SQLite over a network volume | SQLite documentation explicitly warns against this. The risk of silent corruption in a payments service is unacceptable. |
| Block startup when replicas > 1 and SQLite | Warn-only is less disruptive for existing deployments that may set `REPLICA_COUNT` for informational reasons. Operators who ignore the warning accept the risk. |

## Consequences

**Positive:**
- The supported topologies are documented and enforceable via startup checks.
- Contributors can tell which code paths are exercised in which topology.
- Operators misconfiguring SQLite + multi-replica see a clear warning at startup.

**Negative / trade-offs:**
- The HA PostgreSQL path is not fully tested end-to-end. It remains a best-effort
  topology until an integration test suite is added.

**Follow-on tasks:**
- [ ] Add `DB_TYPE=postgres` driver behind the `src/utils/database.js` abstraction.
- [ ] Add an integration test suite that runs the full stack against PostgreSQL.
- [ ] Annotate multi-replica-only code paths with a `// HA-only:` comment.

---

*See also: `docs/adr/001-sqlite-file-store.md`, `src/utils/startupChecks.js`, `deploy/kubernetes/deployment.yaml`*
