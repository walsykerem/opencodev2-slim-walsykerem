import { after, before, describe, it } from "node:test"
import assert from "node:assert"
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
    state(): any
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
    const hooks: Array<(event: any) => Promise<void>> = []
    let transcript: any[] = []
    let subscriptions = 0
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
            context: async () => transcript,
            get: async () => null,
        },
        event: {
            subscribe: async function* () {
                subscriptions++
                while (open) {
                    while (queue.length) yield queue.shift()
                    await new Promise<void>((resolve) => (wake = resolve))
                }
            },
        },
    }
    return {
        ctx,
        hooks,
        subscriptions: () => subscriptions,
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
        async state() {
            try {
                return JSON.parse(await readFile(join(stateDir, "long.json"), "utf-8"))
            } catch {
                return {}
            }
        },
    } as Host
}

const messages = () =>
    Array.from({ length: 14 }, (_, i) => ({
        id: `m${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: [{ type: "text", text: `${i}: ${"lorem ipsum dolor sit amet ".repeat(20)}` }],
    }))

describe("host event subscription resilience", () => {
    const realNow = Date.now
    let fakeNow = 0
    let root = ""
    let host: Host

    before(async () => {
        root = await mkdtemp(join(tmpdir(), "slim-event-stream-"))
        fakeNow = realNow()
        Date.now = () => fakeNow
        host = await makeHost(root)
        await (slimPlugin as any).setup(host.ctx)
        await new Promise((resolve) => setTimeout(resolve, 0))
    })

    after(async () => {
        Date.now = realNow
        await rm(root, { recursive: true, force: true })
    })

    it("keeps auto-compress working when the event stream ends before a compaction", async () => {
        const run = async (sessionID = "long") => {
            const event: any = { sessionID, messages: messages(), system: [], tools: [] }
            for (const hook of host.hooks) await hook(event)
            await new Promise((resolve) => setTimeout(resolve, 0))
            return host.state()
        }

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
        await new Promise((resolve) => setTimeout(resolve, 0))
        const before = await run()
        assert.equal(before.compressionBlocks.length, 1, "auto-compress fires before the stream ends")

        host.endStream()
        await new Promise((resolve) => setTimeout(resolve, 0))
        host.emit({
            type: "session.step.ended",
            data: {
                sessionID: "long",
                assistantMessageID: "a2",
                finish: "stop",
                cost: 0,
                tokens: { input: 5000, output: 100, cache: { read: 0, write: 0 } },
            },
        })
        host.setTranscript([{ id: "c1", type: "compaction", status: "completed", summary: "s" }])
        host.emit({
            type: "session.compaction.ended",
            data: { sessionID: "long", reason: "manual", text: "s" },
        })
        await new Promise((resolve) => setTimeout(resolve, 0))

        fakeNow += 31_000
        const afterStreamEnd = await run()
        assert.equal(
            afterStreamEnd.lastCompactionMessageId,
            "c1",
            "compaction is detected from the transcript even after the event stream dies",
        )
        assert.ok(
            afterStreamEnd.lastAutoCompressTime > before.lastAutoCompressTime,
            "auto-compress is still allowed after compaction",
        )

        host.setTranscript([
            { type: "compaction", status: "completed", summary: "s2", time: { created: 123 } },
        ])
        fakeNow += 31_000
        const withoutId = await run()
        assert.equal(
            withoutId.lastCompactionMessageId,
            "123",
            "a compaction without an id still gets a distinct identity",
        )

        await new Promise((resolve) => setTimeout(resolve, 300))
        assert.ok((host as any).subscriptions() >= 2, "event stream is resubscribed")
    })
})
