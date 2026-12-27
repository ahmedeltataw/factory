# Fleet: who builds, who reviews, how to start them

The only place for models, accounts and quotas. Verified 2026-12-23.

## Allocation

| Family | Share | Accounts | Models | Use |
|---|---|---|---|---|
| Codex | ~50% | `codex`, `codex_250`, `codex_sol_1000`, `codex_4`, `codex_5` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6.1-sol` | build; review Gemini-built work |
| Gemini 4 | ~42% | `AGY_1` = `antigravity`, `AGY_2` = `antigravity_agy_eltatawy30`, `AGY_3` = `antigravity_agy_3` | `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-4-hydrogen` | build; review Codex-built work |
| Claude | at most 8% | `claudeAgent` | `claude-opus-5-6`, `claude-sonnet-5-6` | third review on high-risk cards and critical Brain decisions only |
| OpenCode | 0% | | | emergency only: two primary families exhausted at once and `data_class === 'open'` |

- The owner excluded `AGY_4` (2026-12-23): use the three Gemini accounts above.
- Codex effort is `xhigh` on high and critical cards and on reviews.
- At most 5 workers on the host (16 GB RAM), of which at most 2 are T3 `delegate_task`. Instinct: 1.
- Use only the model IDs in the table; `gemini-3.8-flash*` and `gemini-4-argon*` are retired.

## Codex

`codex` and `codex_250` use the relay (add `--read-only` for a review):

```
node "C:/Users/DownTown/.claude/skills/codex-delegate/scripts/relay.mjs" --brief <brief.md> --cd <worktree> --model gpt-6.3-astra --effort xhigh
```

`codex_4` and `codex_sol_1000` (preferred by the owner) and `codex_5` reject `codex exec` with 403. Use T3 `delegate_task` with `gpt-6.1-sol` and `reasoningEffort: "xhigh"`, and fill `EDIT_METHOD` in the brief (`apply_patch` runs through PowerShell 5.1 and corrupts quotes: tell the builder to write a Node edit script with a single-quoted here-string `@'...'@ | Set-Content <temp>.mjs -Encoding utf8` and run it).

The Codex sandbox denies Windows CIM, so the Lead runs real-process tests.

## Gemini (Antigravity)

T3 `delegate_task`, or the relay (add `--read-only` for a review):

```
node "C:/Users/DownTown/.claude/skills/agy-delegate/scripts/relay.mjs" --brief <brief.md> --cd <worktree> --model gemini-4-hydrogen
```

Limits of relay runs (verified 2026-11-10, agy 1.5.5):

- Files outside `--cd` are unreadable: inline the rules text into the brief.
- A command runs only if it matches `userSettings.globalPermissionGrants.allow` in `~/.gemini/config/config.json`. Any other command is denied and the run ends with no output. Copy these exact forms into the brief:
  - `pnpm typecheck`, `pnpm build`, `pnpm test`
  - `pnpm exec vitest run <files>`, `pnpm exec tsc --noEmit`
  - `git status`, `git diff`, `git log`
  - `powershell.exe -NoProfile -ExecutionPolicy Bypass -File acceptance/M<n>.ps1 -SkipBaseline -Source <path>`
- Write commands without `cd`, `.\` or `$` (agy's shell expands it).
- Run builders without `--sandbox`, which denies every command; the allow-list is the gate.
- Read-only reviews cannot run git: save the diff as a file in the workspace.
- Only the owner adds allow-rules.

## Claude

T3 `delegate_task` with `role: "review"`, or a read-only native subagent when the Lead is Claude.
