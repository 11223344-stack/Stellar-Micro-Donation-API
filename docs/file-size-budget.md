# File Size Budget

## Policy

No JavaScript file under `src/` may be longer than **600 lines** (physical lines, as `wc -l` counts them).

CI enforces this with `npm run check:file-size` (`scripts/check-file-size.js`, #2201). The check runs in the
static-checks job next to the other guards and **fails the build** when:

- a file that is not in the baseline goes over 600 lines, or
- a file in the baseline grows past its recorded size.

Files that were already over the limit when the check was introduced are listed in
[`scripts/file-size-baseline.json`](../scripts/file-size-baseline.json) with their size at the time. The baseline
can **only shrink**:

- `node scripts/check-file-size.js --update` lowers each entry to the file's current size and drops files that are
  now within the limit. Once a baseline exists, `--update` never raises an entry or adds a new file.
- When a baselined file shrinks, the check passes and prints a reminder to run `--update` so the lower size is
  locked in. Commit the updated baseline with the change that shrank the file.

Never edit the baseline by hand to make room for new code. Split the file instead.

## Why 600 lines

- Large modules attract merge conflicts: most feature work touches them, so parallel branches collide.
- Files that mix several responsibilities are hard to review and hard to unit-test one concern at a time.
- 600 lines is roughly what a reviewer can hold in their head while reading a diff in context.

## How to split a file

1. Group the file's functions by responsibility (validation, persistence, transport, maths, ...).
2. Move one group per change into a focused module, keeping the original file as a facade so callers do not change.
   Prefer pure functions for logic that has no I/O, so it can be unit-tested without mocks.
3. Add unit tests for each extracted module.
4. Run `node scripts/check-file-size.js --update` and commit the smaller baseline.

Recent examples:

| Original file | Split into | Issue |
|---------------|-----------|-------|
| `src/services/DonationService.js` (2,717 lines) | facade + `src/services/donation/*.js` | #2202 |
| `src/services/RecurringDonationScheduler.js` (1,065 lines) | loop + `src/services/recurring/*.js` | #2203 |
| `src/routes/stream.js` (833 lines) | router + `src/routes/stream/http.js` + `src/services/stream/*.js` | #2204 |

## Current baseline

27 files are over the limit. Each one should get its own refactor issue; remove it from the baseline (via
`--update`) when it drops to 600 lines or fewer.

| File | Max lines |
|------|-----------|
| `src/routes/donations/query.js` | 1591 |
| `src/routes/admin/geoRules.js` | 1212 |
| `src/utils/startupChecks.js` | 989 |
| `src/routes/apiKeys.js` | 907 |
| `src/services/WebhookService.js` | 865 |
| `src/services/AuditLogExportService.js` | 864 |
| `src/routes/donations/notes.js` | 861 |
| `src/routes/transactions/core.js` | 852 |
| `src/services/StatsService.js` | 828 |
| `src/utils/tracing.js` | 818 |
| `src/models/apiKeys.js` | 781 |
| `src/services/AuditLogService.js` | 770 |
| `src/routes/stats.js` | 766 |
| `src/middleware/rateLimiter.js` | 762 |
| `src/utils/metrics.js` | 759 |
| `src/routes/campaigns.js` | 757 |
| `src/routes/donations/create.js` | 756 |
| `src/models/transaction.js` | 721 |
| `src/services/MockStellarService.js` | 715 |
| `src/routes/admin/featureFlags.js` | 697 |
| `src/services/mock/payments.js` | 684 |
| `src/services/stellar/payments.js` | 644 |
| `src/services/LeaderboardStatsService.js` | 617 |
| `src/services/WalletService.js` | 614 |
| `src/routes/wallets/balance-history.js` | 611 |
| `src/utils/featureFlags.js` | 610 |
| `src/middleware/rbac.js` | 607 |

To see the current sizes:

```bash
node scripts/check-file-size.js --list
```

## Related issues

- #2201: Enforce the file-size budget (this policy)
- #2202: Decompose `DonationService.js`
- #2203: Split `RecurringDonationScheduler.js`
- #2204: Split `routes/stream.js`
