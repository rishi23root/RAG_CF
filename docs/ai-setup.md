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
- **Roles.** Issue #2 and other issue comments describe these seats:
  - **Orchestrator.** Files issues, starts the threads and merges reviewed PRs into `feature/docchat-v1`. Its comments start with "Orchestrator" and record each merge.
  - **Lead.** One per issue thread. It plans the work and checks it. Issue #47 says: "mid lead, build mode; a junior builds, this session checks."
  - **Junior builder.** Builds the change. The seat-start lines in PR bodies name the junior seat. Claude Haiku 5.5 appears in 16 of the 18 bodies with a seat start, and Claude Sonnet 5.5 in 2. PR #60 says "this session's own model".
  - **Reviewers.** Models from a provider other than the builder's (see Review).
  - **Owner.** Approves work and decides the held PRs and waivers. Only the owner merges PR #1 into `main`. PR #1 is still open.

## B. Workflow, task by task

- `docs/TASKS.md` lists the tasks in order, with their acceptance criteria. Issue #2 is the build plan. It says there is one issue per task: 47 issues, T-00 to T-63.
- Each issue is one PR into `feature/docchat-v1`. 34 of the 35 PRs in the repository have that base. PR #1 has `main`.
- Issue #2 says the orchestrator committed the repository skeleton (T-00), the root `wrangler.jsonc` (T-03A), the single Worker (T-01) and the local half of both spikes (T-02, T-02A) straight to the integration branch, on the owner's direct instruction.
- Each thread works in its own git worktree, cut from `feature/docchat-v1`. Two threads run at a time (issue #2).
- Issue bodies carry a Technical Dependencies block. Its fields are Level, Mode, Risk, Touches, Must not touch, Seam to test, Blocked by and Base.
- Orchestrator comments on an issue give the run rules for that run. They open with "Orchestrator. Run rules for this issue."
- Each review verdict names the commit it covers.
- Be plain about fixes. Eight PR bodies say "not re-reviewed". PR #74 is one example: its review had a send-back from Opus and an approval from Codex, and its fix was not re-reviewed.
- CI (`.github/workflows/ci.yml`) runs in the `checks` job: `pnpm typecheck`, `pnpm lint`, `pnpm check:config` and the unit and integration tests. A separate `isolation` job runs the isolation suite. A `gitleaks` job scans the git history for secrets.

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
- A sentence fails when fewer than 40% of its content words (by stem) appear in its cited sources.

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
