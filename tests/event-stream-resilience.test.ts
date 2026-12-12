import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import slimPlugin from "../src/index"

interface Host {
    ctx: any
    hooks: Array<(event: any) => Promise<void>>
    emit(event: any): void
    setTranscript(messages: any[]): void
    endStream(): void
    subscriptions(): number
    closedStreams(): number
    contextReads(): number
    state(): Promise<any>
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error("condition timed out")
        await tick(10)
    }
}

async function makeHost(root: string): Promise<Host> {
    const stateDir = join(root, "state")
    await mkdir(join(root, "opencode"), { recursive: true })
    await writeFile(
        join(root, "opencode", "slim.jsonc"),
        JSON.stringify({
            enabled: true,
            compress: { enabled: true, maxContextLimit: 1200, minContextLimit: 600, keepRecent: 5 },
            strategies: { deduplication: { enabled: false } },
            persistence: { enabled: true, directory: stateDir },
        }),
    )
    process.env.XDG_CONFIG_HOME = root

    const queue: any[] = []
    let wake: (() => void) | undefined
    let open = true
    let subscriptions = 0
    let closedStreams = 0
    let contextReads = 0
    const hooks: Array<(event: any) => Promise<void>> = []
    let transcript: any[] = []
    const ctx: any = {
        model: {
            default: async () => ({
                data: { providerID: "test", modelID: "model", limit: { context: 10000 } },
            }),
            list: async () => ({ data: [] }),
        },
        tool: { transform: async (register: any) => register({ add: () => {} }) },
        session: {
            hook: async (name: string, cb: (event: any) => Promise<void>) => {
                if (name === "context") hooks.push(cb)
                return { dispose: async () => {} }
            },
            context: async () => {
                contextReads++
                return transcript
            },
            get: async () => null,
        },
        event: {
            subscribe: async function* (options?: { signal?: AbortSignal }) {
                subscriptions++
                open = true
                const signal = options?.signal
                const onAbort = () => {
                    open = false
                    wake?.()
                }
                signal?.addEventListener("abort", onAbort, { once: true })
                try {
                    while (!signal?.aborted && open) {
                        while (queue.length) yield queue.shift()
                        await new Promise<void>((resolve) => (wake = resolve))
                    }
                } finally {
                    closedStreams++
                    wake = undefined
                    signal?.removeEventListener("abort", onAbort)
                }
            },
        },
    }
    return {
        ctx,
        hooks,
        emit(event: any) {
            if (!open) return
            queue.push(event)
            wake?.()
        },
        setTranscript(messages: any[]) {
            transcript = messages
        },
        endStream() {
            open = false
            wake?.()
        },
        subscriptions: () => subscriptions,
        closedStreams: () => closedStreams,
        contextReads: () => contextReads,
        async state() {
            try {
                return JSON.parse(await readFile(join(stateDir, "long.json"), "utf-8"))
            } catch {
                return {}
            }
        },
    }
}

const messages = () =>
    Array.from({ length: 14 }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `${i}: ${"lorem ipsum dolor sit amet ".repeat(20)}` }],
    }))

describe("host event subscription resilience", () => {
    const realNow = Date.now
    const realXdg = process.env.XDG_CONFIG_HOME
    let fakeNow = 0
    let root = ""
    let host: Host
    let dispose: () => Promise<void>

    before(async () => {
        root = await mkdtemp(join(tmpdir(), "slim-event-stream-"))
        fakeNow = realNow()
        Date.now = () => fakeNow
        host = await makeHost(root)
        dispose = await (slimPlugin as any).setup(host.ctx)
        await tick()
    })

    after(async () => {
        await dispose()
        Date.now = realNow
        if (realXdg === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = realXdg
        await rm(root, { recursive: true, force: true })
    })

    const run = async () => {
        const event: any = {
            sessionID: "long",
            messages: messages(),
            system: [],
            tools: [],
        }
        for (const hook of host.hooks) await hook(event)
        await tick()
        return host.state()
    }

    it("keeps token accounting and compaction detection working across a stream reconnect", async () => {
        host.emit({
            type: "session.step.ended",
            data: {
                sessionID: "long",
                assistantMessageID: "a1",
                finish: "stop",
                cost: 0,
                tokens: { input: 1000, output: 100, cache: { read: 0, write: 0 } },
            },
        })
        await tick(10)
        const before = await run()
        assert.equal(before.compressionBlocks.length, 1, "auto-compress fires before the stream ends")

        host.endStream()
        await waitUntil(() => host.subscriptions() >= 2)
        fakeNow += 5 * 60 * 1000
        host.emit({
            type: "session.step.ended",
            properties: {
                sessionID: "long",
                assistantMessageID: "a2",
                finish: "stop",
                cost: 0,
                tokens: { input: 5000, output: 100, cache: { read: 0, write: 0 } },
            },
        })
        await tick(10)
        const afterReconnect = await run()
        assert.ok(
            afterReconnect.lastAutoCompressTime > before.lastAutoCompressTime,
            "a step event delivered after reconnect still updates measured usage",
        )

        host.setTranscript([{ id: "c1", type: "compaction", status: "completed", summary: "s" }])
        host.emit({
            type: "session.compaction.ended",
            data: { sessionID: "long", reason: "manual", text: "s" },
        })
        await tick(10)
        fakeNow += 31_000
        const afterCompaction = await run()
        assert.equal(afterCompaction.lastCompactionMessageId, "c1")
        assert.ok(afterCompaction.lastAutoCompressTime > afterReconnect.lastAutoCompressTime)

        host.setTranscript([
            { type: "compaction", status: "completed", summary: "s2", time: { created: 123 } },
        ])
        fakeNow += 31_000
        const withTimeId = await run()
        assert.equal(withTimeId.lastCompactionMessageId, "123")

        host.setTranscript([{ type: "compaction", status: "completed", summary: "s3" }])
        fakeNow += 31_000
        const withoutId = await run()
        assert.equal(withoutId.lastCompactionMessageId, "s3")

        host.setTranscript([{ type: "compaction", status: "completed", summary: "s4" }])
        fakeNow += 31_000
        const secondWithoutId = await run()
        assert.equal(secondWithoutId.lastCompactionMessageId, "s4")
        assert.ok(
            secondWithoutId.lastAutoCompressTime > withoutId.lastAutoCompressTime,
            "a second id-less compaction gets its own identity",
        )
    })

    it("re-reads usage when the clock moves backwards", async () => {
        const readsBefore = host.contextReads()
        fakeNow += 1000
        await run()
        const readsAfterFresh = host.contextReads()
        assert.equal(readsAfterFresh, readsBefore, "a fresh cache avoids a transcript read")

        fakeNow -= 31_000
        await run()
        assert.ok(
            host.contextReads() > readsAfterFresh,
            "a negative cache age must not keep a stale measurement",
        )
    })

    it("closes the active event iterator on teardown", async () => {
        const closedBefore = host.closedStreams()
        await dispose()
        await waitUntil(() => host.closedStreams() === closedBefore + 1, 500)
    })
})
