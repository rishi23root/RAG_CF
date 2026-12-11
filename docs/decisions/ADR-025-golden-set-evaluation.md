# ADR-025: Golden-set evaluation runs over HTTP

**Status:** Proposed, 11 Dec 2026. Issue #33 (T-27). FR-39, FR-41, SRS 6.7 and 6.10.

## Decision

1. **Black box.** `pnpm eval` uses only the public API, so it measures what a running app does and cannot drift from the gate or the verifier. Turned down: calling retrieval in-process. It would be exact and faster, but it is a second path to the gate and no use against a deployed app.
2. **Hit rate@8 is a lower bound.** The API returns neither the retrieval context nor rerank scores. The runner counts gold passages among the passages it does return: the cited ones, or the closest passages on a refusal. At 0.9 or more the target is met. Below it, the report says "not proven". Turned down: returning the context from the API, which is outside this ticket.
3. **The sweep restarts a local Worker for each setting** with different `--var` values. It varies one threshold at a time (`T_REFUSE`, then `RERANK_MIN`, then `T_ANSWER`), about 10 settings instead of 60. Turned down: replaying the gate offline, which needs the rerank scores.
4. **Selection rule.** A setting is eligible when refusal precision and unanswerables refused are both at least 0.9. Then: highest accuracy, fewest wrongly refused, best banner agreement, closest to the current values. `T_ANSWER` only changes the low-confidence banner, so banner agreement is what can move it.
5. **A fake-model run never changes a threshold.**

## Consequences

- One threshold at a time can miss a better combination of two.
- The sweep works only against a Worker it starts itself.
- Calibration on real models has not been run. The local Worker needs to reach real Workers AI and Vectorize first.
- The isolation probe reports "not run" when one of its own checks fails, never 0.
