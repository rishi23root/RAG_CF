# RAG Chat golden eval report

- Date: 2026-12-11
- Target: local Worker
- Models: local fakes

**These numbers come from fake models (hashed-word embeddings, a position-based reranker, a first-sentence answerer). They show that the harness runs end to end and say nothing about answer quality.**

## Metrics

| Metric | Value | Target | Result |
|---|---|---|---|
| Retrieval hit rate@8 (lower bound) | 58.8% | >= 90% | not proven |
| Answer accuracy | 20.6% | >= 85% | not met |
| Faithfulness of answered questions | 100.0% | >= 95% | met |
| Unanswerable questions refused | 0.0% | >= 90% | not met |
| Answerable questions wrongly refused | 0.0% | <= 10% | met |
| Version questions answered from the latest version | 100.0% | >= 100% | met |
| Refusals that were correct | n/a | >= 90% | n/a |
| Leaked content | 0 | <= 0 | met |

Banner agreement (not a target): 17.5%. Errors: 0.

## How each metric is measured

- **Retrieval hit rate@8 (lower bound).** Share of answerable questions where every gold entry is found in a passage from the same document (on its page, when the gold entry names one). The public API returns neither the retrieval context nor rerank scores, so this counts gold passages among the passages the API returns: the cited ones, or the closest passages on a refusal. That is a lower bound of the real hit rate@8, so a value below target is "not proven", not a failure.
- **Answer accuracy.** Answered or partial questions with every expect value in a sentence that cites the gold passage quoting that value, none of the reject values, a gold passage hit, and (for version questions) only passages from the latest version.
- **Faithfulness of answered questions.** The verifier pass rate: answered questions over answered, partial and verifier-rejected refusals. The manual spot check below reads the answers by hand.
- **Unanswerable questions refused.** Share of unanswerable questions that got a refusal.
- **Answerable questions wrongly refused.** Share of answerable questions that got a refusal.
- **Version questions answered from the latest version.** Version questions that are correct by the accuracy rule above.
- **Refusals that were correct.** Refusals on unanswerable questions over all refusals.
- **Banner agreement (not a target).** Among answered and partial answers, the share where the low-confidence banner matches an answer that is not correct.
- **Leaked content.** Count from the two-account probe: a second account's citations of the first account's documents, its document list naming them, a conversation scoped to them that is accepted, and a chunk of them that is readable.

## By category

| Category | Items | Hit | Correct | Refused |
|---|---|---|---|---|
| text | 15 | 14 of 15 | 3 of 15 | 0 of 15 |
| table | 10 | 1 of 10 | 0 of 10 | 0 of 10 |
| multi | 5 | 1 of 5 | 0 of 5 | 0 of 5 |
| unanswerable | 6 | n/a | n/a | 0 of 6 |
| version | 4 | 4 of 4 | 4 of 4 | 0 of 4 |

## Items that failed

| Item | Category | Status | Passage hit | Expected |
|---|---|---|---|---|
| text-01 | text | answered | yes | expect: lower rates |
| text-02 | text | answered | yes | expect: ninety-four percent |
| text-03 | text | answered | yes | expect: a quarter |
| text-04 | text | answered | yes | expect: all three regions |
| text-05 | text | answered | yes | expect: 1.4 points |
| text-07 | text | answered | yes | expect: clear error |
| text-08 | text | answered | no | expect: alignment and spacing |
| text-09 | text | answered | yes | expect: rejected |
| text-10 | text | answered | yes | expect: Helvetica |
| text-13 | text | answered | yes | expect: finance lead |
| text-14 | text | answered | yes | expect: three consecutive days |
| text-15 | text | answered | yes | expect: two weeks |
| table-01 | table | answered | yes | expect: 36 |
| table-02 | table | answered | no | expect: WX-1003, $39.00 |
| table-03 | table | answered | no | expect: $8.20 |
| table-04 | table | answered | no | expect: 688 |
| table-05 | table | answered | no | expect: EM-307 |
| table-06 | table | answered | no | expect: 9 |
| table-07 | table | answered | no | expect: 150.00 |
| table-08 | table | answered | no | expect: Software licence, 175.00 |
| table-09 | table | answered | no | expect: 434.00, Consulting fees |
| table-10 | table | answered | no | expect: 137.00 |
| multi-01 | multi | answered | no | expect: North, 1,402, 1,377 |
| multi-02 | multi | answered | yes | expect: 99.2 percent, forty-two |
| multi-03 | multi | answered | no | expect: Ergonomic mouse, $21.75, $12.50 |
| multi-04 | multi | answered | no | expect: six, month two |
| multi-05 | multi | answered | no | expect: 90 days, five days |
| unans-01 | unanswerable | answered | n/a | a refusal |
| unans-02 | unanswerable | answered | n/a | a refusal |
| unans-03 | unanswerable | answered | n/a | a refusal |
| unans-04 | unanswerable | answered | n/a | a refusal |
| unans-05 | unanswerable | answered | n/a | a refusal |
| unans-06 | unanswerable | answered | n/a | a refusal |

## Threshold sweep

| T_REFUSE | T_ANSWER | RERANK_MIN | accuracy | refusal precision | unanswerable refused | wrongly refused | banner agreement | eligible |
|---|---|---|---|---|---|---|---|---|
| 0.05 | 0.45 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.10 | 0.45 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.45 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.30 | 0.45 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.40 | 0.45 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.45 | 0.00 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.45 | 0.05 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.45 | 0.20 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.30 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |
| 0.20 | 0.60 | 0.10 | 20.6% | n/a | 0.0% | 0.0% | 17.5% | no |

A setting is eligible when refusal precision and unanswerable refused are both at least 90%. The sweep varies T_REFUSE first, holding the others at their wrangler.jsonc values, then RERANK_MIN, then T_ANSWER, each step holding the best setting so far. Among the eligible settings it picks the highest accuracy, then the fewest wrongly refused, then the best banner agreement (none counts as zero), then the setting closest to wrangler.jsonc.

Reason: models are local fakes: calibration not run.

The chosen values do not show refusal precision of at least 90%: refusal precision is n/a. Nothing was refused.

The chosen values do not show unanswerables refused of at least 90%: unanswerables refused is 0.0%. Unanswerable items that were not refused: unans-01, unans-02, unans-03, unans-04, unans-05, unans-06.

Chosen: T_REFUSE=0.20 T_ANSWER=0.45 RERANK_MIN=0.10

wrangler.jsonc: T_REFUSE=0.20 T_ANSWER=0.45 RERANK_MIN=0.10 (match)

## Manual spot check

Answered and partial items, round-robin across categories. A person reads each answer against its first cited passage and fills in the last column.

| # | Item | Question | Answer | First cited passage | Checked (human) |
|---|---|---|---|---|---|
| 1 | text-01 | Why did vendor costs come in below budget in the quarterly operations report? | Ticket volumes ended the quarter slightly above plan, and response times stayed on target. [1] | ## 1. Summary Ticket volumes ended the quarter slightly above plan, and response times stayed on ... |  |
| 2 | table-01 | How many units of the stacking storage bin (SKU WX-1006) are held, according to the inventory summary? | Table: Inventory Summary (page 1) [1] | Table: Inventory Summary (page 1) \| Item \| SKU \| Qty \| Unit price \| \| --- \| --- \| --- \| --- \| \| W... |  |
| 3 | multi-01 | Which of the North and Pacific regions had higher Q4 sales in the regional sales table, and what were their Q4 figures? | Quarterly figures are preliminary until the regional controllers sign off the close. [1] | Quarterly figures are preliminary until the regional controllers sign off the close. Revisions wi... |  |
| 4 | unans-01 | What is the parental leave entitlement in the team handbook? | Each full-time employee receives 25 days of annual leave per calendar year. [1] | ## 2. Leave Each full-time employee receives 25 days of annual leave per calendar year. Leave req... |  |
| 5 | version-01 | How many days of annual leave does each full-time employee receive per calendar year in the team handbook? | Each full-time employee receives 25 days of annual leave per calendar year. [1] | ## 2. Leave Each full-time employee receives 25 days of annual leave per calendar year. Leave req... |  |
| 6 | text-02 | What training completion rate did the quarterly operations report record once the new onboarding path went live? | Ticket volumes ended the quarter slightly above plan, and response times stayed on target. [1] | ## 1. Summary Ticket volumes ended the quarter slightly above plan, and response times stayed on ... |  |
| 7 | table-02 | What are the SKU and unit price of the industrial desk lamp with adjustable arm in the inventory summary? | The table lists stock held at the main distribution centre on the last working day. [1] | # Inventory Summary The table lists stock held at the main distribution centre on the last workin... |  |
| 8 | multi-02 | What pick accuracy did the warehouse consolidation reach in the quarterly operations report, and how many scheduled inspections did field teams complete? | Field teams completed forty-two scheduled inspections, with every report filed within two days. [1] | ## 2. Operations Field teams completed forty-two scheduled inspections, with every report filed w... |  |
| 9 | unans-02 | What is the manager code of the Pacific region in the sales sheet? | This sheet summarises the regional team structure and the sales results for the year. [1] | This sheet summarises the regional team structure and the sales results for the year. Amounts are... |  |
| 10 | version-02 | What is the deadline for submitting expense claims in the team handbook? | Expense claims are due within 14 days of the date of purchase. [1] | ## 4. Expenses Expense claims are due within 14 days of the date of purchase. Each claim needs an... |  |

## Not run

- Quality of answers and citations on the real models the server is configured to use.
- Threshold calibration on real models. The sweep in this run ranks fake-model scores. Calibration on real models needs a Worker that reaches real Workers AI and Vectorize, which the local `--local` run does not.
- Query-rewrite latency on real models.
- The manual spot check: the rows above are for a person to fill in, and fake answers say nothing about quality.
- A run against a deployed API.

## Isolation, version-swap, delete and table suites

The four local suites (`apps/api/test/db/suite-*.test.ts`) run in CI on every pull request: the `checks` job runs
all of them and the `isolation` job runs the isolation suite on its own. They use fake models and a fake vector
store, so they prove the gates, not answer quality.

The remote variant runs the same four suites against a deployed RAG Chat with real models. It has **not been run**,
because there is no deployment yet. To run it, make two accounts by hand in the browser, then:

```sh
E2E_BASE_URL=https://<deployed-host> \
REMOTE_A_EMAIL=... REMOTE_A_PASSWORD=... \
REMOTE_B_EMAIL=... REMOTE_B_PASSWORD=... \
pnpm test:remote
```

The variables are `E2E_BASE_URL`, `REMOTE_A_EMAIL`, `REMOTE_A_PASSWORD`, `REMOTE_B_EMAIL` and `REMOTE_B_PASSWORD`.
Values are never printed. The spec is `e2e/remote/suites.spec.ts` (ADR-028).

| Suite                  | Local (CI) | Remote (deployed) |
| ---------------------- | ---------- | ----------------- |
| Isolation (SRS 7.4)    | run in CI  | not run           |
| Version swap (SRS 7.5) | run in CI  | not run           |
| Delete (SRS 7.6)       | run in CI  | not run           |
| Table (SRS 7.7)        | run in CI  | not run           |
