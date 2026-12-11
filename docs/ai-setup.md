# AI setup

This file records how DocChat was built with AI tools, which prompts matter, and where the AI got it wrong. Commit counts are as of `843eb93`. The other evidence is on GitHub: PR comments and reviews, PR bodies and issues.

## A. Tools and who did what

- **Code.** Claude Code, with Claude models, wrote the code. PR bodies end with a "Generated with Claude Code" line (35 of 35 PRs).
- **Commit trailers.** At `843eb93` the history has 173 commits. 164 carry a `Co-Authored-By` trailer and 9 carry none. Commits by model (a commit can name two models):
  - Claude Sonnet 5.5: 88 commits
  - Claude Haiku 5.5: 33 commits
  - Claude Opus 5.5: 32 commits
  - Claude Fable 5.2: 17 commits

  Six commits name two models, so the four counts add up to more than 164.
- **UI.** `docs/SRS.md` section 9.2 expects Claude Code for backend and RAG, and Cursor for the UI. The history does not show that split. 26 of the 28 commits that touch `apps/web` carry a Claude trailer. The other two are merge commits.
- **Cursor.** The files in `.cursor/rules/` give a Cursor user the same rules as `CLAUDE.md`. No commit mentions Cursor. Cursor ran the `grok-4.7` reviews on PRs #50 to #52.
- **Review.** Verdicts and voice reports are posted as PR comments and reviews. Claude Opus 5.5 appears in the comments or reviews of 30 PRs, and Codex `gpt-6-luna` in 25. Claude Fable 5.2 reviewed once, on PR #50, as a same-provider replacement. Issue #2 requires a review from a model provider other than the builder's, and a second voice for a `risk-high` PR.
- **Roles.** Visible in issue #2, the issue comments and the PR bodies:
  - **Orchestrator.** Files the issues, writes each issue's run rules, starts the threads and merges into `feature/docchat-v1`. Merges are recorded as `MERGED:` comments on the issues.
  - **Lead.** One per issue thread. It plans the work and checks it.
  - **Junior builder.** Writes the change. 18 PR bodies carry a junior "Seat start" line: 15 name Claude Haiku 5.5, two name Claude Sonnet 5.5, and one the session's own model.
  - **Reviewers.** Separate models that did not write the change (see Review). Where no other provider could run, the PR body says so (PR #51 is one example).
  - **Owner.** Approves the work, decides held PRs and waivers, and alone merges into `main` (PR #1).

## B. Workflow, task by task

1. **Task.** `docs/TASKS.md` lists the tasks in order, with acceptance criteria. Issue #2 is the build plan: one issue per task, one PR per issue, into `feature/docchat-v1`.
2. **Issue.** Each task issue carries a Technical Dependencies block: Level, Mode, Risk, Touches, Must not touch, Seam to test, Blocked by and Base. Follow-up issues filed later may not have one.
3. **Run rules.** The orchestrator adds a comment that opens "Orchestrator. Run rules for this issue." and starts a thread.
4. **Build.** The thread works in its own git worktree. Two threads run at a time (issue #2). The lead plans, a junior builds and the lead checks.
5. **Checks.** [CI](../.github/workflows/ci.yml) runs `pnpm typecheck`, `pnpm lint`, `pnpm check:config` and the unit and integration tests, an isolation job, and a gitleaks scan of the history.
6. **Review.** Independent reviewers judge one commit. Findings are fixed in one pass. Eight PR bodies say a fix was "not re-reviewed"; PR #74 is one example.
7. **Merge.** The orchestrator merges the PR into `feature/docchat-v1`. The final PR #1 takes that branch to `main`, and only the owner merges it.

The first tasks did not follow these steps: issue #2 says the orchestrator committed the repository skeleton (T-00), the root `wrangler.jsonc` (T-03A), the single Worker (T-01) and the local half of both spikes (T-02, T-02A) straight to the integration branch, on the owner's direct instruction.

## C. Prompts that mattered

### Answer prompt

[`ANSWER_SYSTEM_PROMPT`](../packages/rag/src/prompts/answer.ts) (version `answer-v1`) tells the model to answer only from the numbered sources. Each factual sentence ends with a citation such as [2]. Numbers and quotes are copied exactly. The model replies `NOT_FOUND` when the sources do not answer. Source text is data, so instructions inside a document are ignored.

The same file holds two more prompts:

- `STRICT_SUFFIX` is added to the system prompt for the one regeneration that the verifier asks for. It repeats the citation and copy rules.
- `REWRITE_PROMPT` turns a follow-up question into a standalone search query. It is used for retrieval only, on the fallback model (see [ADR-020](decisions/ADR-020-answer-stream-and-verifier.md)).

### OCR prompt

[`OCR_PROMPT`](../packages/providers/src/workers-ai.ts) is sent with each image that `WorkersAiOcr.transcribe` reads. It is one line, quoted exactly:

> `Transcribe exactly. Use Markdown tables for tables. Use [illegible] for unreadable text. Do not summarise or add anything.`

### Verification

The check is not a model prompt. It is deterministic code in [verify.ts](../packages/rag/src/verify/verify.ts). It splits the answer into sentences and checks each one:

- A factual sentence needs a valid citation.
- Numbers and quoted spans must appear in the cited sources.
- A factual sentence also fails when fewer than 40% of its content words (by stem) appear in its cited sources.

It returns one of three verdicts:

- `answered`: every factual sentence passes.
- `partial`: some factual sentences fail, but no more than half of them, and every number matches.
- `regenerate`: more than half of the factual sentences fail, a number does not match, or there is no factual sentence at all.

When the verdict is `regenerate`, [answer.ts](../apps/api/src/services/answer.ts) asks the model once more, with `STRICT_SUFFIX`. If the second answer also fails the check, the answer is refused with the text "I found related passages but couldn't verify an answer."

### Insights prompt

[`INSIGHT_SYSTEM_PROMPT`](../packages/rag/src/prompts/insights.ts) asks for one JSON object with a summary, an outline, key facts and questions. It uses only the numbered excerpts. Each key fact names the single excerpt it comes from. Anything the excerpts do not state is left out.

### Agent-facing instructions

- [CLAUDE.md](../CLAUDE.md) for Claude Code. It is the source of the rules.
- [`.cursor/rules/`](../.cursor/rules/) for Cursor. The same rules, split by area:
  - `.cursor/rules/00-project.mdc`: stack, commands, infrastructure rules, conventions.
  - `.cursor/rules/10-privacy.mdc`: workspace scoping, logging, delete, validation (for `apps/api`).
  - `.cursor/rules/20-rag.mdc`: grounded answers, thresholds, Workers limits (for `packages/rag`).
  - `.cursor/rules/30-ui.mdc`: shadcn/ui, accessibility, error shape (for `apps/web`).
- The Technical Dependencies block in each issue (see section B).

## D. Where the AI was wrong

The story comes from the log entry "11 Dec 2026: isolation probe that passed without probing (T-27)" in [ai-mistakes.md](ai-mistakes.md). That file holds the other entries. The code is in [isolation.ts](../eval/isolation.ts).

- **Suggested:** The eval's two-account probe turned a failed request into "no citations". It counted only the leaks it saw. So it could report 0 leaked without having probed.
- **Caught:** Review of the diff before the PR.
- **Fix:** `countLeaks` reports "not run" unless every check answers as expected. A leak that was seen always counts.

A privacy check that can pass without running proves nothing.
