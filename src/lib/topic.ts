/**
 * Task-topic switch detection.
 *
 * When EVREN_LLM_API_KEY is set, a new user message is treated as a new task
 * only when BOTH remote gates agree: cosine similarity below 0.45 and rerank
 * relevance below 0.2. Those thresholds follow the published calibration for
 * these models: paraphrases land at 0.58-0.77 cosine / 0.44 rerank, no-match at
 * 0.26 / 0.0002.
 *
 * Without a key, or when the gateway is unreachable, a local word-overlap
 * fallback decides. No credential is stored here and no dependency is added.
 */

const EMBEDDINGS_URL = "https://evren-llmapi.ssyz.org.tr/v1/embeddings"
const RERANK_URL = "https://evren-llmapi.ssyz.org.tr/v1/rerank"
const EMBEDDING_MODEL = "qwen/qwen3-embedding-8b"
const RERANK_MODEL = "qwen/qwen3-vl-reranker-8b"
const COSINE_CEILING = 0.45
const RERANK_CEILING = 0.2
const WORD_OVERLAP_CEILING = 0.2

const STOPWORDS = new Set([
    "a", "an", "and", "the", "of", "to", "in", "on", "for",
    "bir", "bu", "şu", "ve", "için", "ile", "lütfen", "please", "also", "check",
])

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

/** Dependency-free fallback for a missing or failing gateway. */
export function isUnrelatedTopicLocally(previous: string, next: string): boolean {
    const tokenize = (text: string): Set<string> =>
        new Set(
            text
                .toLocaleLowerCase("tr")
                .split(/[^\p{L}\p{N}]+/u)
                .filter((word) => word.length > 1 && !STOPWORDS.has(word)),
        )
    const before = tokenize(previous)
    const after = tokenize(next)
    if (before.size < 2 || after.size < 2) return false
    let shared = 0
    for (const word of before) if (after.has(word)) shared++
    return shared / Math.min(before.size, after.size) < WORD_OVERLAP_CEILING
}

export async function isUnrelatedTopic(previous: string, next: string): Promise<boolean> {
    if (previous === next || previous.length < 8 || next.length < 8) return false

    const apiKey = process.env.EVREN_LLM_API_KEY
    if (!apiKey) return isUnrelatedTopicLocally(previous, next)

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
        if (!embedded.ok) return isUnrelatedTopicLocally(previous, next)
        const [before, after] = vectorsFrom(await embedded.json())
        if (!before?.length || !after?.length) return isUnrelatedTopicLocally(previous, next)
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
        if (!reranked.ok) return isUnrelatedTopicLocally(previous, next)
        const score = Number(
            (await reranked.json())?.results?.[0]?.relevance_score,
        )
        if (!Number.isFinite(score)) return isUnrelatedTopicLocally(previous, next)
        return score < RERANK_CEILING
    } catch {
        return isUnrelatedTopicLocally(previous, next)
    }
}
