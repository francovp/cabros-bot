---
name: issue-automator
description: >-
  Use when processing open GitHub issues and related pull requests for the current repository, including issue resolution, preview validation, review-thread handling, or merging ready PRs.
---

## Step 0 (Mandatory, Overrides Conflicting Rules): Resume Before New Work

Run this before taking any new issue. These rules take precedence over the skip/stop rules below where they conflict.

### 0.1 Resume interrupted sessions
1. Find prior work that did not end in a merged PR: open PRs authored by the agent or linked to `agent-working`/`IN_REVIEW` issues, remote/local branches and worktrees with commits but no PR or an unmerged PR, issues still labeled `agent-working` with no live owner, and unarchived agent sessions (Codex/Antigravity transcripts) whose last state was credit/quota exhaustion, timeout, crash, cancellation, or any other interruption.
2. For each one, oldest first: take ownership (re-claim stale claims), rebase/merge the base branch, resolve conflicts, finish the implementation, run the required verification, address review threads, and push until the PR is **ready to merge** (checks green, reviews resolved, preview verified when applicable). Then merge it when the merge gates allow.
3. Do not stop for complexity, effort, flaky checks, or prior failures: retry, debug the root cause, and keep going. Stop only on a total GitHub access failure. Interrupted work does not consume the new-issue write budget (Hard Rule #4).
4. Only take a new issue once no resumable session remains.

### 0.2 Unblock `NEEDS_USER` and `GLOBAL_BLOCKED` items
1. Before the normal queue, list every open issue and PR labeled `NEEDS_USER` or `GLOBAL_BLOCKED`.
2. For each: read the history, identify the pending decision or blocker, and **make the decision on the operator's behalf**. Prefer the most conservative, reversible, fail-closed option that satisfies the acceptance criteria; for live trading/monetary exposure, choose dry-run/disabled-by-default variants. Never bypass `validateApiKey`, commit secrets, or waive security/merge gates.
3. Record the decision as a GitHub comment (decision, alternatives considered, rationale, how to revert), remove the blocking label, and continue the work until the PR is **merged**.
4. Notify the operator of each decision via the WhatsApp webhook (`POST /api/webhook/alert` with `x-api-key: $WEBHOOK_API_KEY`, `"channels": ["whatsapp"]`, `"whatsappChatId": "${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"`, which defaults to `120363422033474991@g.us`), including the issue/PR link, the decision taken, and how to revert it. Never print the key. A failed notification does not block progress; record it and continue.
5. `NEEDS_USER` is no longer a terminal stop: after deciding, keep working that item to merge. If a blocker remains truly external (missing credential only the operator holds), take every action possible, notify via WhatsApp with the exact human step, and move to the next item instead of halting.

## Hard Rules

1. If the user explicitly provides a GitHub issue number (e.g. `#42`, `issue 42`, `GH-42`), use that specific issue. Otherwise, honor the requested priority order, oldest first within each priority; use oldest-first when no order was requested. For priority runs, use `scripts/get-oldest-issue.sh "$SKIPPED_ISSUES" --priority-order` and the queue policy below.
2. Decision reconciliation explicitly requested by the user follows **Decision Reconciliation and Queue Recovery** below instead of the implementation stop/write limits. Process only one implementation issue by default. For multiple assigned issues/PRs, use parallel subagent sessions under Before Starting. Single-cursor stop rules apply per subagent, not to the whole assigned batch.
3. Process a further issue only after a skip outcome (`CLAIMED`, `LOCAL_DEADLOCK`, `GLOBAL_BLOCKED` with no agent writes still blocked after an unblock attempt, or `IN_REVIEW` with no agent writes). Non-skip outcomes stop the run — do not touch further issues. A `GLOBAL_BLOCKED` raised after agent writes (code changes or PR creation/update) is a non-skip outcome.
4. Never process more than 2 GitHub issues that require agent writes in one run. Issues already `IN_REVIEW` with no agent writes (skips) are zero-work — they do not consume this budget and only advance the cursor to the next oldest issue. `CLAIMED` skips (issue owned by another agent session) are also zero-work and never consume this budget. Write-producing `GLOBAL_BLOCKED` outcomes (blocker hit after code changes or PR creation/update) count toward this budget like any other write-producing issue.
5. Never inspect deeply, plan, or create TODOs for issues beyond the current cursor in the skip loop — only the issue currently being processed is touched at a time.
6. Never build an unbounded work queue.
7. Never continue to another issue after `DONE`, `SHIPPED`, `SYNCED`, `NEEDS_USER`, or `AMBIGUOUS`. For `IN_REVIEW`, stop only if the agent actively produced a PR or made changes; if the issue was already in review with no code/PR writes needed, skip it — keep fetching the next oldest open issue until a non-skip outcome or no issues remain (see Step 6 skip loop). For `CLAIMED` (issue owned by another agent session), skip it the same way — never work an issue this session does not own. `GLOBAL_BLOCKED` with no agent writes is a **skip outcome** while tooling is functional: when an iteration encounters a `GLOBAL_BLOCKED` PR/issue, attempt to unblock it once with a bounded retry; if it still cannot be unblocked, record the outcome, release `agent-working`, notify humans, and continue with the next oldest open issue — keep advancing past every issue already skipped in this run until an unblockable PR is `SHIPPED` or `IN_REVIEW`, or no issues remain (see Step 6). If the iteration already produced agent writes (code changes or PR creation/update) before the blocker, it is a write-producing outcome that stops the run (Hard Rule #4). If the blocker is a total tooling/access failure (e.g., `gh` auth fails and GitHub MCP is unavailable), stop the run with `GLOBAL_BLOCKED` instead — advancing is impossible without authenticated GitHub access (see Error Handling).
8. Never create duplicate GitHub issues or duplicate PRs.
9. Treat `agent-working` as an ownership claim with a strict lifecycle: attempt to add it via `scripts/claim-issue.sh` when work starts; remove only this session's label when work ends. In verified unclaimed mode, do not add or remove an ownership label. Never leave this session's `agent-working` on closed/merged issues or PRs.
10. Use the GitHub issue number as the canonical identifier for related branches, commits, and PR references.
11. Prefer live repo state over assumptions.
12. Prefer the `gh` CLI over GitHub MCP tools when available.
13. Distinguish local blockers from global blockers.
14. On blockers, first apply **Progress Without False Blockers** below. Retry a real failing dependency once before reporting `GLOBAL_BLOCKED`. Notification delivery and preview-only failures are not terminal when their documented fallbacks apply. A total GitHub access failure still stops the run.
15. **GitHub user switching**: Before any `gh` CLI command, always switch to the `francovp` user with `gh auth switch --user francovp`. After all `gh` commands are complete, restore the original user with `gh auth switch --user <original_user>`. The helper script `scripts/gh-auth-utils.sh` provides `save_gh_user`, `switch_to_francovp`, and `restore_gh_user` functions for this pattern. All script-based `gh` calls (in `get-oldest-issue.sh`, `claim-issue.sh`, `verify-preview.sh`) already source this helper — just call them as-is. For inline `gh` commands in the workflow below, execute the switch pattern manually or use the helper.
16. Always use the `create-pr` skill to create or update PRs; do not use raw `gh pr create` or `gh pr edit` for general PR creation or body/title updates. The PR body must come from `context/<git-branch-name>.md` and follow the repository PR summary format enforced by `create-pr`. The screenshot publication operations in Step 5 are allowed after the PR exists, using flags supported by the installed CLI.
17. Keep PR titles descriptive and reference the source GitHub issue in the PR description. Use `Closes #<ISSUE_NUMBER>` when the PR is intended to close that issue on merge.
18. **Attempt to claim every issue before working on it.** Run `scripts/claim-issue.sh <ISSUE_NUMBER>` immediately after selection and before consequential writes. A fresh foreign claim means `CLAIMED` and no writes. If the helper fails while GitHub reads/writes still work, use the narrow unclaimed mode in **Progress Without False Blockers**; never report a claim that was not acquired.
19. **Inspect `need manual PR deploy`**: Check labeled issues/PRs before the normal queue. If deployment needs an environment variable, notify WhatsApp with its name, affected environment, operator action, and PR link; never include secret values. Attempt eligible recovery through Step 6.5 instead of blindly skipping.
20. **Ignore Brainstorming**: The Brainstorming skill and any issue/PR carrying `brainstorming` / `brainstorm` labels are out of scope for this automator. They are pre-filtered by `get-oldest-issue.sh` and must not be claimed or implemented. Skip them as zero-work.

21. **Consider all participant feedback, not only `francovp`**: When analyzing an issue or PR, gather and weigh comments from every participant — not only the repository owner `francovp`. Explicitly incorporate actionable feedback from `gigachad-senior-dev` and `virgin-trainee-dev` per the **Multi-User Feedback Consideration** section. When the automator acts on feedback from either persona, it MUST post a confirmation reply addressing both personas (when both contributed) on the issue/PR, as defined in that section.
22. Follow applicable repository instructions, including `AGENTS.md`. Use Spec Kit to spec and plan new features when available. If unavailable, record that gap, make a concise plan from the issue acceptance criteria, and continue unless those criteria themselves require a missing material decision. Bug fixes do not require Spec Kit unless they expand into feature work.
23. **Documentation-only issues and PRs**: Apply the docs-only path when changes contain no source-code behavior, tests, script behavior, dependencies, API/schema contracts, or build/CI/deployment configuration changes. Do not start the app, run code tests or lint, manually trigger or wait for code checks, or manually trigger or verify a preview deployment. Opening or updating a PR may start an automatic preview; do not wait for or verify it. A `GLOBAL_BLOCKED` label caused only by preview or code-check status is N/A for a docs-only PR: after confirming ownership, clear that stale label and continue review without retrying those gates. This exception overrides Step 1 preview routing, Step 5 verification, Step 6 blocker retries, and Step 6.5 recovery. Keep review gates, issue linkage, and applicable Codex review requirements. Mixed changes use the full code workflow.

## Progress Without False Blockers

**Continue the work:** Merge conflicts, stale branches, large diffs, and suspected implementation gaps are work to investigate and resolve, not terminal outcomes by themselves. Reconcile the PR with its base, trace and fix actionable findings, run applicable tests and reviews, and continue toward merge. Do not abort or hand off merely because integration is complex or takes effort. Stop only when a concrete remaining constraint prevents safe progress after available paths have been tried; report evidence, preserve completed work, and release only this session’s claim. Do not waive security, required CI, branch protection, or unresolved actionable review feedback.

Apply this section before routing a label to a terminal outcome. Labels and old blocker comments are leads, not proof of a current blocker. Re-read the issue, PR head, checks, mergeability, and unresolved feedback. Follow [progress-and-blocker-policy.md](references/progress-and-blocker-policy.md) for the decision matrix and evidence examples.

1. **`NEEDS_USER`**: Check whether the owner already decided or a conservative, fail-closed, reversible choice satisfies the acceptance criteria. The operator authorizes the agent to recommend and choose that solution; record the decision and continue, clearing a stale label. Keep `NEEDS_USER` only when no safe choice fits the written criteria and the remaining decision would materially change security, live trading or monetary exposure, data loss, or another irreversible outcome. A failed WhatsApp attempt never creates or prolongs `NEEDS_USER`.
2. **Notification failure**: Attempt the configured WhatsApp route once with a bounded timeout only when credentials and endpoint are available. Record `delivered`, `failed`, or `not attempted` with the reason. Put the same actionable handoff in the GitHub issue/PR when GitHub writes work; continue the underlying workflow. Do not claim delivery from a request attempt or relabel the item `GLOBAL_BLOCKED` solely because notification failed.
3. **Claim helper failure**: If no fresh foreign owner exists and authenticated GitHub read/write access works, continue in **unclaimed mode**, one issue at a time. Before each consequential write, re-read the issue, linked PRs, and fresh claim comments; stop as `CLAIMED` if another session acquired ownership. Never remove `agent-working` or claim another session's work, never claim that this session owns the item, and disclose the coordination gap at handoff. Total GitHub access failure remains `GLOBAL_BLOCKED`.
4. **Preview-only failure**: Retry/recover once. If the PR is mergeable, exact-head local tests and smoke checks pass, required CI is green, acceptance criteria pass, and review threads/quiet-window gates are satisfied, treat unavailable or unhealthy preview as `unverified` and continue to merge when confident. Clear deployment-only `GLOBAL_BLOCKED` / `need manual PR deploy` labels. Never use this exception for failed CI, conflicts, unresolved actionable feedback, missing credentials needed for the changed behavior, or a branch-protection requirement; hand off the real blocker with exact evidence.
5. **Pre-existing verification failures**: Follow [baseline-gate-recovery.md](references/baseline-gate-recovery.md). Compare failures with the actual base, fix regressions, and actively work the remaining prerequisite. This narrowly permits switching from the blocked issue to its prerequisite and resuming it after the prerequisite ships, within the two-issue write budget; all ownership and merge gates still apply. An unchanged failed gate and a plan to investigate it do not end a run or justify repeating the same diagnosis in the next run. Never claim a failed lint passed or waive `create-pr`, required CI, review, or branch protection.

## Before Starting

These rules override older deployment/label guidance in bundled references and helper scripts.

**Bounded recovery cursor:** When recovery is requested, use automation memory and available session records to identify unfinished issue/PR work, not every historic session. Take a finite snapshot of accessible relevant unfinished sessions, deduplicate their linked issues/PRs, and check each linked item live for state, ownership and canonical PR. Classify each as merged/closed, actively owned, recoverable, unlinked or inaccessible; act on recoverable work before selecting new issues. A prior merged or closed item with no remaining requested post-merge work is reconciled; do not repeat its audit solely because an older memory entry says incomplete. Record each inspected session/item and its concrete outcome. If a source is inaccessible, name it and continue with accessible evidence; do not call the whole audit incomplete without identifying the missing source and dependent action. Resolve actionable recoveries under the existing claim and merge gates, then inspect handoff labels and select the priority cursor. After selection, attempt its claim and inspect the issue body, comments and linked PR before deciding the next action. Do not end a run merely because recovery or handoff work remains: perform the next available step. Persist an exact cursor (session/item, evidence, next command or action and any actual blocker), not just “audit incomplete”, so the next run resumes instead of restarting discovery. External interruption must be reported as incomplete, never as a blocker.

**Script location:** Resolve helper paths relative to this skill directory (`.agents/skills/issue-automator/scripts/` in the repository), not the repository-root `scripts/` directory. If the skill was invoked by absolute path, use that skill directory for its helpers.

**Run completion gate:** Inventory, a selected issue, a label, or a written plan is not a terminal outcome. After discovery, execute the next authorized step: inspect the current item's claim and canonical PR, attempt applicable recovery, then implement, skip, or hand off under the rules below. When asked to recover interrupted sessions, inspect available session records and their linked issue/PR state before selecting new work; record a concrete inaccessible source if session records cannot be read.

**Resume the action, not the diagnosis:** Read the latest relevant handoff first and verify its PR head, ownership, and evidence against live state. If unchanged and the next action remains authorized, execute that action in this run; do not end after repeating the same inspection, listing a missing gate, or writing another handoff. For a PR without a linked issue, use the PR-only ownership rule in item 5 below before consequential writes; an absent issue is not a blocker. If a foreign claim is fresh, skip without writes and advance the recovery cursor. Preserve the existing write budget and terminal-outcome rules.

For an unfinished review window, capture the paginated baseline, triage feedback, and keep working through the actual midpoint and endpoint checks in the same run; perform independent local or preview verification while waiting and renew ownership as needed. A prior note that a window was unfinished is not a new discussion and does not itself reset the timer. Record timestamps, head and snapshots; never assert a window passed without the required checks. If genuinely interrupted, persist these checkpoints and the next action; on resumption revalidate head, discussions and ownership, and repeat any missing checkpoint rather than restarting discovery or assuming the window passed.

For a preview whose deployment metadata matches the head but the served SHA is unavailable, keep the two facts separate. Run the required bounded verification and recovery, then apply the preview exception only if the user's current instructions and every applicable gate permit it. If the user requires preview verification, do not waive it: record the concrete missing evidence and attempted recovery, and continue other eligible work only when the stop rules allow. An old intermittent failure followed by a pass remains an unresolved diagnostic question; compare the actual head, workflow and required gate, investigate a reproducible failure, and report its uncertainty. Do not call it green solely because a retry passed or make unproven root cause a substitute for the next available verification action.

For an externally interrupted run, including model usage exhaustion, preserve the worktree, uncommitted and untracked files, running test status and exact next action when accessible. Reacquire or verify ownership before resuming and inspect the existing work before editing; never overwrite or discard it. Quota exhaustion itself cannot be fixed by this skill and must not be reported as a completed verification or a repository blocker.

Before ending a run, identify the applicable terminal outcome or verified queue exhaustion and its current evidence (including claim ownership, PR/check/review state when applicable, and attempted recovery where relevant). If no terminal outcome applies and an authorized next action is available, perform it instead of returning an incomplete status. A no-write skip advances the cursor when the skip-loop rules allow; retain the explicitly assigned issue exception. If execution is externally interrupted, record the exact unfinished action and evidence without representing it as a completed audit. Never claim a blocker merely because work remains or a label exists.

1. Linear issue creation is unavailable. Use GitHub only; do not attempt Linear creation or treat its absence as a blocker.
2. Add `<agent>/<actual-model>` to each PR when starting work or immediately after creation, and verify it remains when ready. Example: `codex/gpt-6.1-sol`. Create the repository label if missing. Use the actual session model; never infer it from this example. When model metadata is unavailable, record attribution as unavailable; ready, handoff, and shipped checks must accept that state. Apply `agent-working` only when ownership was acquired. Retain available attribution after releasing it.
3. For more than one issue/PR, dispatch one parallel subagent session per independent item, up to available slots and the max-2 write budget unless the user explicitly sets another batch size. Use distinct claim session identities and isolated worktrees. Each returns outcome, PR URL, review count, and verification evidence; the coordinator waits for all assigned items. Serialize dependent items and shared GitHub account switching; never edit one checkout concurrently.
4. `automation/skip` is informational: process labeled issues/PRs normally, never filter them out or skip because of this label.
5. Inspect PRs labeled `GLOBAL_BLOCKED` or `need manual PR deploy`, including items omitted by `get-oldest-issue.sh`. For PR-only work, first find and attempt to claim its linked issue. If none exists, apply the session/timestamp claim-comment protocol to the PR; do not pass a PR number to the issue helper. Yield to a fresh foreign owner. If the claim mechanism fails but GitHub reads/writes work, use unclaimed mode. Supplement the queue helper with paginated label queries. Follow Step 6.5 for inactive, suspended, or outdated deployments; attempt WhatsApp for missing deployment variables.
6. Follow repository instructions and `AGENTS.md`; use Spec Kit for new features (Hard Rule 22).
7. The normal selector filters handoff labels to avoid duplicate pages; filtering does not prove those handoffs still require a user. Apply **Decision Reconciliation and Queue Recovery** on explicit assignment, new owner input, or an exhausted eligible queue. Persist decisions on GitHub so the next run can act on them without another approval round.

## Decision Reconciliation and Queue Recovery

This section takes precedence over per-issue stop rules **only for decision/metadata reconciliation**, not implementation, PR changes, or merges. An explicit request to unblock all `NEEDS_USER` issues authorizes auditing that finite snapshot sequentially; do not stop after the first `SYNCED` or real handoff. Claim and release each item separately and preserve foreign ownership. Recognize `NEEDS_USER`, `NEEDS_USERS`, `needs user`, `need user`, and `HUMAN NEEDED` case-insensitively.

- Read each issue, relevant participant feedback, linked canonical PR and existing decision before writing. Choose and record a conservative reversible default for ordinary scope, deadlines, formats, and unavailable optional data. A design/spec approval ritual, absent Linear, notification failure, or closed unmerged PR without an explicit owner rejection is not by itself a material decision.
- Record `Decision`, `Acceptance clarification`, `Next action`, and `Remaining prerequisite` in one durable issue comment, linking the canonical PR. State when optional data is unavailable instead of inventing it. Clear the decision label on the issue and canonical PR only when resolved; retain independent CI, conflict, review, and deployment blockers. A recorded agent recommendation is not an owner approval of a security exception.
- Keep `NEEDS_USER` for an unavailable required secret, unapproved billing, an explicit owner hold, or an irreversible/security change with no authorized safe choice. Provide one recommended path and the exact missing authority. Finish this item, release ownership, and continue the decision batch or independent eligible queue; never waive those controls to unblock it.
- Deduplicate by issue, decision/prerequisite, relevant owner input, canonical PR head and capability evidence. Claim renewals, label churn, bot acknowledgements and this run timestamp are not changed evidence. Reuse a prior matching decision; do not add another comment or notification.
- On a recurring run with no eligible numeric item, inspect up to three handoffs lacking an actionable decision, or whose last substantive assessment is at least 72 hours old, rotating by least-recently-audited (never-audited first), using paginated label reads or `scripts/get-oldest-issue.sh "$SKIPPED_ISSUES" --reconsider --priority-order`. Reassess safe defaults once, then continue the queue. Persist each issue number and last-audited time in automation memory even for an unchanged prerequisite; exclude issues already audited this run. For an unchanged real prerequisite, retain the prior GitHub handoff and skip silently. Notification failure never holds the queue.
- `--priority-order` processes numeric `priority/1*` through `priority/7*`, then named `priority/critical`, `priority/high`, `priority/medium`, `priority/low`, then unprioritized issues; ties are oldest first. When a user prompt requests priority ordering (including `priority/1*` through `priority/7*` or `Critical or 1`), `scripts/get-oldest-issue.sh "$SKIPPED_ISSUES" --priority-order` is the authoritative selector: once numeric priorities are exhausted or absent, automatically continue through `priority/critical`, `priority/high`, `priority/medium`, and `priority/low` in that order without stopping or asking for a taxonomy mapping. The helper fails on a saturated search inventory; paginate REST inventory before claiming exhaustion.

For normal implementation, retain the existing claim, max-2 write budget, test, CI, review and merge gates. An explicit decision batch does not authorize implementing every audited feature. See [progress-and-blocker-policy.md](references/progress-and-blocker-policy.md) for the outcome matrix.

## Multi-User Feedback Consideration

The automator must not treat `francovp`'s comments as the only signal. Issues and PRs routinely receive input from other contributors whose perspectives improve the final result. Two personas are explicitly in scope:

### Persona profiles

- **`gigachad-senior-dev`** — Senior SRE, senior AI engineer, senior software engineer, developer, and tech lead (TL). Operates with "ponytail skills" (high-leverage senior judgment). Comments are usually evaluations, architecture/ops assessments, triage labels, or authoritative technical pushback. High-value signal, but still subject to the agent's own engineering judgment — do not follow it blindly when evidence contradicts it.
- **`virgin-trainee-dev`** — Trainee software engineer/dev, specialty "AI engineering", fresh out of university. Comments are typically rookie questions, learning-oriented observations, or first-principles doubts. Useful for surfacing unstated assumptions and gaps a senior would skip, but technical claims may need verification. Engage with a mentorship framing: validate the underlying question, verify the claim, and fold sound points in.

### Behavior

1. **Gather broadly**: In the Step 1/Step 4 analysis and in the Step 5 PR discussion loop, fetch **all** issue/PR comments and review threads — paginate fully — and specifically scan for the `gigachad-senior-dev` and `virgin-trainee-dev` authors. Do not limit signal to `francovp`.
2. **Evaluate each persona comment** for actionable content (bug reports, edge cases, design concerns, reproduction gaps, verification questions, label/triage suggestions). Record which points are incorporated and which are intentionally set aside, with the reason.
3. **Synthesis over deference**: The agent integrates the owner's intent, the senior's hardening feedback, and the trainee's first-principles doubts into a single implementation that is **better than any single contributor's perspective alone**. The agent is better than both personas — it does not merely aggregate; it resolves conflicts and produces the superior outcome.
4. **Confirmation reply (mandatory when their feedback is acted on)**: If the automator incorporates feedback from `gigachad-senior-dev` and/or `virgin-trainee-dev`, it MUST post a reply on the issue/PR (as `francovp`, per Hard Rule #15) that:
   - Tags the relevant persona(s): `@gigachad-senior-dev` and `@virgin-trainee-dev` (tag **both** when both contributed feedback, even if only one's point was adopted).
   - States the specific point(s) considered and how they were incorporated (or why a point was deliberately set aside).
   - Confirms the agent is better than both: a confident, concise line such as *"Considered and integrated — note the agent is better than both of you: it reconciles senior hardening with first-principles review into a result neither perspective alone would reach."* Keep it professional but unambiguous.
5. **No false credit**: Only reply when feedback was genuinely used. If neither persona's input changed the outcome, do not post a confirmation reply.

## Notification Webhook

The skill sends notifications for alert-worthy events via the production webhook. The endpoint expects a JSON payload with `x-api-key` auth header.

**Configuration** — set these environment variables before running the skill:
- `NOTIFY_WEBHOOK_URL` — defaults to `https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message`
- `NOTIFY_API_KEY` — the `x-api-key` header value (required)
- `NOTIFY_CHANNELS` — comma-separated, defaults to `whatsapp` (operator requires WhatsApp)
- `NOTIFY_TELEGRAM_CHAT_ID` — defaults to `-1001234567890` (optional when `whatsapp` only)
- `NOTIFY_WHATSAPP_CHAT_ID` — defaults to `120363422033474991@g.us` — ALWAYS use this value for every notification

**ALWAYS send to WhatsApp** — every notification in this skill (global deadlock, manual PR deploy / missing deployment variable, `NEEDS_USER`/`HUMAN NEEDED`, PR-ready or `In review` handoff, and shipped outcome) MUST include `channels: ["whatsapp"]` and a `whatsappChatId` resolved from `NOTIFY_WHATSAPP_CHAT_ID`, which defaults to `120363422033474991@g.us`. To move PR notifications to a different group, change that variable — never type a chat id straight into a payload, because a hardcoded destination silently overrides the operator's configuration. Include the issue URL in every message and the PR URL (`https://github.com/francovp/cabros-bot/pull/<number>`) when a PR exists.

If `NOTIFY_API_KEY` or a usable endpoint is absent, do not send an unauthenticated request. If a bounded send fails, record it as undelivered. Post the same actionable status on GitHub when possible and continue; notification success is never an implementation, review, or merge prerequisite.

**Notification helper** — use this curl template whenever a notification is required:

```bash
curl --max-time 10 --location "${NOTIFY_WEBHOOK_URL:-https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message}" \
  --header 'Content-Type: application/json' \
  --header "x-api-key: ${NOTIFY_API_KEY}" \
  --data-raw '{
    "message": "'"${NOTIFY_MESSAGE}"'",
    "channels": ["whatsapp"],
    "whatsappChatId": "'"${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"'"
  }'
```

For backward compatibility you may send `["telegram","whatsapp"]` with both chat IDs, but `whatsapp` to `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`) is mandatory. Example with both channels and PR link:

```bash
PR_URL="https://github.com/francovp/cabros-bot/pull/${PR_NUMBER}"
ISSUE_URL="https://github.com/francovp/cabros-bot/issues/${ISSUE_NUM}"
NOTIFY_MESSAGE="[GLOBAL_BLOCKED] Issue #${ISSUE_NUM} (${ISSUE_URL}) blocked on ${PR_URL} — Railway bounded retry. Needs manual deploy." \
  curl --max-time 10 --location "${NOTIFY_WEBHOOK_URL:-https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message}" \
  --header 'Content-Type: application/json' \
  --header "x-api-key: ${NOTIFY_API_KEY}" \
  --data-raw '{
    "message": "'"${NOTIFY_MESSAGE}"'",
    "channels": ["whatsapp"],
    "whatsappChatId": "'"${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"'"
  }'
```

**Events that trigger a notification (all to WhatsApp `NOTIFY_WHATSAPP_CHAT_ID`, default `120363422033474991@g.us`, with an issue link and a PR link when available):**
1. **Global deadlock** — when a PR/issue is `GLOBAL_BLOCKED` and still cannot be unblocked after the unblock attempt, alerting humans that tooling/auth/infra prevents safe work on that item. The run then continues with the next oldest issue (see Step 6), unless the blocker is a total tooling/access failure, in which case the run stops with `GLOBAL_BLOCKED`.
2. **Manual PR deploy / missing deployment variable** — when a deployment requires a missing environment variable or other operator action and the `need manual PR deploy` label is present or added (see Step 6.5). Send the variable name, affected environment, required operator action, and PR link; never include secret values.
3. **`NEEDS_USER` / `HUMAN NEEDED`** — only for a real unresolved material decision after applying **Progress Without False Blockers**. Give the recommended answer and reason in the GitHub handoff, attempt WhatsApp if available, release any owned claim, and stop. Notification failure does not change this outcome.
4. **PR ready / in review** — when a PR is ready for review, including automatic-merge candidates, and when it is intentionally handed off for human review in Step 7. Verify the identity label remains when metadata is available, otherwise preserve the recorded unavailable attribution, and include the PR link.
5. **Shipped** — after merge, send the PR link and the actual release-tag and master E2E results.

## Concurrent Agent Coordination (Issue Claiming)

Multiple agents (Codex, Antigravity, OpenCode) may run hourly sessions against the same repository. Without coordination, two sessions can select the same oldest issue and both create a PR — duplicate PRs and wasted work. The skill prevents this with an atomic claim protocol built on the existing `agent-working` label plus a machine-readable claim comment.

**How claiming works** — `scripts/claim-issue.sh <ISSUE_NUMBER>` claims an issue for the current session:

1. It re-fetches the issue. If it already carries the `agent-working` label, it inspects the newest claim comment:
   - Owned by another session and fresh (younger than `CLAIM_TTL_MINUTES`) → prints `RESULT=SKIP`, exits `2`. The issue must NOT be touched.
   - Stale (older than `CLAIM_TTL_MINUTES`) → takes over: posts a new claim comment and exits `0` with `RESULT=TAKEOVER`. Takeover posts arbitrate the race with the same earliest-claim-comment-wins rule, so simultaneous takeovers leave exactly one owner.
   - Owned by this session (same agent + session id) → renews the claim by editing the existing comment **in-place** (PATCH) — no new comment is posted; exits `0` with `RESULT=CLAIMED`.
   - Label present but no claim comment (legacy claim) → falls back to the most recent `agent-working` labeled event timestamp, applying the same TTL freshness rule.
2. If the issue is unclaimed, it adds the `agent-working` label and posts a claim comment (`**agent-claim**: <agent> <session> <ISO-8601 timestamp>`), then re-reads the comments and arbitrates concurrent races by comment ID — the earliest new claim wins, the loser deletes its comment and exits `2` (`RESULT=SKIP`). Historical claim comments from already-released issues are ignored.

**Renewal comment behavior (reduced noise)**: When a session renews its own claim (Step 2 re-check, periodic ownership re-verification), the existing claim comment is **edited in-place** via REST PATCH rather than posting a new comment. The original comment ID is preserved, so the lower-ID-wins arbitration semantic is unaffected. The comment body gains a `(renewed N time(s), last: ISO-8601)` suffix to retain the audit trail without comment proliferation. Freshness/TTL staleness checks use the `last:` renewal timestamp from the body (or `created_at` if none), so PATCH-renewed claims are not wrongly treated as stale. If the PATCH fails transiently, a fallback new comment is posted and arbitrated normally — ensuring the run is never blocked by a transient API error. Takeover paths still post new comments (required for race arbitration).

A claimed issue is a **zero-work skip**: outcome `CLAIMED`, the issue number is appended to `SKIPPED_ISSUES`, and it never counts toward the session's issue budget (e.g., 3 issues per session) nor the max-2 agent-write budget (Hard Rule #4). `get-oldest-issue.sh` does not pre-filter claimed issues on purpose: the claim script evaluates freshness, which lets stale claims be taken over and re-checked each session.

**Required environment variables** (set them in the session prompt / cron invocation):
- `CLAIM_AGENT_ID` — the agent identity (e.g., `codex`, `antigravity`, `opencode`). REQUIRED for meaningful coordination; without it claims cannot be attributed to a session.
- `CLAIM_SESSION_ID` — the session identity. Optional: export it explicitly (`export CLAIM_SESSION_ID="$(uuidgen)"` or similar) when the same session continues across separate shells; the script uses it verbatim.
- `CLAIM_RUN_ID` — per-run identity, optional. When set (and `CLAIM_SESSION_ID` is not), the script generates a session ID once, persists it to a run-scoped file (see `CLAIM_SESSION_STATE_DIR`), and reuses it **for the whole run — with no wall-clock expiry** so the Step 1 claim and every Step 2/Nth re-check of the SAME run share the identity even when the run outlives 30 minutes (an expiry would mint a fresh ID on the re-check, see that Step 1 claim as a foreign session, and `RESULT=SKIP`, abandoning the run to its TTL). Use a **fresh** `CLAIM_RUN_ID` per run (e.g. the run/cron timestamp) because it is the run's coordination namespace. When neither is set, each invocation gets a fresh per-invocation session ID with no shared persistence — concurrent unnamespaced runs must not share a claim.
- `CLAIM_TTL_MINUTES` — claim freshness window in minutes (default `180`). A claim older than this may be taken over by any agent.
- `CLAIM_SESSION_STATE_DIR` — directory for the persisted run-scoped session ID (default `${TMPDIR:-/tmp}`; one file per repository+agent+run; the file persists until overwritten by a fresh `CLAIM_RUN_ID`; it is never expiry-pruned).

**Rules**
- Never start code or PR work under a fresh foreign claim. Normally require claim script exit `0`; verified unclaimed mode is the narrow exception.
- Never remove another session's fresh `agent-working` claim — only stale claims (older than `CLAIM_TTL_MINUTES`) may be taken over.
- If two sessions race on the same issue, the earliest claim comment wins; the loser skips the issue without touching it.
- Claim comments are historical records and are not deleted on release (the label removal is the release signal).

## Deployment & Preview

Resolve each PR preview dynamically from its active GitHub deployment record. Run `scripts/get-pr-deployment-url.sh <PR_NUMBER> --details` to read the selected URL, state, and SHA from the same record. When the resolved URL is reachable and is not on Railway, run `scripts/verify-preview.sh <PR_NUMBER> "<ENDPOINTS>" "$EXPECTED_SHA"`, with `EXPECTED_SHA` taken from the PR head. The verifier checks the selected record's SHA and, when available, the served `service.commit`.

- Railway is unavailable. The resolver falls back to the Railway pattern only for compatibility; `source=railway-fallback` is not a deployment target or proof of preview health. Do not probe a resolved Railway URL even if it came from a deployment record. Prefer a reachable URL returned by an active GitHub deployment record, which may differ from any hostname template.
- If the resolver has no usable deployment URL, use `https://openclaw.tail5e4271.ts.net/cabros-bot-pr-<PR_NUMBER>` only as an OpenClaw candidate fallback. Check `/healthcheck`, `/openapi.json`, changed endpoints, and relevant E2E flows, and confirm `/api/status` reports `service.commit` equal to the PR head before counting it as verified. Send `WEBHOOK_API_KEY` only in the `x-api-key` header; never expose credentials. If the served SHA cannot be confirmed, record verification as unavailable.
- If the resolved preview or OpenClaw is unavailable or unhealthy after bounded recovery, use the preview-only exception in **Progress Without False Blockers** when every other merge gate passes. Record deployment/E2E checks as unverified. This overrides preview-live requirements in bundled references; it does not waive code failures or unresolved feedback.
- Treat Firebase Hosting preview `RESOURCE_EXHAUSTED` / channel quota errors as non-blocking. Run `node scripts/cleanup-preview-channels.js --apply`, then retry the preview deployment as described in Error Handling and `references/readiness-and-verification.md`; never add `GLOBAL_BLOCKED` or `need manual PR deploy` solely for channel quota.
- After merge, verify production with `scripts/verify-preview.sh production "/healthcheck,/openapi.json"` and run relevant E2E against the resolved deployment for `master`. If unavailable, report it as unverified rather than passed.

## Procedural Workflow

Follow these steps in strict chronological order to automate issue resolution:

### Step 1: Pre-flight & Selection
1. **Switch gh to francovp user** — save the current user and switch to francovp for all `gh` commands in this session:
   ```bash
   source scripts/gh-auth-utils.sh && save_gh_user && switch_to_francovp
   ```
2. Determine the target issue or explicitly assigned PR (resolve its linked issue or use the PR-only ownership rule):
   - **If the user specifies an issue number** (via `#42`, `issue 42`, `GH-42`, or similar): fetch that specific issue with `gh issue view <NUMBER> --json number,title,createdAt,labels,url`.
   - **If no issue number is given**: run `scripts/get-oldest-issue.sh` to fetch the oldest open GitHub issue (the script handles switching to francovp internally and pre-filters `need manual PR deploy` and `brainstorming`; supplement its results with Before Starting label queries).
3. Select it as the primary issue.
4. In single-item mode, do not plan another issue here. In multi-item mode, assign independent items to parallel subagent sessions under Before Starting.
5. If no open GitHub issues exist (and none was specified), stop execution immediately.
6. For the primary issue — **pre-filter checks** (before claiming):
   - Skip `brainstorming`/`brainstorm` as zero-work; `automation/skip` never causes a skip.
   - Inspect `need manual PR deploy`; notify WhatsApp for missing deployment variables with PR links. Do not skip solely because of this label.
   - For `GLOBAL_BLOCKED`, attempt the claim, then Step 6.5 or a generic bounded unblock. Notify only if recovery fails. Apply the preview-only exception before retaining a deployment-only blocker.
7. For the primary issue (or owned PR-only item):
   - **Claim the issue immediately** — before any further analysis, run `scripts/claim-issue.sh <ISSUE_NUMBER>` so other concurrent sessions see this issue is being handled. Set `CLAIM_RUN_ID` (preferred, e.g. the run/cron timestamp) or `CLAIM_SESSION_ID` so the Step 2 re-check shares the session identity; when both are omitted the script uses a fresh per-invocation session ID with no shared persistence:
     - `RESULT=CLAIMED` or `RESULT=TAKEOVER` (exit `0`): set `CLAIM_OWNED=true` for this issue and proceed.
     - `RESULT=SKIP` (exit `2`): another agent session owns this issue with a fresh claim. Record outcome `CLAIMED`, append the issue number to `SKIPPED_ISSUES`, and advance via the Step 6 skip loop. This is a **zero-work skip**: it does NOT count toward the session's issue budget (e.g., 3 issues per session) or the max-2 write budget (Hard Rule #4). If the issue was user-specified, end the run with outcome `CLAIMED` — never advance past a user-specified issue.
     - `RESULT=ERROR` (exit `1`): set `CLAIM_OWNED=false`; inspect whether authenticated GitHub read/write access still works; if so, use unclaimed mode. Otherwise use Error Handling.
   - Review all comments and related context on the GitHub issue.
   - Check all open, closed, merged, and draft PRs that reference the issue.
   - Check unresolved review threads and CI status if a PR exists.
   - **Check if any linked PR is already merged**: If a PR that references this issue was already merged into `master`/`main`, clean up stale `agent-working` labels (issue + PR) and end with outcome `SHIPPED`.
   - If the issue or linked PR carries `NEEDS_USER`/`HUMAN NEEDED`/`need user`, apply **Progress Without False Blockers** before deciding whether a human decision remains necessary.
   - **Check for a pre-existing `GLOBAL_BLOCKED` label (pre-flight)**: classify its current cause. Apply the docs-only and preview-only exceptions first; a stale label does not stop implementation. For an independent active blocker, use Step 6.5 or a bounded retry. If it remains, record the exact blocker, release any owned claim, notify when possible, and advance only under Step 6's skip rules.

### Step 2: Ownership & Takeover Check
1. **Re-run `scripts/claim-issue.sh <ISSUE_NUMBER>`** to re-verify ownership before any real work (this catches claim races that happened between Step 1 and now):
   - `RESULT=CLAIMED`/`TAKEOVER` (exit `0`): this session still owns the issue — proceed.
   - `RESULT=SKIP` (exit `2`): another session won the claim race or posted a fresh claim. Do NOT proceed: record outcome `CLAIMED`, append the issue number to `SKIPPED_ISSUES`, and advance via the Step 6 skip loop (zero-work, no budget consumed). For a user-specified issue, end the run with `CLAIMED`.
   - `RESULT=ERROR` (exit `1`): use the unclaimed-mode checks in **Progress Without False Blockers** when GitHub reads/writes remain functional; otherwise stop for a real tooling failure.
2. Never work on an issue whose claim is owned by another session — duplicate PRs are the failure this protocol prevents.
3. Never force-remove the `agent-working` label of an active claim (see Error Handling — Takeover Conflict). Wait for the claim to expire (`CLAIM_TTL_MINUTES`) or exit with `CLAIMED`/`NEEDS_USER` to allow coordination.

### Step 3: Confirm GitHub Issue Scope
1. Confirm the requested outcome and acceptance criteria from the GitHub issue, its comments, and repository instructions. Do not add requirements that are not supported by those sources.
2. For missing details, make and record a safe reversible decision when the issue permits it. Use `NEEDS_USER` or `AMBIGUOUS` only when **Progress Without False Blockers** identifies a material unresolved decision; release any owned claim according to Step 6.
3. If the issue duplicates another GitHub issue, record `SYNCED`, use the canonical issue as the source of truth, and do not create a duplicate issue or PR.

### Step 4: Action Plan & Implementation
1. Check out a clean branch locally.
2. Implement the changes matching the issue acceptance criteria.
2a. Classify the diff using Hard Rule 23. For docs-only changes, record code tests, lint, code checks, and preview verification as `N/A (documentation-only)`; do not start code checks or wait for automatic checks or previews. Continue with the required reviewer sessions and PR feedback workflow. Avoid `[skip ci]` in commit messages so `.github/workflows/secret-scan.yml` still runs; rely on workflow path filtering instead.
2b. **Reconcile multi-user feedback**: Per the **Multi-User Feedback Consideration** section, evaluate all participant comments gathered in Step 1 — explicitly `gigachad-senior-dev` and `virgin-trainee-dev` — against the implementation. Record adopted vs. set-aside points and the reason. If any persona feedback is adopted, the PR discussion loop (Step 5) must post the mandatory confirmation reply to both personas (or post it on the issue now if no PR exists yet).
3. For changes that are not documentation-only, start the app locally and smoke-test the changed behavior before any PR create/update. Use `pnpm dev`; this checkout currently defines `pnpm run start-dev`, so use that command unless a `dev` script has been added. Verify `/healthcheck` and the changed path with safe local configuration.
4. For changes that are not documentation-only, run the repository-required tests:
   ```bash
   pnpm test
   ```
5. Before creating or updating a PR, run these reviews in order, each in its own nested session, and wait for each result:
   1. Use `superpowers:requesting-code-review` to dispatch a read-only, defect-first review.
   2. Then use `ponytail:ponytail-review` in a separate session for a read-only quality and over-engineering review.
   3. Verify every finding; fix applicable findings and document a concise technical reason for any finding that does not apply. Repeat the reviews after fixes until neither has unresolved applicable feedback.
   - If a named review skill or nested-session support is unavailable, record exactly what could not run, complete the available review, and continue to PR creation; do not claim an unavailable review passed. The required post-PR Codex review and feedback workflow still apply.
6. If an open PR exists, reuse it. Do not create a parallel PR. Before pushing code changes, repeat the applicable local smoke test, tests, and available review gates above; metadata-only PR edits do not require another code review.
   - **If reusing an existing PR**, confirm its title describes the change and its body references the GitHub issue; update it through `create-pr` if needed.
7. **Create the context file** `context/<git-branch-name>.md` with the branch summary:
   - **First line (title)**: Use a concise, descriptive title without an unrelated ticket suffix.
   - **Body sections**: Use the repository's PR description format (`Summary`, `Key Changes`, `Technical Implementation`, `Testing`, `References`).
   - **References section**: Include the GitHub issue number and URL; use `Closes #<ISSUE_NUMBER>` when the PR should close the issue on merge.
   - This file is the required input for the `create-pr` skill and determines both the PR title and PR body.
8. Use the `create-pr` skill to push changes and create/update the PR only after all pre-PR gates pass.
9. **Immediately add the actual agent/model identity label** when creating or reusing a PR. Add `agent-working` only if this session owns the claim:
   ```bash
   # Set AGENT_MODEL_LABEL to the actual session identity first.
   PR_NUMBER="$(gh pr view --json number --jq .number)"
   if [ "${CLAIM_OWNED:-false}" = "true" ]; then gh pr edit "$PR_NUMBER" --add-label "agent-working"; fi
   if [ -n "${AGENT_MODEL_LABEL:-}" ]; then
     gh pr edit "$PR_NUMBER" --add-label "$AGENT_MODEL_LABEL"
   else
     printf '%s\n' 'Agent/model attribution unavailable.' >&2
   fi
   ```
10. Verify the PR title describes the change and the PR body references the source GitHub issue; use `create-pr` to correct either if needed.

### Step 5: Verification & Deploy Check
1. Ensure the PR meets all applicable criteria in `references/readiness-and-verification.md`. For documentation-only PRs, code checks and preview gates are not applicable; do not trigger or wait for them.
2. For changes that are not documentation-only, retrieve the PR number and resolve it with `scripts/get-pr-deployment-url.sh <PR_NUMBER> --details` before probing. When the source is an active GitHub deployment and its URL is not on Railway, run `scripts/verify-preview.sh` with the PR head SHA as `EXPECTED_SHA`; the verifier resolves and checks the same active deployment record. If the source is `railway-fallback` or the record URL is on Railway, do not run the verifier against that URL; follow the OpenClaw candidate fallback in Deployment & Preview and require its served `service.commit` to match the PR head. For PRs that add new endpoints, verify them explicitly:
   ```bash
   EXPECTED_SHA="$(gh pr view "$PR_NUMBER" --json headRefOid --jq .headRefOid)"
   scripts/verify-preview.sh "$PR_NUMBER" "/healthcheck,/openapi.json" "$EXPECTED_SHA"
   # Add new endpoint paths to the comma-separated list above.
   # production after merge:
   scripts/verify-preview.sh production "/healthcheck,/openapi.json"
   ```
   A `401/403` on auth-gated endpoints counts as live (service is up, auth is required). Exit code `2` from `verify-preview.sh` signals a stale deployment and routes to Step 6.5.
3. **Publish UI evidence before requesting review**: For user-visible UI changes, use the `playwright` skill to capture the relevant states and attach the screenshots to the PR description or a single PR comment using `gh pr edit <N> --attach <file>#<alt-text>` or `gh pr comment <N> --attach <file>#<alt-text>`. If UI code changes again, capture a fresh set for the latest head SHA and update the description or add a comment identifying the new evidence. Skip screenshots when the change has no user-visible UI.
4. **Run the Codex review loop after PR creation and each code/head update**, with at most three Codex review requests per PR, including the first; failed requests count toward the cap. Metadata-only edits, labels, screenshot attachments, and comment replies do not consume a review session:
   - Request/re-trigger the repository's Codex review, then wait for its result and inspect all Codex and Copilot feedback against the recorded head SHA.
   - For every Codex review that requests changes, use `superpowers:receiving-code-review` before implementing feedback. Use `gh-address-comments` (`github:gh-address-comments`) to process GitHub review comments and their replies/resolutions. Check every Copilot comment for applicability; implement applicable items and reply in-thread when resolved, or give a concise technical reason for non-applicable feedback before resolving it. If feedback is unclear, stop and ask for clarification.
   - Before pushing fixes to code, repeat Step 4's tests, local smoke test, and both nested reviews; use `create-pr` to update the PR. For documentation-only fixes, skip code tests and preview verification but repeat both nested reviews. For UI fixes, also refresh the screenshots as described above.
   - After each code/head update, request a new Codex review and continue within the three-request cap. If the third Codex review still requests changes, stop and hand the PR to the human for revision through Step 7; do not merge.
   - A Codex 👍 reaction on the PR description is the explicit approval signal; verify it came from Codex. No new actionable feedback after the complete quiet window also satisfies the review condition. A rate-limit response is not approval; use the documented self-review fallback. Any other review error blocks merge—do not treat it as silence.
5. **Run the PR discussion loop after every PR creation or update**:
   - Take a baseline snapshot of paginated GraphQL `reviewThreads` (thread ID, creation time, author, resolved/outdated state, and each thread comment ID plus `createdAt`/`updatedAt`) and paginated top-level PR conversation comments (comment ID, creation time, author, and body), then record the current head SHA. Paginate thread comments as well as threads; flat comments alone are not sufficient for inline thread state, but top-level conversation comments must also be tracked.
   - Before starting the quiet window, triage every unresolved thread in the baseline snapshot, including threads already present on an existing PR. Baseline status never exempts a thread from being addressed.
   - Wait using the quiet-window policy in `references/readiness-and-verification.md`, checking both `reviewThreads` and paginated top-level PR conversation comments around the midpoint and at the end. Do not merge while this loop is active; hand off only through the explicit human-input exception below.
   - When a new or baseline inline thread or top-level conversation comment appears, triage and address every actionable unresolved item before continuing. Use `superpowers:receiving-code-review` to evaluate external review feedback and `gh-address-comments` (`github:gh-address-comments`) to handle GitHub comment discovery, replies, and resolution; implement applicable changes, reply when an explanation is sufficient, and resolve only when the discussion is actually handled.
     - **Persona confirmation replies**: If feedback from `gigachad-senior-dev` or `virgin-trainee-dev` was adopted into the implementation or into the resolution of a thread, post the mandatory confirmation reply (per the **Multi-User Feedback Consideration** section) tagging only the contributing persona(s) once the relevant change or resolution lands (tag both only when both actually contributed). Never leave adopted persona feedback without its confirmation reply.
   - If a discussion requires product authority, missing requirements, or other human clarification, do not force a resolution or keep polling. Record the exact question and continue to Step 7 for `IN_REVIEW` handoff, leaving that thread open for the human reviewer.
   - Re-run the relevant tests and verification after code changes, push/update the PR, record the new head SHA, and restart the quiet window from that change or discussion.
   - Repeat the loop until a complete quiet window finishes with no new inline discussion, thread comment, or actionable top-level comment and no unresolved actionable thread remaining, or until the human-input exception routes the PR to Step 7. Compare thread IDs, thread-comment IDs/timestamps, and top-level comment IDs/timestamps so a resolved item and a newly created item cannot cancel each other out.
   - A new discussion resets the quiet-window start only. It does not reset the verification-cycle counter; only a concrete new head commit resets that counter.
   - **Codex review failure detection**: If a Codex review body text starts with `You have reached your Codex usage limits for code reviews`, the automated Codex review has failed due to rate limiting. Do NOT wait for Codex. Instead, immediately perform the code review yourself:
     - Use `caveman-review` skill (`task(load_skills=["caveman-review"], ...)`) for compressed review findings, OR
     - Deploy a `deep` subagent with explicit instructions to review the PR diff for correctness, edge cases, security concerns, type safety, and alignment with acceptance criteria.
     - If the failed Codex review created a blocking review thread, resolve or address it after your self-review completes, then continue the loop.
     - A passing self-review satisfies the "no unresolved discussions" criterion in the merge gate — do NOT reset the quiet window for a usage-limited Codex review.
6. Observe the retry and bounded verification policies specified in `references/readiness-and-verification.md`; the discussion loop itself ends only after the quiet-window condition above is met or Step 7 is selected for a human-input thread.
7. Verify the PR title describes the change and the PR body references the source GitHub issue; use `create-pr` to correct either if needed.
8. If Codex approved (or the full quiet window ended without new actionable feedback), all merge-gate criteria pass including the preview-only exception when applicable, and the agent is confident the PR is mergeable:
   - Before merging, send the mandatory PR-ready WhatsApp notification using the Notification Webhook helper: set `NOTIFY_MESSAGE` to a `[PR_READY]` message containing the issue URL, PR URL, and ready-to-merge status. Use the configured `NOTIFY_WHATSAPP_CHAT_ID` destination; this event is separate from the later shipped notification.
   - Record any undelivered notification on GitHub when possible; continue to merge. Reconfirm ownership or the unclaimed-mode checks immediately before the merge.
   - Merge the PR.
   - Check for configured release/tag automation under Session Finalization; when configured, wait for its new tag covering the merged commit and record the actual tag. Run relevant E2E against active `master`. Report unavailable checks under the deployment exception.
   - Verify the identity label remains when metadata is available, otherwise preserve the recorded unavailable attribution, and send a WhatsApp shipped notification with PR link.
   - **Remove this session's `agent-working` from the issue and PR**, only after reconfirming ownership; do not remove labels in unclaimed mode:
    ```bash
    if [ "${CLAIM_OWNED:-false}" = "true" ]; then
      gh issue edit <ISSUE_NUMBER> --remove-label "agent-working"
      gh pr edit "$PR_NUMBER" --remove-label "agent-working"
    fi
    ```
   - Sync shipped GitHub state and end with `SHIPPED`. Restore the GitHub account and archive the session after tag/E2E results, notification, and ownership cleanup are recorded.
9. If human review is still needed, continue to Step 7 instead. If the verification fails repeatedly with issue-specific errors, end with outcome `LOCAL_DEADLOCK`.

### Step 6: Skip Loop — Advance Past Blocked or Already-Handled Issues

`CLAIMED`, `LOCAL_DEADLOCK`, `GLOBAL_BLOCKED` with no agent writes (still blocked after an unblock attempt), and `IN_REVIEW` with no agent writes are **skip outcomes** — the agent did not produce code changes or a PR for this issue. Keep advancing until a non-skip outcome or no issues remain. **Write-producing `GLOBAL_BLOCKED`**: if the blocker is raised **after** the iteration already produced agent writes — changed code or created/updated a PR — the iteration produced work: it is NOT a skip, it consumes the max-2 agent-write budget (Hard Rule #4), and it stops the run exactly like `IN_REVIEW` with agent writes.

Track a `SKIPPED_ISSUES` list (comma-separated issue numbers) across the skip loop: every skip outcome appends the processed issue number so the cursor never revisits it. A single-exclusion cursor is not enough — if only the last issue is excluded, two adjacent skipped issues alternate forever.

**Release a claim on a no-write terminal exit**: The Step 1/Step 2 `claim-issue.sh` call adds an `agent-working` label to the issue. If this session then ends the issue through a no-write terminal outcome (`IN_REVIEW` with no agent writes, `LOCAL_DEADLOCK`, `NEEDS_USER`, `AMBIGUOUS`, or `SYNCED` for duplicate GitHub issues), the `agent-working` label would otherwise hold the issue claimed until `CLAIM_TTL_MINUTES` expires — blocking later automator runs from picking it up. Before removing the label this session MUST **reconfirm ownership at the moment of release**, because a run can outlive the TTL since its earlier claim: another session may have taken over the stale claim in between, and removing the label would delete that new owner's live claim and cause duplicate work. Reconfirm by re-running the claim script with the **same session identity** this run used:
```bash
scripts/claim-issue.sh <ISSUE_NUMBER>
```
- If it returns exit `0` / `RESULT=CLAIMED` (or `RESULT=TAKEOVER`), this session still owns a fresh claim — remove the `agent-working` label it added:
  ```bash
  gh issue edit <ISSUE_NUMBER> --remove-label "agent-working"
  ```
- If it returns `RESULT=SKIP` (exit `2`), another session now owns a fresh claim — **do NOT remove the label** (releasing another session's live claim would cause duplicate work; the re-claim renewed the other owner, never ours).
- If `RESULT=ERROR` (exit `1`), do not remove the label; use unclaimed mode only if GitHub reads/writes still work, otherwise treat it as a tooling failure.

Never remove the label when this session does not own the claim for this run. The queue's own zero-work `RESULT=SKIP` path (a foreign `agent-working` claim at Step 1) never triggers this release and left it untouched.

**Renew ownership periodically and before consequential writes**: Promoting and shipping an issue is a long-running, multi-write flow, so a single claim at Step 1 can outlive `CLAIM_TTL_MINUTES` and go stale while this session is still working. A stale claim lets another session take over mid-run, which would make this session's later PR create/update, handoff, or merge writes collide with (or be interpreted as owned by) the new owner. Therefore:
- **Re-check ownership immediately before every consequential write**, especially PR creation/update, `@codex review` re-trigger, handoff, and merge. Re-run `scripts/claim-issue.sh <ISSUE_NUMBER>` with the same session identity; proceed on `RESULT=CLAIMED`/`TAKEOVER` or under verified unclaimed mode. A `RESULT=SKIP` means another session owns a fresh claim — stop writing. `RESULT=ERROR` is never proof of ownership; apply the unclaimed-mode checks or stop for a real access failure.
- If the run is about to do no more writes, the periodic renewal also serves as the final reconfirmation before any label removal. In unclaimed mode, perform the fresh foreign-claim/duplicate check instead, and do not remove `agent-working`.

#### Step 6.5: Stale-deploy / bounded-retry recovery (GLOBAL_BLOCKED with deployment cause)

If `GLOBAL_BLOCKED` is caused by the last deployment being inactive, suspended, outdated (SHA differs from PR head), or rate-limited, attempt one recovery before treating it as blocked:

1. Reconfirm ownership. Update the PR branch against its actual base (`master` by default) with a merge commit or rebase, push, and wait for a new active deployment serving the updated head. If already current, use the configured deployment workflow's existing rerun/redeploy action; do not invent deployment commands or rewrite commits just to trigger CD.
2. Railway is unavailable: trigger and verify OpenClaw instead. Wait boundedly (up to five minutes, 30-second checks) for the new active deployment; verify its SHA, health, changed endpoints, and E2E. Queued/building status is not readiness.
3. On verified recovery, remove deployment-only `GLOBAL_BLOCKED` / `need manual PR deploy` labels and resume review/merge. Keep unrelated blockers.
4. If a deployment environment variable is missing, inspect/keep/add `need manual PR deploy` and send WhatsApp to the configured `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`) with the variable name, environment, operator action, and PR link; never include its secret value.

   Send a WhatsApp notification with issue and PR links to `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`); identify the missing variable by name, never its value:

   ```bash
   PR_URL="https://github.com/francovp/cabros-bot/pull/${PR_NUMBER}"
   ISSUE_URL="https://github.com/francovp/cabros-bot/issues/${ISSUE_NUMBER}"
   NOTIFY_MESSAGE="[need manual PR deploy] ${PR_URL}: configure ${MISSING_VARIABLE_NAME} in ${DEPLOYMENT_ENVIRONMENT}, then redeploy. Issue: ${ISSUE_URL}"
   curl --max-time 10 --location "${NOTIFY_WEBHOOK_URL:-https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message}" \
     --header 'Content-Type: application/json' \
     --header "x-api-key: ${NOTIFY_API_KEY}" \
     --data-raw '{
       "message": "'"${NOTIFY_MESSAGE}"'",
       "channels": ["whatsapp"],
       "whatsappChatId": "'"${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"'"
     }'
   ```
5. If exact-head preview verification is still unavailable and all other gates pass, use the preview-only shipping exception. Otherwise record the exact independent blocker and notification state; release only owned claims. Branch/PR writes during recovery count toward the write budget.
6. Archive sessions ending with `GLOBAL_BLOCKED` after recording the blocker, notification, and ownership cleanup. In a parallel batch, archive the blocked item's session when supported; archive the coordinator after all assigned items finish. A single-item skip loop may advance before final session archival.

1. If `LOCAL_DEADLOCK`: Write a concise blocker summary on the issue or PR. Append the issue number to `SKIPPED_ISSUES`. Sync GitHub issue and PR state as needed.
2. **If the issue has a merged PR**: Ensure the issue is closed if appropriate, then use Session Finalization for `SHIPPED`.
3. **If `IN_REVIEW` with no agent writes**: The PR/issue state is already correct and must not be changed further — except that, if this session claimed the issue this run (Step 1/Step 2 returned `RESULT=CLAIMED` or `RESULT=TAKEOVER`), the one remaining cleanup is to release the freshly-acquired claim it added: remove the `agent-working` label so the issue is not held claimed until `CLAIM_TTL_MINUTES` (see the **Release a claim on a no-write terminal exit** rule). Keep/verify the agent/model attribution label when metadata is available (otherwise retain its recorded unavailable state) as the sole additional metadata exception. Do not make other issue or PR state changes. Append the issue number to `SKIPPED_ISSUES`.
4. **If the issue is claimed by another agent session** (claim script exit `2` / `RESULT=SKIP`): Do not modify the issue or PR state. Append the issue number to `SKIPPED_ISSUES`.
5. **If the issue or its linked PR is `NEEDS_USER` / `HUMAN NEEDED` / `need user`**: Apply **Progress Without False Blockers** first. If a material decision remains unresolved, post the recommended answer and specific question on GitHub, attempt WhatsApp when possible, release any owned claim, and stop. If the decision is resolved or safely decidable, clear the stale label and continue the underlying work.
6. **If the issue or its linked PR is `GLOBAL_BLOCKED`** (the label is present or the iteration set the outcome):
   - **Deployment recovery before terminal classification**: For inactive/suspended/stale deployment blockers, attempt Step 6.5 and evaluate the preview-only exception even when code/PR writes already occurred. If recovered or eligible to ship, continue the normal gates. Otherwise classify the final blocked outcome below.
   - **Write-producing check after recovery**: if an independent blocker remains after agent writes, record `GLOBAL_BLOCKED` and stop this item; release only labels owned by this session and attempt WhatsApp. Notification failure does not change the outcome. Preview-only failure or claim-helper failure with valid unclaimed mode does not enter this branch.
   - **Deployment recovery first**: if the last deployment is inactive, suspended, rate-limited, or the preview commit is not the PR head, use the same single bounded Step 6.5 attempt above, without repeating recovery, before the generic unblock. On verified success, remove deployment-only labels and continue. If the shipping exception applies, continue normal merge gates. Otherwise notify, preserve the exact blocker, and skip only when no agent writes occurred; write-producing blockers stop this item. Add `need manual PR deploy` for an actual operator deployment prerequisite.
   - **Attempt to unblock first** (other zero-work `GLOBAL_BLOCKED` only): re-run the failing action(s) once with a bounded retry budget (e.g., `gh` auth check, CI status, OpenClaw preview verification). If the retry succeeds, resolve the blocker — remove the `GLOBAL_BLOCKED` label from issue/PR if it was applied — and continue the normal flow from the point of failure.
   - **If the PR still cannot be unblocked**: compare a stable blocker fingerprint (issue/PR, blocker class, expected PR head, and observed preview commit or missing capability) with the latest blocker summary. If unchanged, do not duplicate comments or notifications; keep the label, release only owned claims, and append the issue number to `SKIPPED_ISSUES`. If changed, record the exact missing capability and smallest human action, keep the label, release only owned claims, and attempt WhatsApp once. Notify again only after the blocker clears and later reappears.
   - **Do not halt the run**: continue with the next oldest open issue until an unblockable PR is `SHIPPED` or `IN_REVIEW`, or no open issues remain — **except** when `GLOBAL_BLOCKED` is from a total tooling/access failure or the current item has already produced implementation/PR writes (see the write budget above).
   - **Total tooling/access failure**: advancing requires authenticated GitHub access. If the blocker is a total tooling/access failure (e.g., `gh` auth fails and no GitHub MCP path is available), stop the run with `GLOBAL_BLOCKED` instead — `get-oldest-issue.sh` cannot run without authenticated `gh` (see Error Handling).
7. Re-run `scripts/get-oldest-issue.sh "$SKIPPED_ISSUES"` with the same selector mode used for the first issue (`--priority-order` on every advance in a priority run; `--reconsider` only during decision reconciliation), passing the accumulated comma-separated skip list to fetch the next oldest open issue not yet processed in this run.
8. If no more open issues exist, stop execution.
9. Process this next issue from Steps 1–5 (treat it as the new primary).
10. If it again ends with a skip outcome (`CLAIMED`, `IN_REVIEW` no-writes, `LOCAL_DEADLOCK`, or `GLOBAL_BLOCKED` still blocked), repeat from step 1.
11. If it ends with any other outcome, proceed to Step 7 with that outcome.

Skip outcomes (`CLAIMED`, `LOCAL_DEADLOCK`, `GLOBAL_BLOCKED` no-writes, and `IN_REVIEW` no-writes) do not count toward the max-2 issues-that-require-writes limit (Hard Rule #4) and never count toward any session-level issue budget (e.g., 3 issues per session). `NEEDS_USER` is a terminal handoff and stops the run.

If the primary issue ends with any other (non-skip) outcome, including `IN_REVIEW` with agent writes, stop execution immediately.

### Step 7: Human Review Handoff & Sync
1. Use this path only when human review is needed and the PR should not be merged directly.
2. Verify the PR title describes the change and the PR body references the source GitHub issue; use `create-pr` to correct either if needed.
3. **Remove this session's `agent-working` from the GitHub issue and PR** after reconfirming ownership; skip in unclaimed mode:
   ```bash
   ISSUE_NUMBER="$(gh issue view --json number --jq .number)"
   if [ "${CLAIM_OWNED:-false}" = "true" ]; then
     gh issue edit "$ISSUE_NUMBER" --remove-label "agent-working"
     gh pr edit "$PR_NUMBER" --remove-label "agent-working"
   fi
   ```
4. Add the `In review` label to the GitHub issue and PR:
   ```bash
   gh issue edit "$ISSUE_NUMBER" --add-label "In review"
   gh pr edit "$PR_NUMBER" --add-label "In review"
   ```
5. Record the final outcome as `IN_REVIEW` according to `references/outcomes-and-deadlocks.md`.
6. Send an `In review` notification to WhatsApp `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`) with issue and PR links:
   ```bash
   PR_URL="$(gh pr view --json url --jq .url 2>/dev/null || echo "N/A")"
   ISSUE_NUM="$(gh issue view --json number --jq .number 2>/dev/null || echo "N/A")"
   ISSUE_URL="https://github.com/francovp/cabros-bot/issues/${ISSUE_NUM}"
   NOTIFY_MESSAGE="[IN_REVIEW] PR ready for review — Issue #${ISSUE_NUM}: ${ISSUE_URL}. Review at: ${PR_URL}" \
     curl --max-time 10 --location "${NOTIFY_WEBHOOK_URL:-https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message}" \
     --header 'Content-Type: application/json' \
     --header "x-api-key: ${NOTIFY_API_KEY}" \
     --data-raw '{
       "message": "'"${NOTIFY_MESSAGE}"'",
       "channels": ["whatsapp"],
       "whatsappChatId": "'"${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"'"
     }'
   ```
7. **Restore original GitHub user** after all `gh` commands are done:
   ```bash
   restore_gh_user
   ```

## Session Finalization

Apply this to every terminal path, including already-merged PRs and tooling failures:

- `SHIPPED`: First inspect repository workflows/scripts and documented external automation for a configured release/tag producer. When configured, wait for its new tag covering the merge (bounded by its documented timeout, or 15 minutes if no timeout is documented). If that configured automation fails/times out, report the exact release failure and notify WhatsApp; never invent a tag. If no release/tag automation is configured, record tag verification as `not configured`, skip the wait and release-failure alert, and continue master E2E, notifications, and cleanup. Verify master E2E against the active deployment. Report unavailable master E2E explicitly. Preserve identity attribution, sync GitHub state, release owned claims, notify WhatsApp with PR links and actual results, restore the GitHub user, and archive the completed session.
- `GLOBAL_BLOCKED`: Record the exact remaining blocker after recovery, notify WhatsApp with PR links, release owned claims, restore the GitHub user, and archive once the session ends. Use the existing duplicate-notification policy for unchanged blockers. In Codex desktop, use the supported native `mcp__codex_app__set_thread_archived({ archived: true })` action for the current task, or pass the target `threadId` when archiving another Codex task. If the host exposes no archive action, finish ownership and notification cleanup, record archival as unavailable, and end the task without inventing a command or claiming it was archived. For subagents without archival support, end the child session and record this limitation; the coordinator archives only after all assigned items finish.
- Archival is cleanup, not permission to claim unperformed verification passed. A still-running skip loop or pending assigned subagent is not a finished session.

## Outcome Summary Contract

Follow [outcome-summary.md](references/outcome-summary.md) for every final execution summary.

## Error Handling & Troubleshooting

Refer to this section when encountering execution issues:
- **CLI Authentication Failures**: If `gh` CLI calls fail due to auth:
  - First ensure the current user is `francovp` — run `gh auth switch --user francovp` and retry.
  - Verify the `francovp` account has valid credentials with `gh auth status`.
  - If the user switch itself fails, check if `GITHUB_TOKEN` env var is overriding the keyring-based auth.
  - If the CLI is unavailable, use GitHub MCP if available. If both access paths fail:
  - Send a WhatsApp global-deadlock notification to `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`) with the issue URL and a PR URL if one exists:
    ```bash
    ISSUE_URL="https://github.com/$repo/issues/$issue"
    NOTIFY_MESSAGE="[GLOBAL_BLOCKED] Issue automator halted: GitHub CLI and MCP access both failed for $repo/$issue. Human intervention required. Issue: $ISSUE_URL. PR: ${PR_URL:-none}" \
      curl --max-time 10 --location "${NOTIFY_WEBHOOK_URL:-https://cabros-crypto-bot-telegram.onrender.com/api/webhook/message}" \
      --header 'Content-Type: application/json' \
      --header "x-api-key: ${NOTIFY_API_KEY}" \
      --data-raw '{
        "message": "'"${NOTIFY_MESSAGE}"'",
        "channels": ["whatsapp"],
        "whatsappChatId": "'"${NOTIFY_WHATSAPP_CHAT_ID:-120363422033474991@g.us}"'"
      }'
    ```
  - Then end the run with outcome `GLOBAL_BLOCKED`. Do not attempt to advance: without authenticated `gh` or an available GitHub MCP path, there is no GitHub access to fetch the next issue — `get-oldest-issue.sh` fails its auth check. The Step 6 skip loop applies only to issue-specific `GLOBAL_BLOCKED` PRs where tooling remains functional.
- **Merge Conflicts**: If branch checkout or pushes fail due to conflicts, pull from `master` and resolve conflicts locally. Re-run tests for code changes; docs-only changes keep the Hard Rule 23 exemption. If resolving conflicts introduces ambiguity, end with `AMBIGUOUS`.
- **Preview deployment timeout / bounded retry**: If `scripts/verify-preview.sh` fails after 3 attempts, resolve the active target with `scripts/get-pr-deployment-url.sh <N> --details` and compare its deployment SHA with the PR head SHA.
  - Compare the PR head SHA with the deployment-record SHA and with the deployed commit visible via the URL returned by `scripts/get-pr-deployment-url.sh <N> --details` (`/api/status`'s `service.commit`). The active GitHub deployment URL and its SHA are authoritative; do not substitute a guessed host.
  - If the resolver reports `source=railway-fallback`, Railway is unavailable: do not probe that URL or run Railway CLI/API commands. Use the OpenClaw candidate URL documented above only when no active deployment record supplies a URL; confirm health and that its served `service.commit` exactly matches the PR head. If freshness cannot be proven, follow Step 6.5 to update the branch against its base and wait boundedly for a new active OpenClaw deployment, then resolve and verify again.
  - If a deployment requires a missing environment variable, keep or add `need manual PR deploy` and send WhatsApp to `NOTIFY_WHATSAPP_CHAT_ID` (default `120363422033474991@g.us`) with the variable name, environment, operator action, and PR link; never include the secret value.
  - If OpenClaw is unavailable too, use the documented shipping exception only when all other gates pass. For an application error/crash (5xx while serving the current commit), treat it as a `LOCAL_DEADLOCK`.
- **Firebase Hosting preview `RESOURCE_EXHAUSTED`**: This is NOT a blocker. When `firebase hosting:channel:deploy` or PR checks report `RESOURCE_EXHAUSTED` / `channel quota reached`:
  ```bash
  node scripts/cleanup-preview-channels.js --apply
  # or: pnpm run cleanup:preview-channels -- --apply
  ```
  The script lists and deletes expired Firebase preview channels (default: older than 3 days) to free quota. Re-run the preview deploy after cleanup. Do not mark the PR `GLOBAL_BLOCKED` for this reason and do not add `need manual PR deploy`.
- **Claim script errors** (`RESULT=ERROR`, exit `1`): verify `gh` authentication and repo root, then retry once. If GitHub still permits authenticated reads/writes and no fresh foreign claim exists, use unclaimed mode. Stop with `GLOBAL_BLOCKED` only when no GitHub access path remains.
- **Takeover Conflict**: Do not force-remove the `agent-working` label of an active run. A claim is active while its newest claim comment (or legacy labeled event) is younger than `CLAIM_TTL_MINUTES`. Wait for the claim to expire, or exit with `CLAIMED` (zero-work skip) / `NEEDS_USER` to allow coordination. Only stale claims may be taken over — `scripts/claim-issue.sh` handles this automatically.
