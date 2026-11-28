// Seeded filler for long synthetic coding sessions: file dumps, test runs,
// search results, diffs, payloads and logs, the bulk a real session carries
// and a compaction summary has to wade through.
import { DISTRACTORS } from "./pools.ts"

export interface Scenario { readonly name: string; readonly files: readonly string[]; readonly nouns: readonly string[]; readonly routes: readonly string[] }

export interface Message { readonly role: "user" | "assistant"; readonly text: string }

/** mulberry32: a small seeded generator, so every run builds identical transcripts. */
export function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

export type Random = () => number
export const pick = <T>(next: Random, list: readonly T[]): T => list[Math.floor(next() * list.length)]!
export const integer = (next: Random, low: number, high: number) => low + Math.floor(next() * (high - low + 1))
export const token = (next: Random, length: number) =>
  Array.from({ length }, () => "abcdefghjkmnpqrstuvwxyz23456789"[Math.floor(next() * 31)]).join("")

const capital = (word: string) => word[0]!.toUpperCase() + word.slice(1)
const FIELDS = ["id", "key", "group", "owner", "kind", "label", "status", "region", "source", "version"]
const VERBS = ["group", "dedupe", "rank", "count", "merge", "split", "collect", "index", "resolve", "normalize", "partition", "summarize"]
const TYPES = ["string", "number", "boolean", "readonly string[]", "Date", "number | null", "Record<string, number>"]
const LIBS = ["./errors.ts", "./ids.ts", "./clock.ts", "../db/pool.ts", "../shared/result.ts", "../shared/paging.ts", "./metrics.ts", "./schema.ts"]

interface Names { noun: string; Noun: string; fn: string; field: string; file: string; count: number }

function names(scenario: Scenario, next: Random): Names {
  const noun = pick(next, scenario.nouns)
  return { noun, Noun: capital(noun), fn: `${pick(next, VERBS)}${capital(noun)}s`, field: pick(next, FIELDS), file: pick(next, scenario.files), count: integer(next, 3, 60) }
}

const BLOCKS: ReadonlyArray<(n: Names, next: Random) => string> = [
  (n, next) => [`export interface ${n.Noun}${pick(next, ["Row", "Record", "Input", "View"])} {`, ...Array.from({ length: integer(next, 4, 10) }, (_, i) => `  readonly ${FIELDS[(i + integer(next, 0, 9)) % FIELDS.length]}${i}: ${pick(next, TYPES)}`), "}"].join("\n"),
  (n, next) => [`export const ${n.noun.toUpperCase()}_DEFAULTS = {`, ...Array.from({ length: integer(next, 5, 12) }, (_, i) => `  ${pick(next, FIELDS)}${i}: ${integer(next, 1, 5000)},`), "} as const"].join("\n"),
  n => `export function ${n.fn}(items: readonly ${n.Noun}[]): Map<string, ${n.Noun}[]> {\n  const groups = new Map<string, ${n.Noun}[]>()\n  for (const item of items) {\n    const bucket = groups.get(item.${n.field}) ?? []\n    bucket.push(item)\n    groups.set(item.${n.field}, bucket)\n  }\n  return groups\n}`,
  n => `export function ${n.fn}Sorted(items: readonly ${n.Noun}[], limit = ${n.count}): ${n.Noun}[] {\n  if (items.length === 0) return []\n  const sorted = [...items].sort((a, b) => a.${n.field}.localeCompare(b.${n.field}))\n  const unique = sorted.filter((item, index) => index === 0 || item.${n.field} !== sorted[index - 1]!.${n.field})\n  return unique.slice(0, limit)\n}`,
  (n, next) => [`export function describe${n.Noun}(${n.noun}: ${n.Noun}): string {`, `  switch (${n.noun}.kind) {`, ...Array.from({ length: integer(next, 3, 8) }, (_, i) => `    case "${pick(next, FIELDS)}-${i}":\n      return \`${n.noun} \${${n.noun}.${n.field}} (${pick(next, VERBS)})\``), `    default:\n      return ${n.noun}.${n.field}`, "  }", "}"].join("\n"),
  n => `export async function load${n.Noun}s(db: Pool, owner: string, page: Paging): Promise<${n.Noun}[]> {\n  const rows = await db.select("${n.noun}s", { owner, offset: page.offset, limit: page.size })\n  return rows.map(row => ({ ...row, ${n.field}: String(row.${n.field}) }))\n}`,
  n => `export class ${n.Noun}Cache {\n  private readonly entries = new Map<string, ${n.Noun}>()\n\n  get(key: string): ${n.Noun} | undefined {\n    return this.entries.get(key)\n  }\n\n  put(${n.noun}: ${n.Noun}): void {\n    this.entries.set(${n.noun}.${n.field}, ${n.noun})\n    if (this.entries.size > ${n.count * 10}) this.entries.delete(this.entries.keys().next().value!)\n  }\n}`,
  n => `export function total${n.Noun}s(items: readonly ${n.Noun}[]): Record<string, number> {\n  const totals: Record<string, number> = {}\n  for (const item of items) totals[item.${n.field}] = (totals[item.${n.field}] ?? 0) + 1\n  return totals\n}`,
]

/** A plausible TypeScript module of roughly `lines` lines. */
export function codeModule(scenario: Scenario, next: Random, lines: number): string {
  const out = Array.from({ length: integer(next, 3, 6) }, () => { const lib = pick(next, LIBS); return `import { ${pick(next, ["Pool", "Paging", "AppClock", "Metrics", "Schema", "ok", "err"])} } from "${lib}"` })
  out.push("")
  while (out.length < lines) out.push(pick(next, BLOCKS)(names(scenario, next), next), "")
  return out.join("\n").split("\n").slice(0, Math.max(lines, 12)).join("\n")
}

function testRun(n: Names, next: Random, failing: boolean): string {
  const cases = integer(next, 12, 60)
  const lines = [`$ bun test ${n.file.replace(/\.ts$/, ".test.ts")}`, `bun test v1.${integer(next, 1, 4)}.${integer(next, 0, 9)}`, "", `${n.file.replace(/\.ts$/, ".test.ts")}:`]
  const failAt = failing ? integer(next, 0, cases - 1) : -1
  for (let i = 0; i < cases; i++) lines.push(`${i === failAt ? "✗" : "✓"} ${n.fn} > ${pick(next, ["handles", "keeps", "rejects", "sorts", "groups", "skips"])} ${integer(next, 0, 99)} ${n.noun} ${pick(next, ["records", "rows", "entries", "updates"])} [${(next() * 9).toFixed(2)}ms]`)
  if (failing) {
    const line = integer(next, 10, 400)
    lines.push("", `error: expect(received).toEqual(expected)`, "", "  [", ...Array.from({ length: integer(next, 3, 9) }, () => `-   "${n.noun}-${token(next, 4)}",\n+   "${n.noun}-${token(next, 4)}",`), "  ]", "",
      `      at <anonymous> (${n.file.replace(/\.ts$/, ".test.ts")}:${line}:${integer(next, 3, 40)})`,
      ...Array.from({ length: integer(next, 3, 8) }, () => `      at ${pick(next, VERBS)}${n.Noun} (${pick(next, ["src/shared/", "src/", "node_modules/@acme/core/dist/"])}${pick(next, VERBS)}.ts:${integer(next, 1, 900)}:${integer(next, 1, 60)})`))
  }
  lines.push("", ` ${failing ? cases - 1 : cases} pass`, ` ${failing ? 1 : 0} fail`, ` ${cases * integer(next, 2, 5)} expect() calls`, `Ran ${cases} tests across 1 file. [${integer(next, 40, 900)}ms]`)
  return lines.join("\n")
}

function searchResults(scenario: Scenario, n: Names, next: Random): string {
  return Array.from({ length: integer(next, 15, 70) }, () => {
    const inner = names(scenario, next)
    return `${pick(next, scenario.files)}:${integer(next, 1, 600)}:  ${pick(next, [`const rows = ${n.fn}(${inner.noun}s)`, `import { ${n.fn} } from "./${inner.noun}.ts"`, `return ${n.fn}(items).slice(0, ${inner.count})`, `expect(${n.fn}([])).toEqual([])`, `// ${n.fn} is also used by the ${inner.noun} report`])}`
  }).join("\n")
}

function diff(scenario: Scenario, n: Names, next: Random): string {
  const hunks = Array.from({ length: integer(next, 2, 5) }, () => {
    const start = integer(next, 1, 400)
    const body = codeModule(scenario, next, integer(next, 8, 24)).split("\n")
    const cut = integer(next, 1, body.length - 1)
    return [`@@ -${start},${cut + 3} +${start},${body.length + 2} @@`, ...body.slice(0, cut).map(line => `-${line}`), ...body.map(line => `+${line}`)].join("\n")
  })
  return [`diff --git a/${n.file} b/${n.file}`, `index ${token(next, 7)}..${token(next, 7)} 100644`, `--- a/${n.file}`, `+++ b/${n.file}`, ...hunks].join("\n")
}

function payload(scenario: Scenario, n: Names, next: Random): string {
  const rows = Array.from({ length: integer(next, 4, 18) }, () => ({
    id: `${n.noun}_${token(next, 10)}`,
    [n.field]: `${pick(next, scenario.nouns)}-${token(next, 5)}`,
    status: pick(next, ["active", "pending", "archived", "failed"]),
    updatedAt: `2026-${String(integer(next, 1, 11)).padStart(2, "0")}-${String(integer(next, 1, 28)).padStart(2, "0")}T${String(integer(next, 0, 23)).padStart(2, "0")}:${String(integer(next, 0, 59)).padStart(2, "0")}:00Z`,
    counts: { total: integer(next, 0, 9000), failed: integer(next, 0, 40) },
    tags: Array.from({ length: integer(next, 0, 4) }, () => pick(next, FIELDS)),
  }))
  return JSON.stringify({ data: rows, page: { next: token(next, 16), size: rows.length } }, null, 2)
}

function typeErrors(scenario: Scenario, next: Random): string {
  return Array.from({ length: integer(next, 6, 30) }, () => {
    const n = names(scenario, next)
    return `${n.file}(${integer(next, 1, 500)},${integer(next, 1, 60)}): error TS${pick(next, ["2345", "2322", "2339", "7006", "2532", "18048"])}: ${pick(next, [`Argument of type 'string' is not assignable to parameter of type '${n.Noun}'.`, `Property '${n.field}' does not exist on type '${n.Noun}Row'.`, `Object is possibly 'undefined'.`, `Parameter '${n.noun}' implicitly has an 'any' type.`, `Type 'number | null' is not assignable to type 'number'.`])}`
  }).join("\n")
}

function serverLog(scenario: Scenario, next: Random): string {
  return Array.from({ length: integer(next, 20, 80) }, () =>
    `2026-11-${String(integer(next, 1, 27)).padStart(2, "0")}T${String(integer(next, 0, 23)).padStart(2, "0")}:${String(integer(next, 0, 59)).padStart(2, "0")}:${String(integer(next, 0, 59)).padStart(2, "0")}.${String(integer(next, 0, 999)).padStart(3, "0")}Z ${pick(next, ["INFO", "INFO", "INFO", "WARN", "ERROR"])} req=${token(next, 12)} route=${pick(next, scenario.routes)} status=${pick(next, [200, 200, 200, 201, 204, 400, 404, 409, 500, 503])} duration_ms=${integer(next, 2, 4000)} ${pick(next, scenario.nouns)}=${token(next, 8)}`).join("\n")
}

const EXPLANATIONS = [
  "This stays a single pass over the input, and the Map keeps insertion order, so the snapshot tests stay stable. An empty input now returns an empty result instead of falling through.",
  "I kept the signature the same so callers don't change. The sort is on a copy, so the caller's array is never mutated, which was the source of the flaky ordering we saw last week.",
  "The test builds its fixtures inline so it doesn't depend on the shared factory state. If this passes locally I'd run the whole suite once before we move on, since two other modules import this helper.",
  "Nothing else in the module needed to change. I left the old name out entirely rather than re-exporting it, so any stale import fails loudly at type-check time.",
  "The failure was an off-by-one in the paging cursor: the last row of each page was read twice. The fix moves the cursor past the row it returns, and the regression test pins it.",
  "Most of these errors share one cause: the row type widened when the column became nullable. Narrowing once at the boundary removes them all instead of sprinkling non-null assertions.",
]

const fence = (lang: string, text: string) => `\`\`\`${lang}\n${text}\n\`\`\``

type Exchange = (scenario: Scenario, n: Names, next: Random) => [string, string]

const EXCHANGES: readonly Exchange[] = [
  (scenario, n, next) => [
    `Can you refactor \`${n.fn}\` in \`${n.file}\` so it handles an empty list?`,
    `Here's the change in \`${n.file}\`:\n\n${fence("ts", codeModule(scenario, next, integer(next, 25, 70)))}\n\n${fence("", testRun(n, next, false))}\n\n${pick(next, EXPLANATIONS)}`,
  ],
  (scenario, n, next) => [
    `Here's \`${n.file}\` as it stands. Can you review it before I split it up?\n\n${fence("ts", codeModule(scenario, next, integer(next, 80, 260)))}`,
    `A few things stand out in \`${n.file}\`. ${pick(next, EXPLANATIONS)} I'd pull the ${n.noun} grouping into its own module first:\n\n${fence("ts", codeModule(scenario, next, integer(next, 20, 60)))}\n\n${pick(next, EXPLANATIONS)}`,
  ],
  (scenario, n, next) => [
    `This test started failing after the last change:\n\n${fence("", testRun(n, next, true))}`,
    `${pick(next, EXPLANATIONS)}\n\n${fence("diff", diff(scenario, n, next))}\n\nAfter the fix:\n\n${fence("", testRun(n, next, false))}`,
  ],
  (scenario, n, next) => [
    `Where else is \`${n.fn}\` used? I want to know what breaks if I change its return type.`,
    `${fence("", `$ rg -n "${n.fn}" src\n${searchResults(scenario, n, next)}`)}\n\nThe callers fall into two groups: the report code, which only reads \`${n.field}\`, and the tests. ${pick(next, EXPLANATIONS)}`,
  ],
  (scenario, n, next) => [
    `This is what \`${pick(next, scenario.routes)}\` returns now. Can you write the types and a parser for it?\n\n${fence("json", payload(scenario, n, next))}`,
    `Types and a parser that rejects anything unexpected:\n\n${fence("ts", codeModule(scenario, next, integer(next, 30, 90)))}\n\n${pick(next, EXPLANATIONS)}`,
  ],
  (scenario, n, next) => [
    `Typecheck is red after the merge:\n\n${fence("", `$ bunx tsc --noEmit\n${typeErrors(scenario, next)}`)}`,
    `${pick(next, EXPLANATIONS)}\n\n${fence("diff", diff(scenario, n, next))}\n\n${fence("", "$ bunx tsc --noEmit\n(no output)")}`,
  ],
  (scenario, n, next) => [
    `Production logs from the last hour look odd. What's going on?\n\n${fence("", serverLog(scenario, next))}`,
    `Most of the slow requests come from one route, and the 5xx responses cluster right after the deploy. ${pick(next, EXPLANATIONS)} I'd add a guard here:\n\n${fence("ts", codeModule(scenario, next, integer(next, 15, 40)))}`,
  ],
]

/** Share of ordinary requests that also change an unprobed setting. */
const DISTRACTOR_RATE = 0.35

/** One ordinary request and reply; about a third also change an unprobed setting in passing. */
export function exchange(scenario: Scenario, next: Random): [Message, Message] {
  const n = names(scenario, next)
  const [ask, reply] = pick(next, EXCHANGES)(scenario, n, next)
  const aside = next() < DISTRACTOR_RATE ? pick(next, DISTRACTORS) : undefined
  const value = aside ? integer(next, aside.low, aside.high) : 0
  return [
    { role: "user", text: aside ? `${ask}\n\nWhile you're in there, set ${aside.subject} to ${value} ${aside.unit}.` : ask },
    { role: "assistant", text: aside ? `${reply}\n\nI also set ${aside.subject} to ${value}.` : reply },
  ]
}
