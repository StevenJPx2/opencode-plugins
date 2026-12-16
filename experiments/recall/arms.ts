// One run: one context-limit arm on one transcript, in its own isolated OpenCode.
//
// Imported history makes no model calls, so OpenCode never sees it grow. The
// run therefore replays the transcript in stages: it imports the history up to
// the point where the context would cross OpenCode's automatic-compaction
// threshold for the arm's window, lets OpenCode compact, and carries that
// compaction into the next stage's import, exactly as a live session that grew
// to that size would hold it. The probe follows the last stage.
import { Instance } from "./opencode.ts"
import type { ModelRef } from "./opencode.ts"
import { parseAnswers, scoreItem, summaryMentions } from "./score.ts"
import type { ItemScore } from "./score.ts"
import { buildProbe, estimateTokens, random } from "./transcripts.ts"
import type { Transcript } from "./transcripts.ts"

export interface Arm {
  readonly id: string
  readonly label: string
  /** Written to the model's `limit.context` and `limit.input`. */
  readonly contextLimit: number
}

export const ARMS: readonly Arm[] = [
  { id: "1m", label: "1M window (model maximum)", contextLimit: 1_000_000 },
  { id: "300k", label: "300k window", contextLimit: 300_000 },
  { id: "128k", label: "128k window", contextLimit: 128_000 },
  { id: "64k", label: "64k window", contextLimit: 64_000 },
]

/** OpenCode's default automatic-compaction buffer is 15% of the window, at least 16k tokens. */
export const autoThreshold = (window: number) => window - Math.max(Math.ceil(window * 0.15), 16_000)

/** Estimated tokens of the system prompt, tool schemas and compaction instructions in every request. */
export const REQUEST_OVERHEAD = 3_000

export interface Settings {
  readonly scratch: string
  readonly model: ModelRef
  readonly keepTokens: number
  readonly outputLimit: number
  readonly turnTimeoutMs: number
  readonly seed: number
  readonly credential: string
  /** Plugins every arm loads, such as the auth adapter an OAuth credential needs. */
  readonly plugins: readonly string[]
  /** Stop a run once its input tokens (fresh, cache read and cache write) would pass this. */
  readonly maxInputTokens: number
}

export interface Usage { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; cost: number }

export const emptyUsage = (): Usage => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })
export const inputTokens = (usage: Usage) => usage.input + usage.cacheRead + usage.cacheWrite

export interface CompactionRecord {
  /** Transcript messages before this compaction. */
  readonly at: number
  readonly reason: string
  /** Age, in messages before the probe, of the oldest message kept verbatim beside the summary; null when none was. */
  readonly keptFromAge: number | null
  /** Estimated tokens of the context this compaction summarized. */
  readonly estimatedInput: number
  readonly usage: Usage
  readonly wallMs: number
  readonly summary: string
  /** Facts said before this compaction that its summary states, and corrections whose old value it states instead. */
  readonly factsPresent: readonly string[]
  readonly factsStale: readonly string[]
  readonly factsEligible: number
}

export interface RunRecord {
  readonly arm: string
  readonly transcript: number
  readonly status: "ok" | "error"
  readonly reason?: string
  readonly scores: readonly ItemScore[]
  readonly reply?: string
  /** Tool calls the model made while answering the probe, by tool name. */
  readonly probeTools: Readonly<Record<string, number>>
  readonly usage: Usage
  readonly wallMs: number
  readonly contextLimit: number
  readonly threshold: number
  readonly compactions: readonly CompactionRecord[]
  /** Estimated and reported input tokens of the probe request, to calibrate the estimate. */
  readonly probe?: { readonly estimatedInput: number; readonly usage: Usage }
  /** Age of the oldest message kept verbatim at the probe; null when nothing was compacted. */
  readonly verbatimFromAge: number | null
  /** Catalog prices the run's model reported, per million tokens. */
  readonly pricing?: Pricing | null
}

/** Loosely typed view of the session messages the API returns. */
export interface ApiMessage {
  id: string
  type: string
  text?: string
  status?: string
  reason?: string
  outcome?: string
  summary?: string
  error?: { message?: string }
  metadata?: { keepID?: string }
  content?: Array<{ type: string; text?: string; name?: string }>
  cost?: number
  tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
}

export const failedRun = (arm: Arm, transcript: Transcript, reason: string, partial: Partial<RunRecord> = {}): RunRecord => ({
  arm: arm.id, transcript: transcript.index, status: "error", reason, scores: [], probeTools: {}, usage: emptyUsage(), wallMs: 0,
  contextLimit: arm.contextLimit, threshold: autoThreshold(arm.contextLimit), compactions: [], verbatimFromAge: null, ...partial,
})

const IMPORTED = /^msg_0000([0-9a-f]{8})/

export function importedID(index: number, tag: string): string {
  return `msg_0000${index.toString(16).padStart(8, "0")}${tag}`
}

/** Transcript index of an imported message ID, or null for a message the run added. */
export function importedIndex(id: string | undefined): number | null {
  const match = id ? IMPORTED.exec(id) : null
  return match ? Number.parseInt(match[1]!, 16) : null
}

export interface Checkpoint {
  readonly at: number
  readonly summary: string
  readonly reason: string
  /** Transcript index of the oldest message kept verbatim beside the summary; null when none was. */
  readonly keepIndex: number | null
}

/**
 * The transcript's first `end` messages as OpenCode's session import format,
 * with each earlier compaction placed where it ran. IDs sort in transcript
 * order and before anything the run adds.
 */
export function importMessages(transcript: Transcript, end: number, checkpoints: readonly Checkpoint[], model: ModelRef, tag: string, start: number) {
  const byPosition = new Map(checkpoints.map(checkpoint => [checkpoint.at, checkpoint]))
  const out: object[] = []
  transcript.messages.slice(0, end).forEach((message, index) => {
    const id = importedID(index, tag)
    const created = start + index * 30_000
    out.push(message.role === "user"
      ? { id, type: "user", text: message.text, time: { created } }
      : { id, type: "assistant", agent: "build", model, content: [{ type: "text", text: message.text }], finish: "stop", time: { created, completed: created + 1_000 } })
    const checkpoint = byPosition.get(index + 1)
    if (checkpoint) {
      const metadata = checkpoint.keepIndex === null ? {} : { metadata: { keepID: importedID(checkpoint.keepIndex, tag) } }
      out.push({ id: `${id}z`, type: "compaction", status: "completed", reason: checkpoint.reason, summary: checkpoint.summary, model, time: { created: created + 2_000 }, ...metadata })
    }
  })
  return out
}

const sumTokens = (transcript: Transcript, from: number, to: number) =>
  transcript.messages.slice(from, to).reduce((total, message) => total + estimateTokens(message.text), 0)

export interface StagePlan {
  /** Messages to import for this stage. */
  readonly end: number
  /** Whether this stage ends in a compaction; otherwise the probe follows it. */
  readonly compact: boolean
  /** Estimated tokens of the context at the end of the stage. */
  readonly estimated: number
}

/**
 * The next stage: whole exchanges are added while the context stays within
 * the threshold. The stage compacts when the next exchange, or the probe,
 * would cross it.
 */
export function planStage(transcript: Transcript, cursor: number, keptFrom: number, summaryTokens: number, threshold: number, probeTokens: number): StagePlan {
  const total = transcript.messages.length
  let estimated = REQUEST_OVERHEAD + summaryTokens + sumTokens(transcript, keptFrom, cursor)
  let end = cursor
  while (end < total) {
    const pair = sumTokens(transcript, end, end + 2)
    if (estimated + pair > threshold) break
    estimated += pair
    end += 2
  }
  if (end === total && estimated + probeTokens <= threshold) return { end, compact: false, estimated }
  if (end === cursor) throw new Error(`no room: summary and kept messages already fill the ${threshold}-token threshold`)
  return { end, compact: true, estimated }
}

export interface Pricing { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number }

/** USD estimate from catalog prices per million tokens; reasoning is billed as output. */
export const estimateCost = (usage: Usage, price: Pricing) =>
  (usage.input * price.input + (usage.output + usage.reasoning) * price.output + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.cacheWrite) / 1_000_000

interface CatalogModel { providerID: string; id: string; limit?: { context?: number; input?: number }; cost?: Array<{ input: number; output: number; cache?: { read: number; write: number } }> }

/** The arm's window as OpenCode resolved it; a model missing from the catalog or an unapplied limit fails the run. */
const CATALOG_POLLS = 30
const CATALOG_POLL_MS = 2_000

/** The catalog fills in shortly after a credential is imported, so it is polled a bounded number of times. */
async function catalogEntry(instance: Instance, model: ModelRef): Promise<CatalogModel> {
  for (let poll = 0; poll < CATALOG_POLLS; poll++) {
    const models = await instance.api<CatalogModel[]>("GET", `/api/model?location[directory]=${encodeURIComponent(instance.work)}`)
    const entry = models.find(candidate => candidate.providerID === model.providerID && candidate.id === model.id)
    if (entry) return entry
    await Bun.sleep(CATALOG_POLL_MS)
  }
  throw new Error(`${model.providerID}/${model.id} is not in the isolated catalog after ${(CATALOG_POLLS * CATALOG_POLL_MS) / 1000} s (is its credential active?)`)
}

export async function resolvedModel(instance: Instance, model: ModelRef, arm: Arm): Promise<{ contextLimit: number; pricing: Pricing | null }> {
  const entry = await catalogEntry(instance, model)
  const window = Math.min(entry.limit?.input ?? Infinity, entry.limit?.context ?? Infinity)
  if (window !== arm.contextLimit) throw new Error(`configured window ${arm.contextLimit} not applied: OpenCode reports ${JSON.stringify(entry.limit)}`)
  const cost = entry.cost?.[0]
  return { contextLimit: window, pricing: cost ? { input: cost.input, output: cost.output, cacheRead: cost.cache?.read ?? 0, cacheWrite: cost.cache?.write ?? 0 } : null }
}

export async function runArm(arm: Arm, transcript: Transcript, settings: Settings): Promise<RunRecord> {
  const instance = new Instance({ scratch: settings.scratch, model: settings.model, plugins: settings.plugins, keepTokens: settings.keepTokens, contextLimit: arm.contextLimit, outputLimit: settings.outputLimit, turnTimeoutMs: settings.turnTimeoutMs })
  const progress: Progress = { compactions: [], usage: emptyUsage(), started: 0 }
  try {
    instance.start(settings.credential)
    const { pricing } = await resolvedModel(instance, settings.model, arm)
    return { ...(await conduct(instance, arm, transcript, settings, progress)), pricing }
  } catch (error) {
    const wallMs = progress.started ? Math.round(performance.now() - progress.started) : 0
    return failedRun(arm, transcript, error instanceof Error ? error.message : String(error), { compactions: progress.compactions, usage: progress.usage, wallMs })
  } finally {
    const problem = await instance.dispose()
    if (problem) throw new Error(problem)
  }
}

interface Progress { compactions: CompactionRecord[]; usage: Usage; started: number }

function addInto(total: Usage, usage: Usage): void {
  for (const key of Object.keys(total) as Array<keyof Usage>) total[key] += usage[key]
}

function checkBudget(progress: Progress, next: number, settings: Settings): void {
  const projected = inputTokens(progress.usage) + next
  if (projected > settings.maxInputTokens) throw new Error(`budget: ${projected} input tokens would pass --max-input-tokens ${settings.maxInputTokens}`)
}

async function conduct(instance: Instance, arm: Arm, transcript: Transcript, settings: Settings, progress: Progress): Promise<RunRecord> {
  const threshold = autoThreshold(arm.contextLimit)
  const probe = buildProbe(transcript, settings.seed)
  const probeTokens = estimateTokens(probe.text)
  const checkpoints: Checkpoint[] = []
  let cursor = 0
  let keptFrom = 0
  progress.started = performance.now()
  for (let stage = 0; stage <= transcript.messages.length; stage++) {
    const summaryTokens = checkpoints.length ? estimateTokens(checkpoints.at(-1)!.summary) : 0
    const plan = planStage(transcript, cursor, keptFrom, summaryTokens, threshold, probeTokens)
    checkBudget(progress, plan.estimated + (plan.compact ? 0 : probeTokens), settings)
    const sessionID = await importStage(instance, transcript, plan.end, checkpoints, settings, stage)
    if (!plan.compact) return probeStage(instance, arm, transcript, settings, progress, { sessionID, probe, estimated: plan.estimated + probeTokens, threshold })
    const { record, keepIndex } = await compactStage(instance, transcript, sessionID, plan)
    progress.compactions.push(record)
    addInto(progress.usage, record.usage)
    checkpoints.push({ at: plan.end, summary: record.summary, reason: record.reason, keepIndex })
    keptFrom = keepIndex ?? plan.end
    cursor = plan.end
    checkBudget(progress, 0, settings)
  }
  throw new Error("stage loop did not reach the probe")
}

/** Per-stage ID tag; every stage gets fresh IDs so no import collides with an earlier one. */
function stageTag(settings: Settings, transcript: Transcript, stage: number): string {
  const next = random(settings.seed * 104_729 + transcript.index * 1_009 + stage)
  return Array.from({ length: 14 }, () => "abcdefghijkmnopqrstuvwxyz"[Math.floor(next() * 25)]).join("")
}

export async function importStage(instance: Instance, transcript: Transcript, end: number, checkpoints: readonly Checkpoint[], settings: Settings, stage: number): Promise<string> {
  const location = { directory: instance.work }
  const model = settings.model
  const seed = await instance.api<{ id: string; projectID: string }>("POST", "/api/session", { title: "seed", model, location })
  const next = random(settings.seed * 31 + transcript.index * 7_877 + stage)
  const sessionID = `ses_${seed.id.slice(4, 16)}${Array.from({ length: 14 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz"[Math.floor(next() * 47)]).join("")}`
  await instance.api("DELETE", `/api/session/${seed.id}`)
  const start = Date.now() - (transcript.messages.length + 10) * 30_000
  const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const info = { id: sessionID, projectID: seed.projectID, model, cost: 0, tokens: zero, time: { created: start, updated: start }, title: `recall ${transcript.scenario} stage ${stage}`, location }
  const messages = importMessages(transcript, end, checkpoints, model, stageTag(settings, transcript, stage), start)
  await instance.api("POST", "/api/experimental/session/import", { info, messages, location }, instance.turnTimeoutMs)
  return sessionID
}

const PAGE_SIZE = 200
const MAX_PAGES = 20

/** Every message of the session, oldest first, following cursors for at most MAX_PAGES pages. */
export async function listMessages(instance: Instance, sessionID: string): Promise<ApiMessage[]> {
  const messages: ApiMessage[] = []
  let query = `limit=${PAGE_SIZE}&order=asc`
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await instance.response<{ data: ApiMessage[]; cursor?: { next?: string | null } }>("GET", `/api/session/${sessionID}/message?${query}`)
    const batch = body?.data ?? []
    messages.push(...batch)
    if (batch.length < PAGE_SIZE || !body?.cursor?.next) return messages
    query = `limit=${PAGE_SIZE}&cursor=${encodeURIComponent(body.cursor.next)}`
  }
  throw new Error(`session ${sessionID} has more than ${PAGE_SIZE * MAX_PAGES} messages`)
}

/** Blocks until the session is idle; past the turn timeout it interrupts the session and throws. */
export async function waitIdle(instance: Instance, sessionID: string): Promise<void> {
  try {
    await instance.api("POST", `/api/experimental/session/${sessionID}/wait`, {}, instance.turnTimeoutMs)
  } catch (error) {
    try { await instance.api("POST", `/api/session/${sessionID}/interrupt`, {}, 30_000) } catch { /* the run is torn down next */ }
    throw error
  }
}

/** The newest idle marker's failure, or the newest assistant message's error, if the last turn failed. */
export function turnFailure(newestFirst: readonly ApiMessage[]): string | null {
  const idle = newestFirst.find(message => message.type === "idle")
  if (idle?.outcome === "failed") return idle.error?.message ?? "turn failed"
  const assistant = newestFirst.find(message => message.type === "assistant")
  if (assistant?.error) return assistant.error.message ?? "assistant error"
  return null
}

export async function failureCheck(instance: Instance, sessionID: string, step: string): Promise<void> {
  const newest = await instance.api<ApiMessage[]>("GET", `/api/session/${sessionID}/message?limit=10&order=desc`)
  const failure = turnFailure(newest)
  if (failure) throw new Error(`${step} failed: ${failure}`)
}

export function usageOf(messages: readonly ApiMessage[]): Usage {
  const usage = emptyUsage()
  for (const message of messages) {
    if (importedIndex(message.id) !== null || !message.tokens) continue
    usage.input += message.tokens.input
    usage.output += message.tokens.output
    usage.reasoning += message.tokens.reasoning
    usage.cacheRead += message.tokens.cache.read
    usage.cacheWrite += message.tokens.cache.write
    usage.cost += message.cost ?? 0
  }
  return usage
}

export function factPresence(transcript: Transcript, at: number, summary: string): Pick<CompactionRecord, "factsPresent" | "factsStale" | "factsEligible"> {
  const eligible = transcript.planted.filter(planted => planted.index < at)
  const checks = eligible.map(planted => ({ id: planted.item.id, ...summaryMentions(planted.item, summary) }))
  return { factsPresent: checks.filter(check => check.present).map(check => check.id), factsStale: checks.filter(check => check.stale).map(check => check.id), factsEligible: eligible.length }
}

/** Reads the compaction this stage's session ran; anything but a completed one fails the run. */
export function compactionRecord(transcript: Transcript, messages: readonly ApiMessage[], plan: StagePlan, wallMs: number): { record: CompactionRecord; keepIndex: number | null } {
  const ran = messages.filter(message => message.type === "compaction" && importedIndex(message.id) === null)
  const compaction = ran.at(-1)
  if (compaction?.status !== "completed") throw new Error(`compaction ${compaction?.status ?? "missing"}: ${compaction?.error?.message ?? ""}`)
  if (ran.length !== 1) throw new Error(`expected one compaction in the stage, found ${ran.length}`)
  const keepIndex = importedIndex(compaction.metadata?.keepID)
  const summary = compaction.summary ?? ""
  return {
    keepIndex,
    record: {
      at: plan.end, reason: compaction.reason ?? "manual", keptFromAge: keepIndex === null ? null : transcript.messages.length - keepIndex,
      estimatedInput: plan.estimated, usage: usageOf(messages), wallMs, summary, ...factPresence(transcript, plan.end, summary),
    },
  }
}

async function compactStage(instance: Instance, transcript: Transcript, sessionID: string, plan: StagePlan) {
  const started = performance.now()
  await instance.api("POST", `/api/session/${sessionID}/compact`, {})
  await waitIdle(instance, sessionID)
  await failureCheck(instance, sessionID, "compaction")
  const messages = await listMessages(instance, sessionID)
  const result = compactionRecord(transcript, messages, plan, Math.round(performance.now() - started))
  await instance.api("DELETE", `/api/session/${sessionID}`)
  return result
}

interface ProbeContext { readonly sessionID: string; readonly probe: ReturnType<typeof buildProbe>; readonly estimated: number; readonly threshold: number }

async function probeStage(instance: Instance, arm: Arm, transcript: Transcript, settings: Settings, progress: Progress, context: ProbeContext): Promise<RunRecord> {
  await instance.api("POST", `/api/session/${context.sessionID}/prompt`, { text: context.probe.text })
  await waitIdle(instance, context.sessionID)
  const wallMs = Math.round(performance.now() - progress.started)
  await failureCheck(instance, context.sessionID, "probe")
  const messages = await listMessages(instance, context.sessionID)
  return summarize(arm, transcript, messages, { ...context, priorCompactions: progress.compactions, priorUsage: progress.usage, wallMs })
}

function countTools(messages: readonly ApiMessage[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const message of messages) {
    for (const part of message.content ?? []) if (part.type === "tool" && part.name) counts[part.name] = (counts[part.name] ?? 0) + 1
  }
  return counts
}

function finalReply(turnMessages: readonly ApiMessage[]): string {
  const texts = turnMessages
    .filter(message => message.type === "assistant")
    .map(message => (message.content ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join(""))
    .filter(text => text.trim().length > 0)
  return texts.at(-1) ?? ""
}

export interface ProbeOutcome {
  readonly probe: ReturnType<typeof buildProbe>
  readonly estimated: number
  readonly threshold: number
  readonly priorCompactions: readonly CompactionRecord[]
  readonly priorUsage: Usage
  readonly wallMs: number
}

/** Scores the probe reply of the final stage and folds in the compactions that led to it. */
export function summarize(arm: Arm, transcript: Transcript, messages: readonly ApiMessage[], outcome: ProbeOutcome): RunRecord {
  const probeAt = messages.findIndex(message => message.type === "user" && message.text === outcome.probe.text)
  const base = { contextLimit: arm.contextLimit, threshold: outcome.threshold, wallMs: outcome.wallMs }
  if (probeAt < 0) return failedRun(arm, transcript, "probe message not found", { ...base, compactions: outcome.priorCompactions, usage: outcome.priorUsage })
  const turn = messages.slice(probeAt + 1)
  const probeUsage = usageOf(turn)
  // OpenCode compacts on its own when the probe crosses its threshold; such a compaction counts like the planned ones.
  const auto = turn.filter(message => message.type === "compaction").map((message): CompactionRecord => ({
    at: transcript.messages.length, reason: message.reason ?? "auto", keptFromAge: importedIndex(message.metadata?.keepID) === null ? null : transcript.messages.length - importedIndex(message.metadata?.keepID)!,
    estimatedInput: outcome.estimated, usage: usageOf([message]), wallMs: 0, summary: message.summary ?? "", ...factPresence(transcript, transcript.messages.length, message.summary ?? ""),
  }))
  const compactions = [...outcome.priorCompactions, ...auto]
  const usage = { ...outcome.priorUsage }
  addInto(usage, probeUsage)
  const final = compactions.at(-1)
  const verbatimFromAge = final ? final.keptFromAge ?? transcript.messages.length - final.at : null
  const reply = finalReply(turn)
  if (!reply.trim()) return failedRun(arm, transcript, "empty probe reply", { ...base, compactions, usage })
  const answers = parseAnswers(reply)
  const keyOf = new Map([...outcome.probe.keys].map(([key, item]) => [item.id, key]))
  const scores = transcript.planted.map((planted): ItemScore => {
    const answer = answers.get(keyOf.get(planted.item.id) ?? "")
    const summarized = final !== undefined && verbatimFromAge !== null && planted.age > verbatimFromAge
    return {
      id: planted.item.id, kind: planted.item.kind, bucket: planted.bucket, age: planted.age, ageTokens: planted.ageTokens,
      compactions: compactions.filter(compaction => compaction.at > planted.index).length,
      inSummary: summarized ? summaryMentions(planted.item, final.summary).present : null,
      answer: answer ?? null, ...scoreItem(planted.item, answer),
    }
  })
  return { ...base, arm: arm.id, transcript: transcript.index, status: "ok", scores, reply, probeTools: countTools(turn), usage, compactions, probe: { estimatedInput: outcome.estimated, usage: probeUsage }, verbatimFromAge }
}
