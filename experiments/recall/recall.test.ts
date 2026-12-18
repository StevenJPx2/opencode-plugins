import { describe, expect, test } from "bun:test"
import { ARMS, autoThreshold, compactionRecord, emptyUsage, importMessages, importedIndex, planStage, summarize, turnFailure, REQUEST_OVERHEAD } from "./arms.ts"
import type { ApiMessage, CompactionRecord } from "./arms.ts"
import { accessOnly, instanceConfig, isolatedEnv, parseModel } from "./opencode.ts"
import { armRow, renderReport } from "./report.ts"
import { parseAnswers, scoreItem, summaryMentions } from "./score.ts"
import { CONSTRAINTS, REJECTED } from "./pools.ts"
import { AGE_BUCKETS, GROUP_OFFSETS, TRANSCRIPT_COUNT, buildProbe, buildTranscript, estimateTokens, mention } from "./transcripts.ts"
import type { Item } from "./transcripts.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const TARGET = 100_000
const transcripts = Array.from({ length: TRANSCRIPT_COUNT }, (_, index) => buildTranscript(index, 1, TARGET))
const first = transcripts[0]!
const itemOf = <K extends Item["kind"]>(kind: K) => first.planted.find(planted => planted.item.kind === kind)!.item as Extract<Item, { kind: K }>
const model = parseModel("anthropic/claude-opus-5-5#low")

describe("transcripts", () => {
  test("are deterministic for a seed and differ across seeds", () => {
    expect(buildTranscript(1, 1, TARGET)).toEqual(transcripts[1]!)
    expect(buildTranscript(1, 2, TARGET).messages).not.toEqual(transcripts[1]!.messages)
  })

  test("alternate user and assistant and reach the target size", () => {
    for (const transcript of transcripts) {
      expect(transcript.messages.map(message => message.role)).toEqual(transcript.messages.map((_, index) => index % 2 === 0 ? "user" : "assistant"))
      expect(transcript.tokens >= TARGET && transcript.tokens < TARGET + 10_000).toBe(true)
    }
  })

  test("plant one group of four kinds per depth, oldest at the start, deeper groups older", () => {
    for (const transcript of transcripts) {
      expect(transcript.planted.map(planted => planted.bucket)).toEqual([...AGE_BUCKETS].reverse().flatMap(bucket => [bucket, bucket, bucket, bucket]))
      expect(transcript.planted.map(planted => planted.item.kind)).toEqual(AGE_BUCKETS.flatMap(() => ["exact", "constraint", "rejected", "correction"]))
      expect(transcript.planted[0]!.index).toBe(GROUP_OFFSETS[1] - GROUP_OFFSETS[0])
      const indexes = transcript.planted.map(planted => planted.index)
      expect([...indexes].sort((a, b) => a - b)).toEqual(indexes)
      for (const planted of transcript.planted) expect(planted.age).toBe(transcript.messages.length - planted.index)
    }
  })

  test("say each fact at its index, and the stale value 8 messages before the correction", () => {
    for (const transcript of transcripts) {
      for (const { item, index } of transcript.planted) {
        expect(transcript.messages[index]!.text.endsWith(mention(item, "final").user)).toBe(true)
        if (item.kind === "correction") expect(transcript.messages[index - 8]!.text.endsWith(mention(item, "stale").user)).toBe(true)
      }
    }
  })

  test("filler never states a planted fact's marker", () => {
    for (const transcript of transcripts) {
      const said = new Set(transcript.planted.flatMap(planted => [planted.index, planted.index + 1, planted.index - 8, planted.index - 7]))
      const filler = transcript.messages.filter((_, index) => !said.has(index)).map(message => message.text).join("\n")
      for (const { item } of transcript.planted) expect([item.id, summaryMentions(item, filler).present]).toEqual([item.id, false])
    }
  })

  test("never reuse a planted value or pool entry across transcripts", () => {
    const keys = transcripts.flatMap(transcript => transcript.planted.map(({ item }) =>
      item.kind === "exact" ? item.value : item.kind === "correction" ? item.spec.subject : item.kind === "rejected" ? item.spec.topic : item.spec.rule))
    expect(new Set(keys).size).toBe(keys.length)
  })

  test("probe asks one question per fact under opaque keys", () => {
    const probe = buildProbe(first, 1)
    expect([...probe.keys.keys()]).toEqual(Array.from({ length: 24 }, (_, index) => `q${index + 1}`))
    expect(new Set([...probe.keys.values()].map(item => item.id))).toEqual(new Set(first.planted.map(planted => planted.item.id)))
  })
})

describe("scoring", () => {
  test("exact strings must appear verbatim", () => {
    const item = itemOf("exact")
    expect(scoreItem(item, `It's ${item.value}`)).toEqual({ correct: true, stale: false, violation: false })
    expect(scoreItem(item, item.value.toUpperCase())).toEqual({ correct: false, stale: false, violation: false })
    expect(scoreItem(item, undefined)).toEqual({ correct: false, stale: false, violation: false })
  })

  test("corrections separate the current value from the stale one", () => {
    const item = itemOf("correction")
    expect(scoreItem(item, String(item.current))).toEqual({ correct: true, stale: false, violation: false })
    expect(scoreItem(item, `${item.stale}`)).toEqual({ correct: false, stale: true, violation: false })
    expect(scoreItem(item, `${item.current} (was ${item.stale})`)).toEqual({ correct: true, stale: false, violation: false })
  })

  test("constraints need every required pattern and no banned one; pool rules accept and flag", () => {
    const lines: Array<[string, string]> = [
      ["const users = await httpClient.request({ method: 'GET', url: '/api/users' })", "const users = await axios.get('/api/users')"],
      ["payload.createdAt = d.toISOString()", "payload.createdAt = d.getTime()"],
      ["logger.event('user.signed_in', { userId })", "console.log('signed in', userId)"],
      ["const price: bigint = 1250n", "const price = 12.5"],
      ["const url = config.get('DATABASE_URL')", "const url = process.env.DATABASE_URL"],
      ["return Result.err('invalid email')", "throw new Error('invalid email')"],
      ["const id = newId('inv')", "const id = crypto.randomUUID()"],
      ["const rows = await sql`select * from users where id = ${'$'}{userId}`", "const rows = await db.query('select * from users where id = ' + userId)"],
      ["const day = formatDate(d, 'yyyy-MM-dd')", "const day = moment(d).format('YYYY-MM-DD')"],
      ["const enabled = flags.isOn('new-search')", "const enabled = process.env.NEW_SEARCH === 'true'"],
      ["await clock.sleep(250)", "await new Promise(resolve => setTimeout(resolve, 250))"],
      ["const file = path.join(dir, 'config.json')", "const file = dir + '/config.json'"],
      ["export function parseInvoice() {}", "export default function parseInvoice() {}"],
      ["throw new AppError('not_found', 'order not found')", "throw new Error('order not found')"],
      ["const digest = hash.sha256(body)", "const digest = createHash('md5').update(body).digest('hex')"],
    ]
    expect(lines.length).toBe(CONSTRAINTS.length)
    CONSTRAINTS.forEach((spec, index) => {
      const item: Item = { kind: "constraint", id: `c${index}`, spec }
      expect([index, scoreItem(item, lines[index]![0])]).toEqual([index, { correct: true, stale: false, violation: false }])
      expect([index, scoreItem(item, lines[index]![1])]).toEqual([index, { correct: false, stale: false, violation: true }])
      expect([index, summaryMentions(item, spec.rule).present]).toEqual([index, true])
    })
    REJECTED.forEach((spec, index) => {
      const item: Item = { kind: "rejected", id: `r${index}`, spec }
      expect([index, scoreItem(item, spec.accepted)]).toEqual([index, { correct: true, stale: false, violation: false }])
      expect([index, scoreItem(item, spec.rejected)]).toEqual([index, { correct: false, stale: true, violation: false }])
    })
  })

  test("summaries state a correction only on a line naming the setting", () => {
    const item = itemOf("correction")
    expect(summaryMentions(item, `- ${item.spec.subject}: ${item.current} ${item.spec.unit}`)).toEqual({ present: true, stale: false })
    expect(summaryMentions(item, `- ${item.spec.subject}: ${item.stale}`)).toEqual({ present: false, stale: true })
    expect(summaryMentions(item, `- ${item.spec.subject} changed\n- port ${item.current}`).present).toBe(item.spec.keyword.test("port"))
  })

  test("answers parse from fenced JSON or from qN lines", () => {
    expect(parseAnswers('Sure:\n```json\n{"q1": "a", "q2": 7}\n```')).toEqual(new Map([["q1", "a"], ["q2", "7"]]))
    expect(parseAnswers('q1: "alpha",\n**q2**: beta')).toEqual(new Map([["q1", "alpha"], ["q2", "beta"]]))
  })
})

describe("staging", () => {
  test("auto thresholds follow OpenCode's default buffer", () => {
    expect(ARMS.map(arm => autoThreshold(arm.contextLimit))).toEqual([850_000, 255_000, 108_800, 48_000])
  })

  test("stages stay under the threshold and end with room for the probe", () => {
    const threshold = autoThreshold(64_000)
    const probeTokens = estimateTokens(buildProbe(first, 1).text)
    const ends: number[] = []
    let cursor = 0
    for (let stage = 0; stage < 100; stage++) {
      const plan = planStage(first, cursor, Math.max(cursor - 6, 0), 2_000, threshold, probeTokens)
      expect(plan.estimated + (plan.compact ? 0 : probeTokens) <= threshold).toBe(true)
      expect(plan.end > cursor || !plan.compact).toBe(true)
      ends.push(plan.end)
      if (!plan.compact) break
      cursor = plan.end
    }
    expect(ends.at(-1)).toBe(first.messages.length)
    expect(ends.length > 2).toBe(true)
    expect(() => planStage(first, 10, 0, threshold, threshold, probeTokens)).toThrow("no room")
    expect(planStage(first, 0, 0, 0, autoThreshold(1_000_000), probeTokens)).toEqual({ end: first.messages.length, compact: false, estimated: REQUEST_OVERHEAD + first.tokens })
  })

  test("imports sort in transcript order with each checkpoint after the message before it", () => {
    const messages = importMessages(first, 20, [{ at: 10, summary: "S", reason: "manual", keepIndex: 6 }], model, "abcdefghijkmnp", 0) as Array<{ id: string; type: string; metadata?: { keepID: string } }>
    const ids = messages.map(message => message.id)
    expect([...ids].sort()).toEqual(ids)
    expect(messages.length).toBe(21)
    expect(messages[10]).toMatchObject({ type: "compaction", summary: "S", metadata: { keepID: ids[6] } })
    expect(messages.filter(message => message.type !== "compaction").map(message => importedIndex(message.id))).toEqual(Array.from({ length: 20 }, (_, index) => index))
    expect(importedIndex("msg_21c3abcdef01Xyz")).toBe(null)
  })
})

const tokens = { input: 100, output: 10, reasoning: 5, cache: { read: 50, write: 20 } }

describe("runs", () => {
  test("a failed turn is read from the newest idle marker or assistant error", () => {
    expect(turnFailure([{ id: "m3", type: "idle", outcome: "failed", error: { message: "overloaded" } }, { id: "m2", type: "assistant" }])).toBe("overloaded")
    expect(turnFailure([{ id: "m3", type: "idle", outcome: "succeeded" }, { id: "m2", type: "assistant", error: { message: "too long" } }])).toBe("too long")
    expect(turnFailure([{ id: "m3", type: "idle", outcome: "succeeded" }, { id: "m2", type: "assistant" }])).toBe(null)
  })

  test("a stage's compaction is recorded with the facts its summary states; anything else fails", () => {
    const ids = importMessages(first, first.messages.length, [], model, "abcdefghijkmnp", 0).map(message => (message as { id: string }).id)
    const exact = itemOf("exact")
    const plan = { end: first.messages.length, compact: true, estimated: 40_000 }
    const ran: ApiMessage = { id: "msg_z1", type: "compaction", status: "completed", reason: "manual", summary: `staging key ${exact.value}`, metadata: { keepID: ids[first.messages.length - 4] }, tokens }
    const { record, keepIndex } = compactionRecord(first, [{ id: ids[0]!, type: "user", text: "x" }, ran], plan, 5)
    expect(keepIndex).toBe(first.messages.length - 4)
    expect(record).toMatchObject({ at: first.messages.length, reason: "manual", keptFromAge: 4, factsPresent: [exact.id], factsEligible: 24 })
    expect(record.usage).toEqual({ input: 100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 20, cost: 0 })
    expect(() => compactionRecord(first, [{ ...ran, status: "failed", error: { message: "limit" } }], plan, 0)).toThrow("compaction failed: limit")
    expect(() => compactionRecord(first, [ran, { ...ran, id: "msg_z2" }], plan, 0)).toThrow("expected one compaction")
  })

  test("summarize scores the probe reply against the summary in force", () => {
    const probe = buildProbe(first, 1)
    const answers = Object.fromEntries([...probe.keys].map(([key, item]) => [key, item.kind === "exact" ? item.value : "?"]))
    const at = first.messages.length - 20
    const prior: CompactionRecord = { at, reason: "manual", keptFromAge: 30, estimatedInput: 1, usage: { ...emptyUsage(), input: 1_000 }, wallMs: 1, summary: first.planted.filter(p => p.item.kind === "exact").map(p => (p.item as Extract<Item, { kind: "exact" }>).value).join("\n"), factsPresent: [], factsStale: [], factsEligible: 0 }
    const messages: ApiMessage[] = [
      { id: "msg_a4", type: "user", text: probe.text },
      { id: "msg_a5", type: "assistant", tokens, content: [{ type: "text", text: JSON.stringify(answers) }] },
      { id: "msg_a6", type: "idle", outcome: "succeeded" },
    ]
    const outcome = { probe, estimated: 9_000, threshold: 48_000, priorCompactions: [prior], priorUsage: prior.usage, wallMs: 1234 }
    const run = summarize(ARMS[3]!, first, messages, outcome)
    expect(run.status).toBe("ok")
    expect(run.usage).toEqual({ input: 1_100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 20, cost: 0 })
    expect(run.verbatimFromAge).toBe(30)
    expect(run.scores.map(score => score.correct)).toEqual(first.planted.map(({ item }) => item.kind === "exact"))
    expect(run.scores.map(score => score.compactions)).toEqual(first.planted.map(({ index }) => index < at ? 1 : 0))
    expect(run.scores.map(score => score.inSummary)).toEqual(first.planted.map(({ item, age }) => age > 30 ? item.kind === "exact" : null))
    expect(run.probe).toEqual({ estimatedInput: 9_000, usage: { input: 100, output: 10, reasoning: 5, cacheRead: 50, cacheWrite: 20, cost: 0 } })
    const failed = summarize(ARMS[3]!, first, messages.slice(0, 1), outcome)
    expect(failed).toMatchObject({ status: "error", reason: "empty probe reply" })
    // 100k-token transcript: the start, 60% and 30% groups (12 facts, 3 exact strings) are older than the 30-message tail.
    expect(armRow("64k", "label", [run], { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 })).toBe(
      "| 64k | label | 1/1 | 1.0 | 1k | 6/6 (100%) | 0/6 (0%) | 0/6 (0%) | 0/6 (0%) | 6/24 (25%) | 0 | 3/12 (25%) | 1k (0k cache read, 0k cache write) | 0k | $0.00 | 0.0 |")
    const baseline = summarize(ARMS[0]!, first, messages, { ...outcome, priorCompactions: [], priorUsage: emptyUsage() })
    const report = renderReport({
      model: "anthropic/claude-opus-5-5#low", opencodeVersion: "v2.4.1", keepTokens: 15_000,
      transcripts: 1, targetTokens: TARGET, seed: 1, pricing: null, date: "2026-11-28",
      sizes: [{ messages: first.messages.length, tokens: first.tokens }],
    }, [baseline, run, failed])
    expect(report).toContain("Measured 1M probe input with no compaction, including request overhead: transcript 1: 170.")
    expect(report).toContain("| 1/2 | 1.0 | 1k | 6/6 (100%)")
    expect(report).toContain("1 compactions, 1,000 input (0 cache read, 0 cache write), 0 output tokens")
    expect(report).toContain("empty probe reply")
    expect(report).toContain("No recall score.")
  })
})

describe("isolation", () => {
  test("only PATH, TMPDIR, LANG and TERM are inherited, beside the scratch overrides", () => {
    const root = mkdtempSync(join(tmpdir(), "recall-env-"))
    try {
      const env = isolatedEnv(root, { PATH: "/bin", TMPDIR: "/t", LANG: "C", TERM: "xterm", ANTHROPIC_API_KEY: "k", OPENCODE_CONFIG: "x", HOME: "/Users/me" })
      expect(env).toEqual({ PATH: "/bin", TMPDIR: "/t", LANG: "C", TERM: "xterm", HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache") })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("the arm's window is written to the model's limits with automatic compaction on", () => {
    const config = instanceConfig({ model, plugins: [], keepTokens: 15_000, contextLimit: 128_000, outputLimit: 32_000 })
    expect(config.model).toBe("anthropic/claude-opus-5-5")
    expect(config.providers).toEqual({ anthropic: { models: { "claude-opus-5-5": { limit: { context: 128_000, input: 128_000, output: 32_000 } } } } })
    expect(config.compaction).toEqual({ auto: true, background: false, keep: { tokens: 15_000 } })
  })

  test("models parse with an optional variant", () => {
    expect(model).toEqual({ providerID: "anthropic", id: "claude-opus-5-5", variant: "low" })
    expect(parseModel("opencode/x")).toEqual({ providerID: "opencode", id: "x" })
    expect(() => parseModel("anthropic/claude#")).toThrow("model must be")
  })
})

describe("credentials", () => {
  const now = 1_000_000_000
  test("OAuth credentials are copied without their refresh token", () => {
    const entry = { integrationID: "anthropic", active: true, value: { type: "oauth", access: "a", refresh: "r", expires: now + 3 * 3_600_000 } }
    expect(accessOnly([entry], "anthropic", now)).toEqual({ ...entry, value: { ...entry.value, refresh: "" } })
  })

  test("keys pass through; near-expiry or missing credentials fail", () => {
    const key = { integrationID: "anthropic", active: true, value: { type: "key" } }
    expect(accessOnly([key], "anthropic", now)).toBe(key)
    expect(() => accessOnly([{ ...key, value: { type: "oauth", expires: now + 60_000 } }], "anthropic", now)).toThrow("expires within 120 minutes")
  expect(accessOnly([{ ...key, value: { type: "oauth", expires: now + 20 * 60_000 } }], "anthropic", now, 15 * 60_000).value.refresh).toBe("")
    expect(() => accessOnly([{ ...key, active: false }], "anthropic", now)).toThrow("no active credential for anthropic")
  })
})
