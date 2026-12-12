# Auto-compact on task boundaries

## Motivation

The existing `autoCompress` path only changes the outgoing request. A completed task or a mid-session switch to an unrelated task left the full transcript in context, which pushed later requests past the configured window and triggered noisy manual compaction. This change schedules the host's own compaction at clear task boundaries instead.

## Behaviour

- **Task end.** `session.idle` invokes `session.compact` for that session. A `session.step.ended` event alone does not trigger compaction.
- **Unrelated task switch.** The context hook remembers the last user topic. When the user text changes, topic similarity is checked. A switch is queued and compacted only after the in-flight step ends.
- **Gate.** With `EVREN_LLM_API_KEY`, the existing embedding and rerank endpoints decide. Both signals must indicate no match: cosine below `0.45` and rerank relevance below `0.2`. Without a key, or when the gateway is unreachable, a dependency-free local word-overlap fallback decides. No credential is stored in source.
- **Guards.** `compress.enabled`, `permission !== "deny"`, manual mode, the configured min-context floor, and a five-minute throttle are all respected. Compaction never runs while `activeSteps` contains the session.
- **Preservation.** The compaction hook appends protected tool outputs and verbatim user messages using the same `buildCompressionSummary` path as in-context compression. A mutation check removing that block makes `tests/auto-compact-idle.test.ts` fail on `/KEEP_TOOL_OUTPUT/`, so the block is required.

## Test output

- `npm test`: 451 tests, 451 pass, 0 fail.
- `npm run typecheck`: pass.
- `npm run build`: pass.
- `git diff --check`: clean.
- New coverage in `tests/auto-compact-idle.test.ts`: task end, step-only event, min floor, permission deny, throttle, protected summary content, remote-gate switch, same-task follow-up, no-key fallback, continued-topic fallback, gateway-failure fallback.
- `tests/plugin-options.test.ts`: `XDG_CONFIG_HOME` is now isolated for `configurePluginOptions` tests; two host-config-dependent failures are fixed.

## Risk

- Older hosts without `session.compact` skip auto-compaction and log a debug warning.
- The local fallback is lexical. It can miss a paraphrased topic switch that shares no words with the previous task; the remote gates remain the accurate path when a key is configured.
- Live host compaction and real gateway responses were not exercised. Tests stub `session.compact` and `fetch`.
