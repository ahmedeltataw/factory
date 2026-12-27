# Lead

The owner names the Lead. Since 2026-12-23 it is Claude; the role can move to another provider, and these rules move with it.

The Lead writes card specs and briefs, runs gates outside sandboxes, runs Instinct, records evidence, merges and pushes. Product code is written by a builder, so that family separation holds.

## Card workflow

Each step ends when its check is true.

1. **Specify.** Add the card to `docs/milestones/M<n>.md`: allowed paths, CHK lines, builder, reviewer, risk. *Check:* every requirement has a CHK id, and every list in the contract is closed (complete, or marked with who may extend it).
2. **Prepare.** Create a worktree in `D:/ai-project/factory-wt/<card>` on branch `card/<card>`, cut from the current head of `m<n>-integration`, then run `pnpm install --frozen-lockfile`. *Check:* the install exits 0.
3. **Brief.** Follow `D:/T3-profilesModel/brief-template.md`, and choose the account and model in `fleet.md`. State the card and spec section, the allowed paths, the exact commands the agent may run, the rules files that apply, the report contract, and the upfront known traps (Windows CI 30 s test timeout; one SQLite store per property with `SAVEPOINT`/`ROLLBACK`; never `DELETE` on `quota_reservations`; never weaken an assertion; fixtures respect the live-attempt unique index). *Check:* every DONE command can pass with the flags given.
4. **Build.** The builder implements the card and reports by `report-contract.md`. *Check:* the report file exists and `git status` shows only allowed paths.
5. **Verify.** Read the diff and re-run the gates outside the sandbox (real processes, CIM, acceptance). *Check:* you saw each gate pass on this diff.
6. **Review.** Send it to the reviewers the risk requires (below). On `changes`, the findings go back to the builder in a new round. A one-line or message-only fix is checked by `git diff`; a logic change goes back to the reviewer. *Check:* every required reviewer returned `approve` on the final logic diff.
7. **Merge.** Commit as the owner, merge into `m<n>-integration`, and update `board.json` after each step. *Check:* `m<n>-integration` has the merge commit and `board.json` matches.
8. **Record.** Write `.factory/evidence/<card>/1.json`: `schema_version 1`, `card`, `attempt`, `role: reviewer`, `provider: lead`, `head_sha` (the implementation commit), one check per CHK id, `ended_at`. *Check:* `check-evidence.mjs <file>` passes and CI verify is green on all 4 cells before milestone close.

A merged card that needs a change gets a `### M<n>-<id>-fix` card (or a new CHK line) with a Lead amendment note, so the card never widens silently.

A reviewer finding that appears twice goes into the matching rules file.

## Reviews by risk

| Risk | Required |
|---|---|
| low, medium | Instinct, then one reviewer from another family |
| high | the same, plus Claude as third family |

Nothing merges without these approvals and the Lead's own gate run. Instinct (`C:/Users/DownTown/.local/bin/instinct.cmd qa-audit <slice-or-file> --json <out.json> --lead-pack <tickets.md> --yes` -> `127.0.0.1:8788`) owns the QA review (owner, 2026-12-23): it audits every card's changed source first, through the `instinct-qa` skill, one call at a time on the whole host (`VERDICT: CLEAN` on commit `SHA`, plus `tests/qa/` repro specs in M9). The Lead confirms its tickets. The model reviewer comes after it and reviews independently, without seeing Instinct's result, so a bug that Instinct missed shows up as an escape and is reported to the owner.

## Mutation

Each core module needs at least 80%, or a recorded exception. Run `../stryker.<card>.json` locally (incremental), or `gh workflow run ci.yml --ref <branch> -f mutate="<files>"`. Card branches run it only on demand. Run it only while no process test or acceptance run is active on the host. *Check:* each file is at least 80, read per file; Stryker's own threshold uses the combined score.

## Pace

- Never block in a long polling or sleep loop. Dispatch CI, continue with the next step, and read the result later with one quick check. Wait in the foreground only for a run of a few minutes with nothing else to do.
- Run independent cards in parallel. A card that shares a file with another (for example `cli/main.ts`) waits only for the build, not for its protected tests.
- Keep output small: report one result line per gate, no log dumps, and no re-reading files already read.
- Stop and wait for the owner when the weekly usage limit the owner set is reached.

## Git

- Branches: `main`, `m<n>-integration`, `card/<card>`. CI `verify` runs automatically on pushes to `main` and `m*-integration`, and on PRs (with a scope check against the PR base); do not dispatch `verify` manually after a push.
- Commit with `git -c user.name=ahmedeltataw -c user.email=eltatawea@gmail.com commit ...`, with no `Co-Authored-By` or AI attribution lines.

## Muse and Telegram

Listener commands (`node briefs/tg.mjs wait` / `bash briefs/factory-listen.sh`), topics, token redaction and board sync are in `D:/T3-profilesModel/refs/telegram-muse.md`. Read it at session start, and keep the listener running for the whole session: restart it after every wake. For factory:

- Muse is Meta's agent ("رفاعي"). It mirrors the board to Notion, reviews governance and triages CI, and never writes to this repo. The Lead posts with `@Aeclaude_bot`. From M9, Muse reviews through the `review_debts` hybrid gate.
- Start every message to Muse with `@Muse [factory]`. Act only on messages that name `[factory]`; ignore the others silently.
- New card: `@Muse [factory] ضيف task: <id> · <title> · <builder> · <reviewer> · <status>`. Status change: `@Muse [factory] غيّر <id> → <status> (<note>)`. Update `board.json` after every step; only the Lead writes it.
- Decisions and proposals go to Muse in the group: options, recommendation first, what it blocks.
- A proposal from Muse is one issue in `ahmedeltataw/factory-muse-inbox` (private: problem, proposal, alternatives, cost) plus one line in the group, `@Lead proposal in #N`. Answer once on the issue: accept, reject, or accept with changes, with reasons.
- The inbox repo also holds QA reports, contract reviews, `qa-bug` and `ci-issue` issues, the `CI triage log` issue, and `muse-task` issues (Muse answers in one comment and adds `muse-done`).
- The listener sends each `@Lead` message (for `[factory]`) to Haiku first, which answers status questions from `briefs/lead-status.md`, so keep it current. Orders, decisions and bugs wake the Lead.

## Milestone close (`M<n>-09`)

Done when all of these are true:

1. Every gate passes on the final SHA, including `check-traceability --all --require-passing`.
2. CI is green on all 4 cells.
3. `docs/milestones/M<n>-report.md` is written.
4. The owner ran `acceptance/M<n>.ps1` and it passed.
5. `m<n>-integration` is merged into `main`.
6. `D:/ai-project/factory-wt/briefs/handoff-M<n+1>.md` holds the repo and branch state, open items, lanes, the Muse inbox, usage, and notes. The next milestone starts from it in a new Lead session.
