# Auto-compact on task boundaries

## Motivation

The existing `autoCompress` path only changes the outgoing request. A completed task or a mid-session switch to an unrelated task left the full transcript in context, which pushed later requests past the configured window. This change schedules the host's own compaction at clear task boundaries instead.

## Behaviour

- **Task end.** `session.idle` invokes `session.compact` for that session. A `session.step.ended` event alone does not trigger compaction.
- **Unrelated task switch.** The context hook remembers the last user topic. A topic change detected by local word overlap is queued and compacted only after the in-flight step ends.
- **Detection.** `src/lib/topic.ts` compares content words after removing common stopwords. Two messages sharing enough content words stay in the current context; a message with no shared content words opens a new task. No network call, credential, or new dependency is involved.
- **Guards.** `compress.enabled`, `permission !== "deny"`, manual mode, the configured min-context floor, and a five-minute throttle are all respected. Compaction never runs while `activeSteps` contains the session.
- **Preservation.** The compaction hook appends protected tool outputs and verbatim user messages using the same `buildCompressionSummary` path as in-context compression. A mutation check removing that block makes `tests/auto-compact-idle.test.ts` fail on `/KEEP_TOOL_OUTPUT/`, so the block is required.

## Test output

- `npm test`: 450 tests, 450 pass, 0 fail.
- `npm run typecheck`: pass.
- `npm run build`: pass.
- `git diff --check`: clean.
- New coverage in `tests/auto-compact-idle.test.ts`: task end, step-only event, min floor, permission deny, throttle, protected summary content, unrelated task switch after step end, same-task follow-up, new task by word overlap, continued topic by word overlap.
- `tests/plugin-options.test.ts`: `XDG_CONFIG_HOME` is now isolated for `configurePluginOptions` tests; two host-config-dependent failures are fixed.

## Risk

- Older hosts without `session.compact` skip auto-compaction and log a debug warning.
- Word overlap is lexical. It can miss a paraphrased switch that shares no words with the previous task, and it can mistake a short follow-up with entirely new vocabulary for a new task.
- Live host compaction was not exercised. Tests stub `session.compact`.
