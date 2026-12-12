/**
 * Local task-topic switch detection.
 *
 * Word overlap is a cheap, dependency-free proxy for "same task". Two short
 * messages that share enough content words stay in the current context; a
 * message with no shared content words opens a new task.
 */

const WORD_OVERLAP_CEILING = 0.2

const STOPWORDS = new Set([
    "a", "an", "and", "the", "of", "to", "in", "on", "for",
    "bir", "bu", "şu", "ve", "için", "ile", "lütfen", "please", "also", "check",
])

function tokenize(text: string): Set<string> {
    return new Set(
        text
            .toLocaleLowerCase("tr")
            // Turkish locale maps English "I" to ı; fold it back for matching.
            .replace(/\u0131/g, "i")
            .split(/[^\p{L}\p{N}]+/u)
            .filter((word) => word.length > 1 && !STOPWORDS.has(word)),
    )
}

export async function isUnrelatedTopic(previous: string, next: string): Promise<boolean> {
    if (previous === next || previous.length < 8 || next.length < 8) return false

    const before = tokenize(previous)
    const after = tokenize(next)
    if (before.size < 2 || after.size < 2) return false

    let shared = 0
    for (const word of before) if (after.has(word)) shared++
    return shared / Math.min(before.size, after.size) < WORD_OVERLAP_CEILING
}
