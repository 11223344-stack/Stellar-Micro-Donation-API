# CI guard coverage

- JavaScript parse and conflict-marker checks run in the `boot-guard` and `guards` jobs.
- Relative module loading is checked by the `require-all` pass inside `boot-guard`.
- `npm run typecheck` is a blocking `guards` step.
- Circular dependency analysis of `src/` is still a follow-up; `madge` is available as a development dependency.

The current cycle report remains actionable work; adding a report does not remove those dependency loops.
