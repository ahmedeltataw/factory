# Rules: tests, fixtures and mutation

## Every test
- Tests: use a unique nonce per test run (`randomUUID()`), never a fixed literal; concurrent runs (mutation testing, acceptance) share the machine. Use a temp cwd, never `process.cwd()`.
- Keep tests cheap: Windows CI stops a test at 30 s. In a property test use one store with `SAVEPOINT`/`ROLLBACK` per run, not a new store per run. Property tests use fast-check.
- Fix the code, not the assertion: a test keeps its strength.
- Never `DELETE` from `quota_reservations` (in product code, tests, or fixtures), and ensure fixtures respect the live-attempt unique index.

## Mutation
- Mutation testing does not see code that runs in child processes. Kill mutants with in-process tests that call the exported functions with stubs.

## Protected tests (learned from M4-05 and M4-06)

- Use only frozen interfaces: the fake executor env vars named in the milestone contract, the exported functions, the `LoopDeps` wrap* hooks, and DB state you seed yourself. Never add executor env vars, `NODE_OPTIONS` preloads, lockfiles or barrier directories the contract does not name.
- Never match internal SQL text or positional call arguments; a correct implementation may write different SQL.
- Every spawned worker gets its own unique nonce. A shared nonce breaks UNIQUE constraints and identity checks.
- Never assert against the whole `process.env` (`toEqual`/`objectContaining({...process.env})`). A failure prints every environment variable, secrets included, into the run log. Assert only the keys the test sets.
- Cleanup never kills on `identity-mismatch`; revalidate identity (nonce) before any fallback kill.
