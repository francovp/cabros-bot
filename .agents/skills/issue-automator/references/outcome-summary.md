## Outcome Summary Contract

Always include a final summary of execution containing:
1. Primary issue processed and its outcome.
2. Outcome of the first non-skip issue, if any (issues with skip outcomes `CLAIMED`, `LOCAL_DEADLOCK`, `GLOBAL_BLOCKED` with no agent writes, or `IN_REVIEW` no-writes are counted as skipped and listed). Write-producing `GLOBAL_BLOCKED` issues are non-skip outcomes and are listed as such. A `NEEDS_USER` outcome ends implementation on that item; decision reconciliation and independent queue recovery follow the scoped exception above.
3. Tools utilized (`gh`, GitHub MCP, or scripts).
4. Details of any global blockers, including each `GLOBAL_BLOCKED` issue skipped, the unblock attempt made, and the next issue advanced to. Include stale-deploy recovery attempts (with the resolved preview host and whether it was Railway) and `need manual PR deploy` label actions.
5. Performed verification steps (CI, reviews, preview ping, and E2E). Note the URLs verified as resolved by `scripts/get-pr-deployment-url.sh` — the PR preview URL and, when applicable, the production URL (`https://cabros-crypto-bot-telegram.onrender.com`). Never report a host you did not resolve; if the resolver warned that it fell back to the Railway pattern, say so.
   - Record both nested pre-PR reviews, the Codex review-request count/result, and screenshot evidence for UI changes.
6. GitHub issue and PR status after processing, including whether the issue was closed or handed off for review.
7. **Ownership lifecycle**: State whether the claim was acquired and released, or whether unclaimed mode was used; never report an unavailable claim as acquired or remove a foreign claim.
8. **Persona feedback handling**: For each issue/PR where `gigachad-senior-dev` or `virgin-trainee-dev` contributed, record whether their feedback was adopted and whether the mandatory confirmation reply was posted (and to which personas).
