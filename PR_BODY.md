# Fix auto-compress after long sessions

Manual `/compact` works in every session. Auto-compress stops after a long session and only starts again after a restart. This change fixes the event handling that leaves auto-compress stale.

## Root cause

`src/index.ts` subscribed to host events once with an unguarded `for await`. The host adapter closes that iterator on reconnect and RPC errors. After the iterator closed, step and compaction events were lost for the rest of the session. `sessionUsage` kept an old measurement and `resetOnCompaction` never ran. Auto-compress then compared an old prompt size with the current limit and stayed below its trigger.

## Change

`src/index.ts` now resubscribes when the event iterator ends or throws. It guards each event so one bad payload cannot stop the loop. It reads `data` or `properties` from host events. It refreshes measured usage older than 30 seconds from the transcript. It also uses `time.created` as the identity of a compaction message without an `id`, so a second compaction still clears the throttle and stale blocks.

`tests/event-stream-resilience.test.ts` kills the event stream, drops a manual compaction event, advances the clock, and checks that auto-compress recovers. It also checks resubscription and the id-less compaction identity.

## Verification

The following commands run on this branch.

- `git diff --check` exits 0.
- `npm run typecheck` exits 0.
- `npm run build` exits 0.
- `node --import tsx --test tests/event-stream-resilience.test.ts` reports 1 test, 1 pass, 0 fail.
- `npm test` reports 441 tests, 439 pass, 2 fail.

The two failures are in `configurePluginOptions`. A clean worktree at `9eb48bc` reports 440 tests, 438 pass, 2 fail. Both failing test names are the same before and after this change:

- `clears the captured options when the host supplies none`
- `ignores a malformed options value rather than half-capturing it`

Baseline logs are in `/private/var/folders/_h/qvftqp9j125dppqpdv8kyb8m0000gn/T/opencode/baseline-test.log`. Branch logs are in `/private/var/folders/_h/qvftqp9j125dppqpdv8kyb8m0000gn/T/opencode/main-test.log`.

## Risk

The 30 second usage TTL can cause one extra transcript read when a step takes longer than 30 seconds. The resubscribe loop waits 250 ms after an iterator ends. No live OpenCode host session was available. The event stream failure was reproduced with a fake host built from the adapter source and the plugin API.

## Gates

Three independent System One approvals returned `go` with confidence `0.807949`, `0.822359`, and `0.810645`. The anti-shirk gate returned `go` with confidence `0.876248`. All values meet the `0.8` threshold.
