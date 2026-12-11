# AI setup

This file records how DocChat was built with AI tools, which prompts matter, and where the AI got it wrong. Facts are as of commit `843eb93` unless marked otherwise. The evidence is the commit trailers in the git history, and the PR bodies and issues on GitHub.

## A. Tools and who did what

- **Code.** Claude Code, with Claude models, wrote the code. PR bodies end with a "Generated with Claude Code" line (35 of 35 PRs).
- **Commit trailers.** At `843eb93` the history has 173 commits. 164 carry a `Co-Authored-By` trailer and 9 carry none. Commits by model (a commit can name two models):
  - Claude Sonnet 5.5: 88 commits
  - Claude Haiku 5.5: 33 commits
  - Claude Opus 5.5: 32 commits
  - Claude Fable 5.2: 17 commits

  Six commits name two models, so the four counts add up to more than 164.
- **UI.** `docs/SRS.md` section 9.2 expects Claude Code for backend and RAG, and Cursor for the UI. The history does not show that split. 26 of the 28 commits that touch `apps/web` carry a Claude trailer. The other two are merge commits.
- **Cursor.** The files in `.cursor/rules/` give a Cursor user the same rules as `CLAUDE.md`. No commit mentions Cursor. Three PR bodies name Cursor in connection with outside review voices.
- **Review.** Issue #2 requires a review from a model provider other than the builder's, and a second voice for a `risk-high` PR. PR bodies name Claude Opus 5.5 (12 bodies), Codex with `gpt-6-luna` (4 bodies) and Grok (3 bodies, PRs #52, #53 and #64).
- **Seats.** A PR body can carry a "Seat start" line with a seat level and a model. Of the 18 bodies with one, 17 name the junior seat with Claude Haiku 5.5, and 2 name the junior seat with Claude Sonnet 5.5. The repository does not describe the other seats.
- **Owner.** Only the owner merges into `main`. Issue #2 says so. PR #1 takes `feature/docchat-v1` to `main`, and it is still open.

## B. Workflow, task by task

- `docs/TASKS.md` lists the tasks in order, with their acceptance criteria. Issue #2 is the build plan. It says there is one issue per task: 47 issues, T-00 to T-63.
- Each issue is one PR into `feature/docchat-v1`. 34 of the 35 PRs in the repository have that base. PR #1 has `main`.
- Issue #2 says the orchestrator committed the repository skeleton (T-00), the root `wrangler.jsonc` (T-03A), the single Worker (T-01) and the local half of both spikes (T-02, T-02A) straight to the integration branch, on the owner's direct instruction.
- Issue bodies carry a Technical Dependencies block. Its fields are Level, Mode, Risk, Touches, Must not touch, Seam to test, Blocked by and Base. Each field appears in 47 to 52 of the 65 issues in the repository.
- Issue comments carry run rules. 54 comments use the phrase "run rules".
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

The check is not a model prompt. It is deterministic code in [verify.ts](../packages/rag/src/verify/verify.ts). It splits the answer into sentences, requires a valid citation on each factual sentence, and checks numbers and quoted spans against the cited sources. It returns one of three verdicts:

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
