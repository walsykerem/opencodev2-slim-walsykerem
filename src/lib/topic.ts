/**
 * Task-topic switch detection through the shared embedding + rerank gates.
 *
 * A new user message is treated as a new task only when BOTH gates agree:
 * cosine similarity below 0.45 and rerank relevance below 0.2. The published
 * calibration for these models puts paraphrases at 0.58-0.77 cosine / 0.44
 * rerank and no-match at 0.26 / 0.0002, so one weak signal alone is not enough
 * to discard the previous task's context.
 *
 * The API key is read from EVREN_LLM_API_KEY. No credential is stored here;
 * without a key the gate is skipped, so no spurious compaction happens.
 */

const EMBEDDINGS_URL = "https://evren-llmapi.ssyz.org.tr/v1/embeddings"
const RERANK_URL = "https://evren-llmapi.ssyz.org.tr/v1/rerank"
const EMBEDDING_MODEL = "qwen/qwen3-embedding-8b"
const RERANK_MODEL = "qwen/qwen3-vl-reranker-8b"
const COSINE_CEILING = 0.45
const RERANK_CEILING = 0.2

function cosine(a: number[], b: number[]): number {
    const length = Math.min(a.length, b.length)
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < length; i++) {
        dot += a[i] * b[i]
        normA += a[i] * a[i]
        normB += b[i] * b[i]
    }
    if (normA <= 0 || normB <= 0) return NaN
    return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

function vectorsFrom(payload: unknown): number[][] {
    const data = (payload as { data?: Array<{ embedding?: unknown }> })?.data
    if (!Array.isArray(data)) return []
    return data.map((entry) =>
        Array.isArray(entry?.embedding)
            ? entry.embedding.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
            : [],
    )
}

export async function isUnrelatedTopic(previous: string, next: string): Promise<boolean> {
    const apiKey = process.env.EVREN_LLM_API_KEY
    if (!apiKey || previous === next || previous.length < 8 || next.length < 8) return false

    const headers = {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
    }
    const signal = AbortSignal.timeout(2500)

    try {
        const embedded = await fetch(EMBEDDINGS_URL, {
            method: "POST",
            headers,
            body: JSON.stringify({
                model: EMBEDDING_MODEL,
                input: [previous, next],
                dimensions: 256,
            }),
            signal,
        })
        if (!embedded.ok) return false
        const [before, after] = vectorsFrom(await embedded.json())
        if (!before?.length || !after?.length) return false
        const similarity = cosine(before, after)
        if (!Number.isFinite(similarity) || similarity >= COSINE_CEILING) return false

        const reranked = await fetch(RERANK_URL, {
            method: "POST",
            headers,
            body: JSON.stringify({
                model: RERANK_MODEL,
                query: next,
                documents: [previous],
            }),
            signal,
        })
        if (!reranked.ok) return false
        const score = Number(
            (await reranked.json())?.results?.[0]?.relevance_score,
        )
        return Number.isFinite(score) && score < RERANK_CEILING
    } catch {
        return false
    }
}
