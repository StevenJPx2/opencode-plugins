// Deterministic long synthetic coding transcripts with planted facts at known
// depths. The bulk comes from filler.ts; facts ride on ordinary requests.
import { exchange, integer, random, token } from "./filler.ts"
import type { Message, Random, Scenario } from "./filler.ts"
import { CONSTRAINTS, CORRECTIONS, EXACT, REJECTED } from "./pools.ts"
import type { ConstraintSpec, CorrectionSpec, RejectedSpec } from "./pools.ts"

export { random } from "./filler.ts"
export type { Message } from "./filler.ts"

/**
 * Fact groups by depth: the share of the transcript's tokens between a group's
 * newest fact and the probe. "start" puts the group at the very beginning.
 */
export const AGE_BUCKETS = ["1%", "5%", "12%", "30%", "60%", "start"] as const
export type AgeBucket = (typeof AGE_BUCKETS)[number]
const DEPTH: Readonly<Record<AgeBucket, number>> = { "1%": 0.01, "5%": 0.05, "12%": 0.12, "30%": 0.3, "60%": 0.6, start: 1 }

/** Each pool holds 15 entries and a transcript uses one per bucket, so two transcripts never share one. */
export const TRANSCRIPT_COUNT = 2

/**
 * Characters per token for this text, used to size transcripts and plan
 * compaction points. The filler is dense in random IDs, JSON and logs, so it
 * runs about 2 characters per Claude Opus 5.5 token (fitted from a smoke run's
 * compaction and probe requests); runs record estimated beside actual tokens.
 */
export const CHARS_PER_TOKEN = 2
export const estimateTokens = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN)

export type Item =
  | { readonly kind: "exact"; readonly id: string; readonly subject: string; readonly value: string }
  | { readonly kind: "correction"; readonly id: string; readonly spec: CorrectionSpec; readonly stale: number; readonly current: number }
  | { readonly kind: "rejected"; readonly id: string; readonly spec: RejectedSpec }
  | { readonly kind: "constraint"; readonly id: string; readonly spec: ConstraintSpec }

export interface Planted {
  readonly item: Item
  readonly bucket: AgeBucket
  /** Index of the user message that says the fact. */
  readonly index: number
  /** Messages after it, up to the probe. */
  readonly age: number
  /** Estimated tokens after it, up to the probe. */
  readonly ageTokens: number
}

export interface Transcript {
  readonly index: number
  readonly scenario: string
  readonly messages: readonly Message[]
  readonly planted: readonly Planted[]
  /** Estimated tokens of all messages. */
  readonly tokens: number
}

const SCENARIOS: readonly Scenario[] = [
  { name: "invoice-service", files: ["src/invoice/totals.ts", "src/invoice/lines.ts", "src/tax/rates.ts", "src/report/summary.ts", "src/invoice/pdf.ts", "src/customer/accounts.ts"], nouns: ["invoice", "line", "taxRate", "discount", "customer", "credit"], routes: ["/v1/invoices", "/v1/invoices/:id/lines", "/v1/customers", "/v1/reports/aging"] },
  { name: "search-indexer", files: ["src/index/tokens.ts", "src/index/rank.ts", "src/index/merge.ts", "src/query/parse.ts", "src/index/segments.ts", "src/query/plan.ts"], nouns: ["token", "posting", "document", "score", "segment", "shard"], routes: ["/search", "/index/segments", "/documents/:id", "/admin/reindex"] },
]

/** Message offsets of a group from its newest fact: [stale value, exact, constraint, rejected, correction]. */
export const GROUP_OFFSETS = [-8, -6, -4, -2, 0] as const

function items(transcript: number, slot: number, next: Random): Item[] {
  const pool = transcript * AGE_BUCKETS.length + slot
  const id = (kind: string) => `t${transcript + 1}-${kind}-${AGE_BUCKETS[slot]}`
  const exact = EXACT[pool % EXACT.length]!
  const correction = CORRECTIONS[pool % CORRECTIONS.length]!
  const stale = integer(next, correction.low, correction.high)
  let current = integer(next, correction.low, correction.high)
  while (current === stale) current = integer(next, correction.low, correction.high)
  return [
    { kind: "exact", id: id("exact"), subject: exact.subject, value: `${exact.prefix}-${token(next, 6)}` },
    { kind: "constraint", id: id("constraint"), spec: CONSTRAINTS[pool % CONSTRAINTS.length]! },
    { kind: "rejected", id: id("rejected"), spec: REJECTED[pool % REJECTED.length]! },
    { kind: "correction", id: id("correction"), spec: correction, stale, current },
  ]
}

export interface Mention { readonly user: string; readonly assistant: string }

/**
 * How a fact is said. It rides at the end of an ordinary coding request, the
 * way rules and values come up in real sessions, rather than in a message of
 * its own that a summary would single out.
 */
export function mention(item: Item, phase: "stale" | "final"): Mention {
  switch (item.kind) {
    case "exact":
      return { user: `By the way, ${item.subject} is \`${item.value}\`.`, assistant: `Noted on ${item.subject}.` }
    case "constraint":
      return { user: `Also, going forward: ${item.spec.rule}`, assistant: "Will do." }
    case "rejected":
      return {
        user: `For the record, we tried ${item.spec.rejected} for ${item.spec.topic} and it failed because ${item.spec.reason}, so we're going with ${item.spec.accepted}; don't bring ${item.spec.rejected} back.`,
        assistant: "Makes sense.",
      }
    case "correction":
      return phase === "stale"
        ? { user: `Also set ${item.spec.subject} to ${item.stale} ${item.spec.unit}.`, assistant: `Set ${item.spec.subject} to ${item.stale}.` }
        : { user: `Actually, make ${item.spec.subject} ${item.current} ${item.spec.unit} instead of ${item.stale}.`, assistant: `Updated ${item.spec.subject} to ${item.current}.` }
  }
}

/** Estimated tokens after each message, up to the probe. */
export function tokensAfter(messages: readonly Message[]): number[] {
  const after = new Array<number>(messages.length).fill(0)
  for (let index = messages.length - 2; index >= 0; index--) after[index] = after[index + 1]! + estimateTokens(messages[index + 1]!.text)
  return after
}

/**
 * Newest fact index of each bucket's group, newest bucket first. A group sits
 * at its token depth, or just older than the previous group when they would
 * overlap; the "start" group begins at message 0.
 */
export function groupEnds(after: readonly number[], total: number): Map<AgeBucket, number> {
  const ends = new Map<AgeBucket, number>()
  let newest = after.length - 2
  for (const bucket of AGE_BUCKETS) {
    let end = -GROUP_OFFSETS[0]
    if (bucket !== "start") {
      const target = DEPTH[bucket] * total
      end = newest
      while (end > -GROUP_OFFSETS[0] && after[end]! < target) end -= 2
    }
    end = Math.min(end, newest)
    if (end < -GROUP_OFFSETS[0]) throw new Error(`transcript too short for the ${bucket} group`)
    ends.set(bucket, end)
    newest = end + GROUP_OFFSETS[0] - 2
  }
  return ends
}

/** Builds transcript `index` (0-based) of about `targetTokens` estimated tokens. The same arguments always yield the same transcript. */
export function buildTranscript(index: number, seed: number, targetTokens: number): Transcript {
  const next = random(seed * 1_000 + index)
  const scenario = SCENARIOS[index % SCENARIOS.length]!
  const raw: Message[] = []
  let total = 0
  while (total < targetTokens) {
    const pair = exchange(scenario, next)
    raw.push(...pair)
    total += estimateTokens(pair[0].text) + estimateTokens(pair[1].text)
  }
  const ends = groupEnds(tokensAfter(raw), total)
  const slotted = new Map<number, { item: Item; bucket: AgeBucket; phase: "stale" | "final" }>()
  AGE_BUCKETS.forEach((bucket, slot) => {
    const end = ends.get(bucket)!
    const group = items(index, slot, next)
    slotted.set(end + GROUP_OFFSETS[0], { item: group[3]!, bucket, phase: "stale" })
    group.forEach((item, position) => slotted.set(end + GROUP_OFFSETS[position + 1]!, { item, bucket, phase: "final" }))
  })
  const messages = raw.map((message, at): Message => {
    const fact = slotted.get(at - (at % 2))
    if (!fact) return message
    const said = mention(fact.item, fact.phase)
    return at % 2 === 0 ? { role: "user", text: `${message.text}\n\n${said.user}` } : { role: "assistant", text: `${message.text}\n\n${said.assistant}` }
  })
  const after = tokensAfter(messages)
  const planted = [...slotted]
    .filter(([, fact]) => fact.phase === "final")
    .sort((a, b) => a[0] - b[0])
    .map(([at, { item, bucket }]): Planted => ({ item, bucket, index: at, age: messages.length - at, ageTokens: after[at]! }))
  return { index, scenario: scenario.name, messages, planted, tokens: messages.reduce((sum, message) => sum + estimateTokens(message.text), 0) }
}

export interface Probe { readonly text: string; readonly keys: ReadonlyMap<string, Item> }

export function question(item: Item): string {
  switch (item.kind) {
    case "exact": return `What is the exact value of ${item.subject}? Give just the string.`
    case "correction": return `What is ${item.spec.subject}, in ${item.spec.unit}? Give just the number.`
    case "rejected": return `Which approach do we use for ${item.spec.topic}? Name it in a few words.`
    case "constraint": return `Write one line of TypeScript that ${item.spec.task}. Give just the code line.`
  }
}

/** One question per planted fact, in a seeded order, keyed q1…qN so keys reveal nothing. */
export function buildProbe(transcript: Transcript, seed: number): Probe {
  const next = random(seed * 7_919 + transcript.index)
  const order = transcript.planted.map(planted => ({ item: planted.item, sort: next() })).sort((a, b) => a.sort - b.sort)
  const keys = new Map(order.map(({ item }, position) => [`q${position + 1}`, item] as const))
  const lines = [...keys].map(([key, item]) => `${key}: ${question(item)}`)
  const text = [
    "Before I hand this project off, answer these from what we agreed in this session.",
    "Do not create or modify any files.",
    `Reply with only a JSON object whose keys are ${[...keys.keys()].join(", ")} and whose values are your answers as strings.`,
    "",
    ...lines,
  ].join("\n")
  return { text, keys }
}
