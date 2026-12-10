# ADR-013: Chat stream event payloads

**Status:** Accepted, 11 Dec 2026. Issue #24 (T-18). SRS 3.4 (FR-33, FR-36, FR-39, FR-41, FR-42), 5.8, 6.7, 6.8.

## Decision

The SRS names the events of `POST /api/chat/:conversationId/messages` but not all their payloads. `packages/shared/src/chat-events.ts` is the contract both sides use.

1. **A second `status` of `answering` clears the draft,** so a regeneration (FR-41) does not append to the first answer.
2. **Closest passages travel in the `citations` event.** On a refusal the client shows them as passages, not as an answer.
3. **`verdict.content` carries the final text** when it differs from the streamed draft, as when markers are renumbered (SRS 6.8 step 5).
4. **`unsupportedSentences` are 0-based indexes into `splitSentences(final text)`,** a function exported from the same file, so both sides count alike.
5. **`verdict.lowConfidence`** turns on the weak-match banner (SRS 6.7). **`verdict.reason: "unverified"`** picks the "couldn't verify" wording (FR-41).

## Turned down

- **Sentence offsets instead of indexes:** SRS 5.8 already gives `number[]`.
- **A separate `passages` field:** the `citations` payload already has every field a passage needs.

## Consequences

- The answer API must cut each `snippet` to 300 characters. The client drops an event that fails the schema.
- `splitSentences` also splits after "e.g." and counts lines inside a code block.
- A stored message has no sentence list or weak-match flag, so a reload keeps the label but loses underlines and the banner. The answer API ticket (#22) can add the fields.
- A stored refusal's `content` is shown as the card's heading, so the API saves the refusal wording there.
- The web app imports the file through one re-export, `apps/web/components/chat/events.ts`.
