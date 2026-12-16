// Live handoff experiment: one real session grown prompt by prompt until it crosses the context limit many times.
// bun experiments/handoff/live.ts --help
//
// Unlike run.ts, nothing is imported and every compaction is OpenCode's own automatic one, with the compaction settings
// of the user's config (background compaction, a percentage buffer). Each user message of a synthetic transcript is
// sent as a prompt, with a request for a one-word reply to keep the run cheap; the probe follows the last one.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import type { ApiMessage, Arm, Pricing } from "../recall/arms.ts"
import { failureCheck, listMessages, resolvedModel, usageOf, waitIdle } from "../recall/arms.ts"
import { exportCredential, Instance, modelName, parseModel } from "../recall/opencode.ts"
import { parseAnswers, scoreItem } from "../recall/score.ts"
import type { ItemScore } from "../recall/score.ts"
import { buildProbe, buildTranscript } from "../recall/transcripts.ts"
import type { Transcript } from "../recall/transcripts.ts"

const HANDOFF_PLUGIN = resolve(import.meta.dir, "../../packages/handoff")
const DEFAULT_AUTH_PLUGIN = "@ex-machina/opencode-anthropic-auth@2.0.0-next.6"
const SIDES = ["native", "handoff"] as const
type Side = (typeof SIDES)[number]
const NOTE = "## Context handoff"
const REPLY_HINT = "\n\n(Reply with only the word: ok)"

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "anthropic/claude-opus-5-5#low" },
    sides: { type: "string", default: SIDES.join(",") },
    transcript: { type: "string", default: "1" },
    "target-tokens": { type: "string", default: "300000" },
    window: { type: "string", default: "128000" },
    buffer: { type: "string", default: "65%" },
    background: { type: "string", default: "true" },
    "keep-tokens": { type: "string", default: "15000" },
    "turn-timeout": { type: "string", default: "600" },
    "auth-plugin": { type: "string", default: DEFAULT_AUTH_PLUGIN },
    out: { type: "string", default: join(import.meta.dir, "results-live") },
    help: { type: "boolean", default: false },
  },
})

if (values.help) {
  console.log("Usage: bun experiments/handoff/live.ts [--sides native,handoff] [--transcript 1|2] [--target-tokens 300000] [--window 128000] [--buffer 65%] [--background true|false] [--keep-tokens 15000] [--out dir]")
  process.exit(0)
}

const model = parseModel(values.model)
const sides = values.sides.split(",").map((side) => side.trim()) as Side[]
const window = Number(values.window)
const keepTokens = Number(values["keep-tokens"])
const compaction = { background: values.background === "true", buffer: values.buffer }

interface Totals { cost: number; tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } }

interface CompactionSeen { readonly status?: string; readonly reason?: string; readonly handoff: boolean; readonly kept: boolean; readonly summaryChars: number; readonly error?: string }

interface LiveRun {
  readonly side: Side
  readonly status: "ok" | "error"
  readonly reason?: string
  readonly prompts: number
  readonly compactions: readonly CompactionSeen[]
  readonly scores: readonly ItemScore[]
  readonly reply?: string
  /** Tool calls by name: while the transcript was replayed, and while answering the probe. */
  readonly toolsBefore: Readonly<Record<string, number>>
  readonly toolsProbe: Readonly<Record<string, number>>
  readonly toolErrors: readonly string[]
  /** The probe turn's tool calls as the API returns them, clipped. */
  readonly probeCalls: readonly string[]
  /** The newest compaction's summary or handoff note. */
  readonly lastSummary?: string
  /** What the model's context held just before the probe: message types, and which planted facts it states word for word. */
  readonly context?: { readonly types: readonly string[]; readonly factsVisible: readonly string[]; readonly chars: number }
  /** Session message types in order, with the index of each compaction's kept message, to see where checkpoints landed. */
  readonly timeline?: readonly string[]
  /** The session's own totals, which include ctx.session.generate calls that leave no message. */
  readonly session?: Totals
  readonly messageCost: number
  readonly pricing?: Pricing | null
  readonly wallMs: number
}

function countTools(messages: readonly ApiMessage[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const message of messages) for (const part of message.content ?? []) if (part.type === "tool" && part.name) counts[part.name] = (counts[part.name] ?? 0) + 1
  return counts
}

function toolErrors(messages: readonly ApiMessage[]): string[] {
  return messages.flatMap((message) =>
    ((message.content ?? []) as Array<{ type: string; name?: string; state?: { status?: string; error?: unknown }; error?: unknown }>)
      .filter((part) => part.type === "tool" && (part.state?.status === "error" || part.error !== undefined || part.state?.error !== undefined))
      .map((part) => `${part.name}: ${JSON.stringify(part.state?.error ?? part.error).slice(0, 300)}`),
  )
}

const lastReply = (messages: readonly ApiMessage[]) =>
  messages
    .filter((message) => message.type === "assistant")
    .map((message) => (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join(""))
    .filter((text) => text.trim() !== "")
    .at(-1) ?? ""

async function runSide(side: Side, transcript: Transcript, credential: string, scratch: string): Promise<LiveRun> {
  const arm: Arm = { id: side, label: side, contextLimit: window }
  const plugins = [...(values["auth-plugin"] === "none" ? [] : [values["auth-plugin"]]), ...(side === "handoff" ? [HANDOFF_PLUGIN] : [])]
  const instance = new Instance({ scratch, model, plugins, keepTokens, contextLimit: window, outputLimit: 16_000, turnTimeoutMs: Number(values["turn-timeout"]) * 1_000, compaction })
  const started = performance.now()
  let prompts = 0
  try {
    instance.start(credential)
    const { pricing } = await resolvedModel(instance, model, arm)
    const session = await instance.api<{ id: string }>("POST", "/api/session", { title: `live ${side}`, model, location: { directory: instance.work } })
    const users = transcript.messages.filter((message) => message.role === "user")

    for (const message of users) {
      await instance.api("POST", `/api/session/${session.id}/prompt`, { text: message.text + REPLY_HINT })
      await waitIdle(instance, session.id)
      await failureCheck(instance, session.id, `prompt ${prompts + 1}`)
      prompts++
      if (prompts % 10 === 0) console.log(`  ${side}: ${prompts}/${users.length} prompts`)
    }

    const beforeProbe = await listMessages(instance, session.id)
    const contextMessages = await instance.api<ApiMessage[]>("GET", `/api/session/${session.id}/context`)
    const contextText = JSON.stringify(contextMessages)
    const factsVisible = transcript.planted
      .filter((planted) => contextText.includes(JSON.stringify(transcript.messages[planted.index]!.text.slice(-60)).slice(1, -1)))
      .map((planted) => planted.item.id)
    const ids = beforeProbe.map((message) => message.id)
    const timeline = beforeProbe.map((message, index) =>
      message.type === "compaction" ? `${index}:compaction(${message.status},keep=${ids.indexOf(message.metadata?.keepID ?? "")})` : `${index}:${message.type}`)
    const probe = buildProbe(transcript, 1)
    await instance.api("POST", `/api/session/${session.id}/prompt`, { text: probe.text })
    await waitIdle(instance, session.id)
    await failureCheck(instance, session.id, "probe")
    const messages = await listMessages(instance, session.id)
    const turn = messages.slice(beforeProbe.length)
    const reply = lastReply(turn)
    const answers = parseAnswers(reply)
    const keyOf = new Map([...probe.keys].map(([key, item]) => [item.id, key]))
    const compactions = messages.filter((message) => message.type === "compaction").map((message): CompactionSeen => ({
      status: message.status, reason: message.reason, handoff: (message.summary ?? "").startsWith(NOTE), kept: message.metadata?.keepID !== undefined,
      summaryChars: (message.summary ?? "").length, error: message.error?.message,
    }))
    const scores = transcript.planted.map((planted): ItemScore => {
      const answer = answers.get(keyOf.get(planted.item.id) ?? "")
      return {
        id: planted.item.id, kind: planted.item.kind, bucket: planted.bucket, age: planted.age, ageTokens: planted.ageTokens,
        compactions: 0, inSummary: null, answer: answer ?? null, ...scoreItem(planted.item, answer),
      }
    })
    const totals = await instance.api<Totals>("GET", `/api/session/${session.id}`)
    return {
      side, status: "ok", prompts, compactions, scores, reply, toolsBefore: countTools(beforeProbe), toolsProbe: countTools(turn), toolErrors: toolErrors(messages),
      probeCalls: turn.flatMap((message) => (message.content ?? []).filter((part) => part.type === "tool").map((part) => JSON.stringify(part).slice(0, 3_000))),
      lastSummary: messages.filter((message) => message.type === "compaction").at(-1)?.summary,
      context: { types: contextMessages.map((message) => message.type), factsVisible, chars: contextText.length }, timeline,
      session: { cost: totals.cost, tokens: totals.tokens }, messageCost: usageOf(messages).cost, pricing, wallMs: Math.round(performance.now() - started),
    }
  } catch (error) {
    return { side, status: "error", reason: error instanceof Error ? error.message : String(error), prompts, compactions: [], scores: [], toolsBefore: {}, toolsProbe: {}, toolErrors: [], probeCalls: [], messageCost: 0, wallMs: Math.round(performance.now() - started) }
  } finally {
    await instance.dispose()
  }
}

const fraction = (hits: number, total: number) => `${hits}/${total}`

function report(transcript: Transcript, runs: readonly LiveRun[]): string {
  const kinds = ["exact", "constraint", "correction", "rejected"] as const
  const lines = [
    "# Live handoff experiment results",
    "",
    `- Date: ${new Date().toISOString().slice(0, 10)}; model \`${modelName(model)}\`; window ${window.toLocaleString("en-US")}; compaction \`${JSON.stringify({ ...compaction, keep: { tokens: keepTokens } })}\``,
    `- Transcript ${transcript.index + 1} (${transcript.scenario}): ${transcript.messages.filter((message) => message.role === "user").length} prompts, ≈${transcript.tokens.toLocaleString("en-US")} estimated tokens; 24 planted facts`,
    "",
    "| Side | Status | Compactions (handoff notes, kept tails) | Correct | Exact | Constraint | Correction | Rejected | Stale | ask_previous (replay, probe) | Session cost | Wall min |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const run of runs) {
    const byKind = kinds.map((kind) => {
      const of = run.scores.filter((score) => score.kind === kind)
      return fraction(of.filter((score) => score.correct).length, of.length)
    })
    const completed = run.compactions.filter((compaction) => compaction.status === "completed")
    lines.push(
      `| ${run.side} | ${run.status === "ok" ? "ok" : `error after ${run.prompts} prompts: ${run.reason?.slice(0, 160)}`} | ${completed.length} of ${run.compactions.length} (${completed.filter((c) => c.handoff).length}, ${completed.filter((c) => c.kept).length}) | ${fraction(run.scores.filter((score) => score.correct).length, run.scores.length)} | ${byKind.join(" | ")} | ${run.scores.filter((score) => score.stale).length} | ${run.toolsBefore.ask_previous ?? 0}, ${run.toolsProbe.ask_previous ?? 0} | ${run.session ? `$${run.session.cost.toFixed(2)}` : "–"} | ${(run.wallMs / 60_000).toFixed(1)} |`,
    )
  }
  lines.push("", "Correct answers by depth (share of the transcript between the fact and the probe):", "", `| Side | ${["start", "60%", "30%", "12%", "5%", "1%"].join(" | ")} |`, "| --- | --- | --- | --- | --- | --- | --- |")
  for (const run of runs) {
    lines.push(`| ${run.side} | ${["start", "60%", "30%", "12%", "5%", "1%"].map((bucket) => {
      const of = run.scores.filter((score) => score.bucket === bucket)
      return fraction(of.filter((score) => score.correct).length, of.length)
    }).join(" | ")} |`)
  }
  const wrong = runs.flatMap((run) => run.scores.filter((score) => !score.correct).map((score) => `- ${run.side} ${score.id}: ${JSON.stringify(score.answer)}${score.stale ? " (stale)" : ""}`))
  if (wrong.length > 0) lines.push("", "Wrong answers:", "", ...wrong)
  const errors = runs.flatMap((run) => run.toolErrors.map((error) => `- ${run.side}: ${error}`))
  if (errors.length > 0) lines.push("", "Tool errors:", "", ...errors)
  return `${lines.join("\n")}\n`
}

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "handoff-live-"))
const { credential } = exportCredential(model.providerID)
const transcript = buildTranscript(Number(values.transcript) - 1, 1, Number(values["target-tokens"]))
const out = resolve(values.out)
const runs: LiveRun[] = []
console.log(`transcript ${transcript.index + 1}: ${transcript.messages.length / 2} prompts, ≈${transcript.tokens.toLocaleString("en-US")} tokens`)

try {
  await Promise.all(sides.map(async (side) => {
    console.log(`start ${side}`)
    const run = await runSide(side, transcript, credential, scratch)
    runs.push(run)
    console.log(`${side}: ${run.status === "ok" ? `${run.scores.filter((score) => score.correct).length}/${run.scores.length} correct, ${run.compactions.length} compactions, before ${JSON.stringify(run.toolsBefore)}, probe ${JSON.stringify(run.toolsProbe)}, session $${run.session?.cost.toFixed(2)}` : run.reason}`)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, "runs.json"), `${JSON.stringify(runs, null, 2)}\n`)
    writeFileSync(join(out, "results.md"), report(transcript, runs))
  }))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log(`results: ${join(out, "results.md")}`)
