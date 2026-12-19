# ADR 0001: Soroban Contract Support Scope and Status

- **Status:** Proposed
- **Date:** 2026-12-17
- **Deciders:** Backend maintainers
- **Related issue:** #2254

## Context

The repository contains Soroban-related code:

- `src/contracts/EscrowContract.js` — helper wrapper around an escrow contract.
- `src/routes/contracts.js` — an `/api/v1/contracts` router exposing `invoke`, `simulate`, `state`, and `events` endpoints.
- `tests/escrow-contract.test.js` — tests for the escrow wrapper.
- A test that imports `src/services/sorobanContractService`, which does not exist.

There is no documented deployed contract id, no ADR describing the intended scope, and only a handful of files reference Soroban. As a result it is unclear whether contract invocation is production-ready, experimental, or a prototype. Exposing an admin endpoint that can invoke arbitrary contract functions with the service account is a high-risk capability if the feature is unfinished, and contributors do not know whether to invest in it.

## Decision

1. **Status: experimental / prototype.** Soroban contract support is **not production-ready**. It is treated as an experimental capability that may change or be removed without notice.
2. **Feature flag, default off.** The `/api/v1/contracts` routes are gated behind a feature flag (`SOROBAN_CONTRACTS_ENABLED`, default `false`). When the flag is off, the router is not mounted (or returns `404`/`503`), so no contract invocation is reachable in default deployments. The flag must remain off by default until this ADR is accepted and the allowlist below is in place.
3. **Allowlist for `invoke`.** `invoke` is restricted to an explicit allowlist of contract ids and function names (configured via environment, e.g. `SOROBAN_ALLOWED_CONTRACTS` / `SOROBAN_ALLOWED_FUNCTIONS`). Any contract id or function not on the allowlist is rejected before a transaction is built or signed. `simulate`, `state`, and `events` are read-only and are also limited to allowlisted contract ids.
4. **Scope of supported contracts.** Only contracts explicitly listed in the allowlist are supported. The initial candidate is the escrow contract wrapped by `src/contracts/EscrowContract.js`. No other contracts are in scope.
5. **Networks.** Only the Soroban testnet is supported while this ADR is in `Proposed` status. Mainnet/public network support requires a follow-up ADR and explicit sign-off.
6. **Signing and key management.** Transactions are signed by a dedicated service account configured via environment (secret key or signer service). The service account must:
   - hold only the minimum balance/authority needed for the allowlisted contracts,
   - never be a general-purpose treasury account,
   - be rotatable without code changes.
   Keys are never logged and never returned by any endpoint.
7. **Readiness criteria for promotion.** Moving to `Accepted` / production-ready requires:
   - a deployed, documented contract id per network,
   - the allowlist enforced and covered by tests,
   - the missing `sorobanContractService` resolved (implemented or the stale test removed),
   - an operational runbook for key rotation and incident response.

## Consequences

- Default deployments cannot invoke contracts; the attack surface of the admin endpoints is removed until the feature is explicitly enabled.
- Contributors should treat Soroban code as experimental and coordinate before building on it.
- Enabling the feature requires setting the flag and populating the allowlist; misconfiguration fails closed (no allowlisted contracts means no invocations).
- A follow-up ADR is required before any mainnet use or expansion beyond the escrow contract.

## Alternatives considered

- **Remove the Soroban code entirely.** Rejected for now to preserve the escrow prototype; the feature flag achieves the same safety with less churn.
- **Leave routes enabled with no allowlist.** Rejected: arbitrary contract invocation with the service account is too high risk.
- **Ship as production-ready.** Rejected: no deployed contract id, no key-management story, and a broken service import indicate the feature is unfinished.