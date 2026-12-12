/**
 * Post-task and task-switch auto-compaction.
 *
 * The context hook's `autoCompress` only changes the outgoing request; a task
 * that ends with a large transcript stays large. These tests drive the real
 * host event stream: a finished top-level session schedules the host's own
 * `session.compact`, and so does a task switch detected by local word overlap
 * — but only once no step is in flight, and under the same config, permission,
 * throttle and preservation rules as the rest of the plugin.
 */

import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import slimPlugin, { resetPersistence } from "../src/index"
import { isUnrelatedTopic } from "../src/lib/topic"

const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for host event")
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
}

function makeHost() {
    const queue: any[] = []
    let notify = () => {}
    const compactCalls: any[] = []
    const compactionHooks: any[] = []
    const contextHooks: any[] = []

    const ctx: any = {
        model: {
            default: async () => ({
                data: { providerID: "p", modelID: "m", limit: { context: 200000 } },
            }),
            list: async () => ({ data: [] }),
        },
        tool: { transform: async (r: any) => r({ add: () => {} }) },
        session: {
            hook: async (name: string, cb: any) => {
                if (name === "compaction") compactionHooks.push(cb)
                if (name === "context") contextHooks.push(cb)
                return { dispose: async () => {} }
            },
            context: async () => [],
            get: async () => null,
            compact: async (input: any) => {
                compactCalls.push(input)
                return { id: "compaction-1" }
            },
        },
        event: {
            subscribe: async function* ({ signal }: { signal?: AbortSignal } = {}) {
                while (!signal?.aborted) {
                    if (queue.length > 0) {
                        yield queue.shift()
                        continue
                    }
                    await new Promise<void>((resolve) => {
                        notify = resolve
                        signal?.addEventListener("abort", resolve, { once: true })
                    })
                }
            },
        },
    }

    return {
        ctx,
        compactCalls,
        compactionHooks,
        contextHooks,
        push: (event: any) => {
            queue.push(event)
            notify()
        },
    }
}

const userMessage = (text: string) => ({
    role: "user",
    parts: [{ type: "text", text }],
})

describe("post-task auto-compact", () => {
    let dir: string
    let previousXdg: string | undefined
    let host: ReturnType<typeof makeHost>
    let cleanup: (() => Promise<void>) | undefined
    let sessionNumber = 0

    const newSession = () => `s${++sessionNumber}-${Date.now()}`

    const writeConfig = (compress: Record<string, unknown>) =>
        writeFile(
            join(dir, "opencode", "slim.jsonc"),
            JSON.stringify({
                enabled: true,
                compress: {
                    enabled: true,
                    permission: "ask",
                    maxContextLimit: 900000,
                    minContextLimit: 1000,
                    ...compress,
                },
                persistence: { enabled: true, directory: join(dir, "state") },
            }),
            "utf-8",
        )

    const setup = async () => {
        host = makeHost()
        cleanup = await (slimPlugin as any).setup(host.ctx)
    }

    const finishStep = (sessionID: string) => {
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                tokens: { input: 5000, output: 200 },
            },
        })
        host.push({ type: "session.idle", data: { sessionID } })
    }

    beforeEach(async () => {
        previousXdg = process.env.XDG_CONFIG_HOME
        dir = await mkdtemp(join(tmpdir(), "slim-idle-"))
        await mkdir(join(dir, "opencode"), { recursive: true })
        process.env.XDG_CONFIG_HOME = dir
        resetPersistence()
    })

    afterEach(async () => {
        if (cleanup) await cleanup()
        cleanup = undefined
        if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = previousXdg
        await rm(dir, { recursive: true, force: true })
        resetPersistence()
    })

    it("schedules host compaction when the top-level session goes idle", async () => {
        const sessionID = newSession()
        await writeConfig({})
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        finishStep(sessionID)

        await waitFor(() => host.compactCalls.length === 1)

        assert.deepStrictEqual(host.compactCalls, [{ sessionID }])
    })

    it("does not compact on step.ended alone", async () => {
        const sessionID = newSession()
        await writeConfig({})
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                tokens: { input: 5000, output: 200 },
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 40))

        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("honours the min-context floor", async () => {
        const sessionID = newSession()
        await writeConfig({ minContextLimit: 100000 })
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        finishStep(sessionID)

        await new Promise((resolve) => setTimeout(resolve, 40))

        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("honours permission deny", async () => {
        const sessionID = newSession()
        await writeConfig({ permission: "deny" })
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        finishStep(sessionID)

        await new Promise((resolve) => setTimeout(resolve, 40))

        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("throttles repeated idle events", async () => {
        const sessionID = newSession()
        await writeConfig({})
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        finishStep(sessionID)
        await waitFor(() => host.compactCalls.length === 1)

        finishStep(sessionID)
        await new Promise((resolve) => setTimeout(resolve, 40))

        assert.strictEqual(host.compactCalls.length, 1)
    })

    it("preserves configured tool outputs and user messages in the compaction summary", async () => {
        const sessionID = newSession()
        await writeConfig({ protectedTools: ["todoread"], protectUserMessages: true })
        await setup()

        const event: any = {
            sessionID,
            model: { providerID: "p", modelID: "m" },
            messages: [
                {
                    id: "m1",
                    role: "assistant",
                    parts: [
                        { type: "tool-call", id: "c1", name: "todoread", input: { file: "AGENTS.md" } },
                        { type: "tool-result", callID: "c1", result: { value: "KEEP_TOOL_OUTPUT" } },
                    ],
                },
                { id: "m2", role: "user", parts: [{ type: "text", text: "KEEP_USER_TEXT" }] },
            ],
        }
        for (const hook of host.compactionHooks) await hook(event)

        assert.match(event.result.summary, /KEEP_TOOL_OUTPUT/)
        assert.match(event.result.summary, /KEEP_USER_TEXT/)
    })
})

describe("task-switch auto-compact", () => {
    let dir: string
    let previousXdg: string | undefined
    let host: ReturnType<typeof makeHost>
    let cleanup: (() => Promise<void>) | undefined
    let sessionNumber = 0

    const newSession = () => `switch${++sessionNumber}-${Date.now()}`

    const writeConfig = () =>
        writeFile(
            join(dir, "opencode", "slim.jsonc"),
            JSON.stringify({
                enabled: true,
                compress: {
                    enabled: true,
                    permission: "ask",
                    maxContextLimit: 900000,
                    minContextLimit: 100,
                },
                persistence: { enabled: true, directory: join(dir, "state") },
            }),
            "utf-8",
        )

    const setup = async () => {
        host = makeHost()
        cleanup = await (slimPlugin as any).setup(host.ctx)
    }

    const runContextHooks = async (sessionID: string, messages: any[]) => {
        const event = { sessionID, model: { providerID: "p", modelID: "m" }, messages, system: [] }
        for (const hook of host.contextHooks) await hook(event)
    }

    beforeEach(async () => {
        previousXdg = process.env.XDG_CONFIG_HOME
        dir = await mkdtemp(join(tmpdir(), "slim-switch-"))
        await mkdir(join(dir, "opencode"), { recursive: true })
        process.env.XDG_CONFIG_HOME = dir
        resetPersistence()
    })

    afterEach(async () => {
        if (cleanup) await cleanup()
        cleanup = undefined
        if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = previousXdg
        await rm(dir, { recursive: true, force: true })
        resetPersistence()
    })

    it("compacts after the in-flight step when the user switches to an unrelated task", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Fix the failing auth middleware test")])
        await runContextHooks(sessionID, [
            userMessage("Fix the failing auth middleware test"),
            { role: "assistant", parts: [{ type: "text", text: "Still debugging" }] },
            userMessage("Plan a beach vacation in Japan"),
        ])

        host.push({ type: "session.step.started", data: { sessionID } })
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.strictEqual(host.compactCalls.length, 0, "compact must wait for the running step")

        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                finish: "stop",
                tokens: { input: 5000, output: 200 },
            },
        })
        await waitFor(() => host.compactCalls.length === 1)
        assert.deepStrictEqual(host.compactCalls, [{ sessionID }])
    })

    it("does not compact when the new user message continues the same task", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Fix the failing auth middleware test")])
        await runContextHooks(sessionID, [
            userMessage("Fix the failing auth middleware test"),
            { role: "assistant", parts: [{ type: "text", text: "Still debugging" }] },
            userMessage("Also check the auth token expiry branch"),
        ])

        host.push({ type: "session.step.started", data: { sessionID } })
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                tokens: { input: 5000, output: 200 },
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("compacts when word overlap shows a new task", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Fix the failing auth middleware test")])
        await runContextHooks(sessionID, [
            userMessage("Fix the failing auth middleware test"),
            { role: "assistant", parts: [{ type: "text", text: "Still debugging" }] },
            userMessage("Plan a beach vacation in Japan"),
        ])
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                finish: "stop",
                tokens: { input: 5000, output: 200 },
            },
        })

        await waitFor(() => host.compactCalls.length === 1)
        assert.deepStrictEqual(host.compactCalls, [{ sessionID }])
    })

    it("does not flag a continued topic", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Fix the failing auth middleware test")])
        await runContextHooks(sessionID, [
            userMessage("Fix the failing auth middleware test"),
            { role: "assistant", parts: [{ type: "text", text: "Still debugging" }] },
            userMessage("Also check the auth token expiry branch"),
        ])
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                tokens: { input: 5000, output: 200 },
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("keeps handling events after an idle event without a session id", async () => {
        const sessionID = newSession()
        await writeConfig({})
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })
        host.push({ type: "session.idle", data: {} })
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                tokens: { input: 5000, output: 200 },
            },
        })
        host.push({ type: "session.idle", data: { sessionID } })

        await waitFor(() => host.compactCalls.length === 1)
    })

    it("retries a topic switch after a failed compact call", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        let attempts = 0
        ;(host.ctx.session as any).compact = async (input: any) => {
            host.compactCalls.push(input)
            if (++attempts === 1) throw new Error("transient compact failure")
            return { id: "compaction-2" }
        }

        await runContextHooks(sessionID, [userMessage("Plan a beach vacation in Japan")])
        await runContextHooks(sessionID, [
            userMessage("Plan a beach vacation in Japan"),
            userMessage("Refactor the billing parser instead"),
        ])
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                finish: "stop",
                tokens: { input: 5000, output: 200 },
            },
        })
        await waitFor(() => host.compactCalls.length === 1)

        host.push({ type: "session.idle", data: { sessionID } })
        await waitFor(() => host.compactCalls.length === 2)
    })

    it("does not compact at an intermediate tool-calls step", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Plan a beach vacation in Japan")])
        await runContextHooks(sessionID, [
            userMessage("Plan a beach vacation in Japan"),
            userMessage("Refactor the billing parser instead"),
        ])
        host.push({ type: "session.step.started", data: { sessionID, assistantMessageID: "a1" } })
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                finish: "tool-calls",
                tokens: { input: 5000, output: 200 },
            },
        })
        host.push({ type: "session.step.started", data: { sessionID, assistantMessageID: "a2" } })

        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.strictEqual(host.compactCalls.length, 0)

        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a2",
                finish: "stop",
                tokens: { input: 5000, output: 200 },
            },
        })
        await waitFor(() => host.compactCalls.length === 1)
    })

    it("treats Turkish dotless i and English i as the same topic token", async () => {
        assert.strictEqual(await isUnrelatedTopic("API çöktü", "api bozuldu"), false)
    })

    it("drops a queued topic switch when the session is deleted", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()

        await runContextHooks(sessionID, [userMessage("Plan a beach vacation in Japan")])
        await runContextHooks(sessionID, [
            userMessage("Plan a beach vacation in Japan"),
            userMessage("Refactor the billing parser instead"),
        ])
        host.push({ type: "session.deleted", data: { sessionID } })
        host.push({
            type: "session.step.ended",
            data: {
                sessionID,
                assistantMessageID: "a1",
                finish: "stop",
                tokens: { input: 5000, output: 200 },
            },
        })

        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.strictEqual(host.compactCalls.length, 0)
    })

    it("records compaction when hook messages use only parts", async () => {
        const sessionID = newSession()
        await writeConfig()
        await setup()
        host.push({ type: "session.created", properties: { sessionID } })

        for (const hook of host.compactionHooks) {
            await hook({
                sessionID,
                model: { providerID: "p", modelID: "m" },
                messages: [
                    {
                        role: "user",
                        parts: [{ type: "text", text: "please keep this user message" }],
                    },
                ],
            })
        }

        const persisted = JSON.parse(await readFile(join(dir, "state", `${sessionID}.json`), "utf-8"))
        assert.ok(persisted.compressionHistory?.length >= 1)
    })
})
