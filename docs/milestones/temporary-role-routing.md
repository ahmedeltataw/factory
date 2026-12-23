# Temporary role routing (Live Fleet Consensus)

Tri-consensus architecture (Gemini 4 + GPT-6.3-Astra + Claude Opus 5.6 + Owner), updated 2026-12-23. These are the binding local operating rules for M8 completion ahead of live multi-provider routing in M9.

## 1. Live fleet allocation & strict OpenCode isolation

| Family | Active accounts & verified model IDs | Target weight | Primary duties | Hard constraints |
|---|---|---|---|---|
| **Codex** | 5 active accounts (`codex`, `codex_250`, `codex_sol_1000`, `codex_4`, `codex_5`) · models `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.1-sol` | `~50%` | Contracts, Backend/Core implementation, protected tests (for Gemini-built cards), cross-family review | Dispatch via `codex-delegate` (`relay.mjs`) or T3 `delegate_task` (`reasoningEffort: "xhigh"` on high/critical cards). Host concurrency cap **`<= 5` total workers** across the machine (16 GB RAM governor); T3 UI `delegate_task` `<= 2`. |
| **Antigravity / Gemini 4** | 4 active accounts (`AGY_1..4`: `antigravity`, `antigravity_agy_eltatawy30`, `antigravity_agy_3`, `antigravity_agy_4`) · models `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-4-hydrogen` | `~42%` | Lead orchestration, UI/Role-Cards/CLI implementation, protected tests (for Codex-built cards), cross-family review | Never same family as Builder for protected tests or primary review. Retired model names (`gemini-3.8-flash`, `gemini-4-argon`) are replaced by the live Gemini 4 lineup above. |
| **Claude** | 1 active account (`claudeAgent`) · models `claude-opus-5-6`, `claude-sonnet-5-6` | **`<= 8%`** (hard cap) | Critical Lead Brain decisions and **3rd-family review on `high`-risk cards ONLY** | Never spent on routine implementation or low/medium-risk reviews. |
| **OpenCode** | `tier: "emergency_only"` | **`0%`** (normal operation) | Break-glass emergency fallback ONLY | **Strictly forbidden in normal operation.** May only activate if two primary families are simultaneously exhausted **AND** `data_class === 'open'` (never receives confidential/client material). |

## 2. Hard family-separation invariants

1. **`Builder family != Protected-Test / Reviewer family`:** Protected tests (`tests/protected/**`) and primary review MUST come from a different model family than the card's Builder (Codex vs Gemini 4).
2. **3-family rule for `high`-risk cards:** Every `high`-risk card involves three independent families — Builder family (Codex or Gemini 4), Cross-family Protected-Test & Primary Reviewer (Gemini 4 or Codex), and 3rd-family Strategic Reviewer (`claude-sonnet-5-6` / `claude-opus-5-6` within the `<= 8%` ceiling).
3. **Single Lead verification gate:** Workers run scoped checks in their assigned worktree; the Lead re-runs full repository gates (`typecheck`, `test`, `build`, guard scripts) outside sandboxes before committing or merging.

## 3. Core QA & governance engines (Lead-operated in M8, automated Day-1 pillars in M9)

- **Instinct QA (`C:/Users/DownTown/.local/bin/instinct.cmd` -> `127.0.0.1:8788`):**
  - Strictly a **Read-Only QA Worker** (`role = 'qa'`, max `1` serialized instance host-wide, outside `outbox` so Supervisor Lease heartbeats never stall).
  - Audits critical slices (`<= 3,740` UTF-16 budget) via `instinct qa-audit --json ... --lead-pack ... --yes` and requires `VERDICT: CLEAN` on the exact commit `SHA` (in M9: wired via `supervisor/src/qa/instinct-{slicer,adapter}.ts` with `// [DELETED]` diff preservation, `original_severity` triage handoff, and `tests/qa/` repro specs).
- **Muse AI ("رفاعي" via `C:/Users/DownTown/.config/factory/tg-hub.mjs`, `tg.mjs`, `board.mjs`):**
  - Asynchronous external governance & board mirror (`@Muse [factory]`, `@Lead [TAG]` + `SHA` verification, consuming `tg-bus.jsonl` with zero competing `getUpdates` pollers).
  - **Hybrid `review_debts` gate (wired in M9 under `supervisor/src/sources/muse/` + `outbox.ts`):** non-critical review timeout on `mX-integration` records a `review_debt` and allows integration progress, whereas **promotion to `main` and milestone close are Hard Blocked** until `open_debts === 0` and Muse approves the exact `SHA`.
