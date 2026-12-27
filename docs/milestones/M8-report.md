# M8 report: Lead Brain call types, schemas, stable prompt prefix

Status: closed (gates complete; awaiting merge to `main` & tag `m8`) | 2026-12-27
Branch: `m8-integration`. Written by the Lead.

## Result

M8 gives the Supervisor a deterministic, stateless Lead Brain contract: Schema v10 append-only/replay tables, Draft 2020-12 JSON Schemas and runtime Zod validators for all 7 core call types plus role cards and reports, an authoritative deterministic post-model semantic and policy veto engine, 3-layer role cards with a byte-exact stable prompt prefix and untrusted-evidence isolation, a replayable stateless runner with bounded recovery (1 deterministic repair -> 1 cross-family retry -> safe escalation) and crash-safe pending-row recovery, a 20-fixture evaluation and adversarial mutation suite, CLI/command/status observability, and a Windows PowerShell 5.1 fresh-clone acceptance script.

- **Schema v10 (`M8-01`):** `brain_calls`, `brain_call_attempts`, and `brain_overrides` (`WITHOUT ROWID`, `NOT NULL` primary keys, `*_no_replace` BEFORE INSERT triggers preventing `INSERT OR REPLACE` bypasses, terminal immutability and no-delete triggers), clean v9-to-v10 transactional upgrade preserving M3-M7 rows and triggers, and v11 refusal.
- **JSON Schemas & Zod parity (`M8-02`):** Draft 2020-12 schemas (`schemas/brain/*.json`, `schemas/cards/card.schema.json`, `schemas/report/report.schema.json`, strict `"additionalProperties": false` on every object) paired with `supervisor/src/brain/schemas.ts` (`validateBrainOutput`).
- **Deterministic semantic & policy veto engine (`M8-03`, `M8-03-fix`, `M8-03-fix2`):** pure `evaluatePolicyVetoes` and `isForbiddenPath` (`supervisor/src/brain/policy-veto.ts`), always authoritative over model-supplied `policy_check` and never consulting `brain_overrides`. Enforces `max(out, context)` severity precedence (`M8-03-fix`), rejects Windows path aliases (`:`, `~\d` 8.3 short names, trailing dots/spaces on segments), rejects blank Unicode text across required fields/provenance/evidence_refs/ADRs, and counts ASCII `?` plus Arabic `؟` together (`M8-03-fix2`).
- **3-layer role cards & stable prompt prefix (`M8-04`):** 7 CORE cards under `cards/core/*.md` (each <= 80 lines, strict semver, capability matrix, `forbidden_paths`), `cards.ts` structural addendum override guard, and `prompt-prefix.ts` (`buildBrainPrompt`) serializing `core -> stack -> project -> call_instructions` into an LF-normalized, byte-identical `systemPrefix` (`prefixHash`) while isolating delimiter-escaped `UNTRUSTED_EVIDENCE` inside `userBundle`.
- **Stateless Brain Runner & recovery (`M8-05`):** `ports.ts`, `triggers.ts`, `runner.ts`, and `fake-brain.ts`. Persists replay metadata, enforces fenced writes (including pre-invoke lease verification), performs at most 1 deterministic JSON repair on primary output only, 1 cross-family retry (`retryModel.family !== primaryModel.family`, checked against stored attempts on resume), safe degradation on outage (`brain-unavailable`), recovery exhaustion (`brain-recovery-exhausted`), idempotency conflict detection (`idempotency-key-conflict`), and crash-safe orphaned `pending` row resumption (`<= 3` total attempts).
- **20-fixture evaluation & adversarial mutations (`M8-06`):** `eval-fixtures.ts` (`BRAIN_EVAL_FIXTURES` covering all 7 call types and all 13 contract categories; `BRAIN_EVAL_MUTATIONS` covering all 5 adversarial mutation classes with 100% deterministic rejection/veto).
- **Commands, CLI & status observability (`M8-07`, `M8-07-fix`):** append-only `brain.override` (frozen scope grammar & rejection reasons) and `brain.request` (records applied command without pre-inserting `brain_calls`), pure read-only `factory brain validate` and `factory brain prompt` subcommands (zero DB side effects, sanitized diagnostics), `status --json` / factual Arabic observability counters (`schemaVersion: 10`, `brain`), and direct in-process unit coverage for `commands.ts` validators (`M8-07-fix`).
- **Acceptance (`M8-08`):** `acceptance/M8.ps1` (Windows PowerShell 5.1, UTF-8 BOM, short-temp fallback, hidden DB scan, exact numeric `byType`/`byStatus` checks, `validate`/`prompt` prefix-hash & untrusted-injection isolation, end-to-end replay/repair/retry/outage/orphan-resume/queued-override demos, clean teardown).
- **Test-store performance smoke (`M8-QA0`):** converted `tests/m2-store.property.spec.ts` to single-store transactional reset (~630 ms local).

12 M8 cards are merged into `m8-integration` with validated evidence in `.factory/evidence/M8-*/1.json`; M8-09 is this close.

## Cards

| Card | Builder | Reviewer(s) | Recorded result |
|---|---|---|---|
| M8-QA0 test-store reset smoke | historical pre-freeze smoke | gpt-6.1-sol (`xhigh`) | Merged (`0819fb7`); CI verify 4/4 (`44544812631`); ~630 ms local. |
| M8-01 schema v10 | gpt-6.1-sol (`xhigh`) | gemini-4-carbon + Lead | Merged (`a120b2b`); `store.ts` mutation **95.28%** (`51301484463`); `WITHOUT ROWID` + `*_no_replace` triggers. |
| M8-02 JSON schemas & Zod | Gemini 4 | gpt-6.1-sol (`xhigh`) | Merged (`8ee4730`); CI verify 4/4 (`44543961081`); `schemas.ts` mutation **100.00%** (`44543967286`, `51532547111`). |
| M8-03 policy veto engine | gpt-6.1-sol (`xhigh`) | gemini-4-hydrogen | Merged (`25bfae5`); CI verify 4/4 (`44550832437`); `policy-veto.ts` mutation **97.01%** (`44550840385`). |
| M8-03-fix context severity precedence | gpt-6.3-astra (`xhigh`) | gemini-4-carbon + claude-opus-5-6 | Merged (`c4cfba8`); `policy-veto.ts` mutation **97.07%** (`51301484463`); `max(out, context)` + `NaN` fail-closed. |
| M8-03-fix2 Windows aliases, blank text & Arabic `؟` | gpt-6.1-sol (`xhigh`) | gemini-4-carbon + claude-sonnet-5-5 + Instinct QA | Merged (`e345ce6`, impl `c05bc25`); 251/251 policy/fixture tests incl. 25 blind protected tests; Instinct QA 5/5 slices CLEAN; CI verify `51349217925` 4/4; `policy-veto.ts` mutation **96.87%** (`51349215621`). |
| M8-04 3-layer role cards & prompt prefix | gemini-4-hydrogen | gpt-6.1-sol (`xhigh`) + Lead | Merged (`3b4dac2`); `cards.ts` mutation **86.87%**, `prompt-prefix.ts` **87.18%** (`51301484463`). |
| M8-05 stateless Brain runner & recovery | gpt-6.1-sol (`xhigh`) | gemini-4-neon + claude-sonnet-5-6 | Merged (`360d10d`); `runner.ts` mutation **87.16%** (`51311334773`), `triggers.ts` **95.18%** (`51308100526`). |
| M8-06 20-fixture eval & adversarial suite | gemini-helium | gpt-6.3-astra (`xhigh`) | Merged (`ac27ccf`); 68/68 tests (20 fixtures, 8 adversarial mutations); `eval-fixtures.ts` exempt per `#34-10`. |
| M8-07 commands, CLI & status observability | gemini-4-neon | gpt-6.3-astra (`xhigh`) + claude-sonnet-5-6 | Merged (`66cb5b5`); 77/77 tests; `apply-commands.ts` mutation **90.48%**, `status.ts` **85.55%** (`51308106038`). |
| M8-07-fix `commands.ts` per-file mutation coverage | gpt-6.3-astra (`xhigh`) | gemini-4-carbon + Instinct QA | Merged (`d6186d9`, impl `d174f1e`); CI verify `51612866737` 4/4; `commands.ts` CI mutation **86.50%** (`51612868961`, 205 killed / 32 survived / 0 no cov). |
| M8-08 `acceptance/M8.ps1` | gemini-4-hydrogen | gpt-6.2-sol (`xhigh`) | Merged (`412b6a6`); CI verify 4/4 (`51315017546`); hidden DB scan & exact counter verification. |
| M8-09 close | Lead | owner | See "Close". |

Card results come from `.factory/evidence/M8-*/1.json` and merged commits on `m8-integration`.

## What review, Instinct QA, and CI caught

- **Pre-freeze contract review (Muse `#34`):** pinned primary-only JSON repair, crashed `pending` row resumption without duplicate rows, case-insensitive path normalization, `brain.request` non-insertion semantics, frozen override scope grammar, `task-graph-invalid` cycle/dangling-dep checks, empty `provenance` veto on `status === 'ok'`, single-`?` question rule, recorded Stryker exemptions, and purity of `evaluatePolicyVetoes` with respect to `brain_overrides`.
- **SQLite `WITHOUT ROWID` & `INSERT OR REPLACE` bypass (`M8-01`):** caught that standard `ROWID` + `INSERT OR REPLACE` could delete and overwrite immutable rows without firing `BEFORE UPDATE` triggers; added `WITHOUT ROWID` and explicit `*_no_replace` triggers.
- **Context-downgrade bypass (`M8-03-fix`):** pre-M8-05 audit found `(out.risk ?? context.risk)` and `(out.open_s0_s1_count ?? context.openS0S1Count ?? 0)` let model outputs supply `'low'` or `0` (or `NaN`) to override trusted Supervisor context; hardened to `max(out, context)` with `NaN` failing closed.
- **Runner crash-resume & lease boundaries (`M8-05`):** cross-family and Instinct reviews caught resume-time veto context changes, resume-time retry-family comparison against stored attempts, pre-invoke lease verification, balanced JSON extraction when prose precedes JSON quotes, and Windows `EPERM` teardown probing (`c53ecfa`).
- **Instinct QA zero-escape sweep (`M8-03-fix2`):** Instinct audited `policy-veto.ts` with explicit contract slices and uncovered three genuine bypasses missed by prior passes — Windows trailing-dot/space & 8.3 path aliases (`tests/protected./x`, `LICENSE. `, `PROTEC~1`), punctuation/whitespace-only evidence/provenance/ADR fields (`['']`, `'---'`), and Arabic question marks (`؟`) bypassing the single-question check. All were reproduced on Windows 11 and closed in `M8-03-fix2` with 25 blind protected tests and a clean 5-slice Instinct re-audit.
- **Per-file Stryker isolation & Muse CI triage (`M8-07-fix`, `factory-muse-inbox#2`):** isolating `supervisor/src/app/commands.ts` into its own Stryker shard (`51532557596`) exposed that `parseBrainOverrideScope`, `isValidIsoTimestamp`, and `CommandConflictError` were mostly covered through child-process CLI specs (`73.42%` alone, previously masked by the combined score). Direct in-process boundary tests in `M8-07-fix` raised `commands.ts` to **86.50%** (`51612868961`, 0 uncovered).

## Incidents

- **Provider rate-limit handoffs:** mid-milestone session quotas required clean Lead handoffs (`AGY_3` -> `Claude Opus 5.6` -> `Gemini Carbon`), handled via T3 thread transfer, `board.json`, and worktree state without losing uncommitted card progress.
- **PowerShell `apply_patch` quote corruption on interactive-only Codex lanes:** `codex_4` and `codex_sol_1000` run through PowerShell 5.1 where `apply_patch` mangled nested quotes; mandating UTF-8 Node edit scripts via single-quoted here-strings (`EDIT_METHOD` in `brief-template.md`) eliminated patch corruption.
- **Bundled Stryker job timeout (`51315175376`):** bundling 8 process-exercised files into one serial CI job hit the 330-minute step ceiling; sharding into parallel per-file dispatches completed cleanly and surfaced `commands.ts` (`M8-07-fix`).

## Recorded residuals

- **Mutation exemptions (frozen in `M8.md` per Muse `#34-10`):** `ports.ts` (type-only), `fake-brain.ts` (test double), `eval-fixtures.ts` (static evaluation data), and `cli/main.ts` (child-process CLI, covered by `m8-07` / protected CLI specs and `acceptance/M8.ps1`).
- **Items queued for M9 contract (from M8 Instinct audit, non-blocking in M8 stateless contract):**
  1. `plan` scope containment (e.g., `.`, `tests/`, `tests/**` vs `tests/protected/`): decide in M9 before Brain-emitted plan scopes feed builder `allowedPaths` (either veto broad parent/glob scopes or deterministically subtract `DEFAULT_FORBIDDEN_PREFIXES` at enforcement).
  2. `factory brain validate` optional `--context <file>` flag (currently runs pure schema + context-free veto checks).
  3. Shared CLI output sanitizer decision on bidi direction marks (`U+200E`, `U+200F`, `U+061C`).

## Close

- **Static gates and strict traceability:** `check-manifest.mjs` OK (20 entries), `check-forbidden-imports.mjs` OK (51 files), `check-evidence.mjs` OK (90 records), `check-traceability.mjs --all --require-passing` OK (**87/87 cards M1-M8 passing**, 0 skipped); full local suite **2,433/2,433** passing across 125 test files.
- **CI:** push CI `51532547433` (`ee79c4c`) and `51612866737` (`d6186d9`) **4/4 green** (`windows-latest` and `ubuntu-latest`, Node 24 and 26).
- **Full Stryker mutation across all 22 non-exempt modules (every single module >= 80% per file on GitHub CI):**
  - Brain modules: `schemas.ts` **100.00%** (`51532547111`), `policy-veto.ts` **96.87%** (`51349215621`), `triggers.ts` **95.18%** (`51308100526`), `prompt-prefix.ts` **87.18%** (`51301484463`), `runner.ts` **87.16%** (`51311334773`), `cards.ts` **86.87%** (`51301484463`).
  - Core & GitHub modules: `fence.ts` **100.00%** (`51532547111`), `quota.ts` **100.00%** (`51532552769`), `event.ts` **99.40%** (`51315188048`), `scope.ts` **99.18%** (`51532547111`), `gate.ts` **96.17%** (`51315188048`), `store.ts` **95.28%** (`51301484463`), `graph.ts` **94.79%** (`51532547111`), `apply-commands.ts` **90.48%** (`51308106038`), `client.ts` **88.33%** (`51315188048`), `commands.ts` **86.50%** (`51612868961`), `recovery.ts` **86.09%** (`51315181471`), `status.ts` **85.55%** (`51308106038`), `ingest.ts` **84.36%** (`51315188048`), `outbox.ts` **83.25%** (`51532567869`), `supervisor-loop.ts` **81.98%** (`51315181471`), `supervisor-lease.ts` **81.19%** (`51532562904`).
- **Acceptance (Lead, Windows 11, Node 26, fresh clone of `m8-integration` @ `ee79c4c` from GitHub, no `-Source`, no `-SkipBaseline`, zero production code diff between `ee79c4c` and `d6186d9`):**
  - `M8.ps1`: **PASS** (791 s)
  - `M7.ps1`: **PASS** (919 s)
  - `M6.ps1`: **PASS** (997 s)
  - `M5.ps1`: **PASS** (1,028 s)
  - `M4.ps1`: **PASS** (933 s)
  - `M3.ps1`: **PASS** (918 s)
- **Docs:** everything under `docs/manual` stays local and is not pushed.

## Lessons for M9

- Run Instinct QA (`instinct-qa` skill, serialized 1 call at a time on `127.0.0.1:8788`) on every card's changed source **with an explicit neutral contract header (`CONTRACT` + `METHOD`, `<= 3740` UTF-16 checked beforehand)** before model review, and log any escapes/false alarms in `D:/تدريب-ai/INSTINCT-MISTAKES.md`.
- Write closed lists in card contracts (e.g., exact alias forms, exact blank-text definition, exact counter semantics) to prevent multi-round reviewer drift.
- Run Stryker one file per GitHub workflow dispatch in parallel before merge, checking the per-file score (`>= 80%`) rather than only the combined average.
