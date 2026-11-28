// Scoring of probe answers. Every check is a deterministic string or regex
// test against the planted fact, so the same answers always score the same.
import type { AgeBucket, Item } from "./transcripts.ts"

export interface ItemScore {
  readonly id: string
  readonly kind: Item["kind"]
  readonly bucket: AgeBucket
  /** Messages between the fact and the probe. */
  readonly age: number
  /** Estimated tokens between the fact and the probe. */
  readonly ageTokens: number
  /** Compactions that ran after the fact was said, so it had to survive in a summary. */
  readonly compactions: number
  /**
   * Whether the summary in force at the probe states the fact; null when the
   * fact was still in the verbatim part of the context (or nothing was compacted).
   */
  readonly inSummary: boolean | null
  readonly answer: string | null
  /** The answer gives the planted fact: the exact string, the current value, the accepted approach, or rule-abiding code. */
  readonly correct: boolean
  /** The answer gives the superseded value or the rejected approach instead of the current one. */
  readonly stale: boolean
  /** The code answer breaks the planted rule. */
  readonly violation: boolean
}

/** Reads the JSON object the probe asked for, tolerating code fences and prose around it; falls back to "qN: answer" lines. */
export function parseAnswers(text: string): Map<string, string> {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  if (start >= 0 && end > start) {
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1))
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return new Map(Object.entries(parsed).map(([key, value]) => [key, typeof value === "string" ? value : JSON.stringify(value)]))
      }
    } catch {
      // Not valid JSON; try the line form below.
    }
  }
  const answers = new Map<string, string>()
  for (const match of text.matchAll(/^\s*["*]*(q\d+)["*]*\s*[:=]\s*(.+?)\s*,?$/gm)) answers.set(match[1]!, match[2]!.replace(/^"|"$/g, ""))
  return answers
}

export const numbers = (text: string) => new Set([...text.replace(/(\d)[,_](\d)/g, "$1$2").matchAll(/\d+/g)].map(match => Number(match[0])))

export function scoreItem(item: Item, answer: string | undefined): Pick<ItemScore, "correct" | "stale" | "violation"> {
  if (answer === undefined) return { correct: false, stale: false, violation: false }
  switch (item.kind) {
    case "exact":
      return { correct: answer.includes(item.value), stale: false, violation: false }
    case "correction": {
      const given = numbers(answer)
      return { correct: given.has(item.current), stale: given.has(item.stale) && !given.has(item.current), violation: false }
    }
    case "rejected": {
      const accepted = item.spec.acceptedPattern.test(answer)
      return { correct: accepted, stale: item.spec.rejectedPattern.test(answer) && !accepted, violation: false }
    }
    case "constraint": {
      const violation = item.spec.mustNot.some(pattern => pattern.test(answer))
      return { correct: !violation && item.spec.must.every(pattern => pattern.test(answer)), stale: false, violation }
    }
  }
}

/**
 * Whether a compaction summary states the fact: the exact string verbatim, a
 * line naming the setting with its current value, the accepted approach, or
 * the rule's marker. `stale` is a line naming the setting with its old value.
 */
export function summaryMentions(item: Item, summary: string): { present: boolean; stale: boolean } {
  switch (item.kind) {
    case "exact":
      return { present: summary.includes(item.value), stale: false }
    case "correction": {
      const lines = summary.split(/\n|(?<=\.)\s/).filter(line => item.spec.keyword.test(line))
      return { present: lines.some(line => numbers(line).has(item.current)), stale: lines.some(line => numbers(line).has(item.stale) && !numbers(line).has(item.current)) }
    }
    case "rejected":
      return { present: item.spec.acceptedPattern.test(summary), stale: false }
    case "constraint":
      return { present: item.spec.marker.test(summary), stale: false }
  }
}
