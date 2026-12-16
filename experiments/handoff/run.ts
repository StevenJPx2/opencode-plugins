// Handoff experiment: one context boundary, native compaction against the handoff plugin.
// bun experiments/handoff/run.ts --help
//
// Each run imports one synthetic transcript that fills most of a small window, compacts it once (OpenCode's summary,
// or the handoff plugin's archive and note), then asks one question per planted fact. The handoff arm can only recover
// facts outside the kept recent messages through ask_previous.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import type { ApiMessage, Arm, RunRecord, Settings } from "../recall/arms.ts"
import { autoThreshold, compactionRecord, estimateCost, failureCheck, importStage, inputTokens, listMessages, REQUEST_OVERHEAD, resolvedModel, summarize, waitIdle } from "../recall/arms.ts"
import { exportCredential, Instance, modelName, parseModel } from "../recall/opencode.ts"
import { buildProbe, buildTranscript, estimateTokens } from "../recall/transcripts.ts"
import type { Transcript } from "../recall/transcripts.ts"

const HANDOFF_PLUGIN = resolve(import.meta.dir, "../../packages/handoff")
const DEFAULT_AUTH_PLUGIN = "@ex-machina/opencode-anthropic-auth@2.0.0-next.6"
const SIDES = ["native", "handoff"] as const
type Side = (typeof SIDES)[number]

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "anthropic/claude-opus-5-5#low" },
    sides: { type: "string", default: SIDES.join(",") },
    transcripts: { type: "string", default: "1" },
    window: { type: "string", default: "128000" },
    "keep-tokens": { type: "string", default: "4000" },
    "turn-timeout": { type: "string", default: "900" },
    "auth-plugin": { type: "string", default: DEFAULT_AUTH_PLUGIN },
    out: { type: "string", default: join(import.meta.dir, "results") },
    help: { type: "boolean", default: false },
  },
})

if (values.help) {
  console.log("Usage: bun experiments/handoff/run.ts [--model p/m#v] [--sides native,handoff] [--transcripts 1|2] [--window 128000] [--keep-tokens 4000] [--turn-timeout 900] [--auth-plugin spec|none] [--out dir]")
  process.exit(0)
}

const model = parseModel(values.model)
const sides = values.sides.split(",").map((side) => side.trim()) as Side[]
const window = Number(values.window)
const keepTokens = Number(values["keep-tokens"])
const threshold = autoThreshold(window)
const authPlugins = values["auth-plugin"] === "none" ? [] : [values["auth-plugin"]]

interface SessionTotals { cost: number; tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } }

interface HandoffRun extends RunRecord {
  readonly side: Side
  /** The session's own totals, which include ctx.session.generate calls that leave no message. */
  readonly session?: SessionTotals
  readonly handoffNote?: boolean
  readonly toolErrors: readonly string[]
}

/** A transcript sized so the whole of it, with the probe, sits just under the window's compaction threshold. */
function transcriptFor(index: number): Transcript {
  const draft = buildTranscript(index, 1, threshold - REQUEST_OVERHEAD - 4_000)
  const probeTokens = estimateTokens(buildProbe(draft, 1).text)
  return buildTranscript(index, 1, threshold - REQUEST_OVERHEAD - probeTokens - 4_000)
}

function toolErrors(messages: readonly ApiMessage[]): string[] {
  return messages.flatMap((message) =>
    ((message.content ?? []) as Array<{ type: string; name?: string; state?: { status?: string; error?: unknown }; status?: string; error?: unknown }>)
      .filter((part) => part.type === "tool" && (part.state?.status === "error" || part.status === "error" || part.error !== undefined || part.state?.error !== undefined))
      .map((part) => `${part.name}: ${JSON.stringify(part.state?.error ?? part.error).slice(0, 400)}`),
  )
}

async function runSide(side: Side, transcript: Transcript, settings: Settings): Promise<HandoffRun> {
  const arm: Arm = { id: side, label: side, contextLimit: window }
  const plugins = side === "handoff" ? [...settings.plugins, HANDOFF_PLUGIN] : settings.plugins
  const instance = new Instance({ scratch: settings.scratch, model, plugins, keepTokens, contextLimit: window, outputLimit: settings.outputLimit, turnTimeoutMs: settings.turnTimeoutMs })
  const started = performance.now()
  try {
    instance.start(settings.credential)
    const { pricing } = await resolvedModel(instance, model, arm)
    const end = transcript.messages.length
    const plan = { end, compact: true, estimated: REQUEST_OVERHEAD + transcript.tokens }
    const sessionID = await importStage(instance, transcript, end, [], settings, 0)

    const compactStarted = performance.now()
    await instance.api("POST", `/api/session/${sessionID}/compact`, {})
    await waitIdle(instance, sessionID)
    await failureCheck(instance, sessionID, "compaction")
    const afterCompaction = await listMessages(instance, sessionID)
    const { record } = compactionRecord(transcript, afterCompaction, plan, Math.round(performance.now() - compactStarted))

    const probe = buildProbe(transcript, settings.seed)
    await instance.api("POST", `/api/session/${sessionID}/prompt`, { text: probe.text })
    await waitIdle(instance, sessionID)
    await failureCheck(instance, sessionID, "probe")
    const messages = await listMessages(instance, sessionID)
    const run = summarize(arm, transcript, messages, {
      probe, estimated: estimateTokens(probe.text), threshold, priorCompactions: [record], priorUsage: record.usage, wallMs: Math.round(performance.now() - started),
    })
    const session = await instance.api<SessionTotals>("GET", `/api/session/${sessionID}`)
    return { ...run, side, pricing, session: { cost: session.cost, tokens: session.tokens }, handoffNote: record.summary.startsWith("## Context handoff"), toolErrors: toolErrors(messages) }
  } catch (error) {
    return { side, arm: side, transcript: transcript.index, status: "error", reason: error instanceof Error ? error.message : String(error), scores: [], probeTools: {}, usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, wallMs: Math.round(performance.now() - started), contextLimit: window, threshold, compactions: [], verbatimFromAge: null, toolErrors: [] }
  } finally {
    await instance.dispose()
  }
}

const money = (value: number) => `$${value.toFixed(2)}`

function report(runs: readonly HandoffRun[]): string {
  const lines = [
    "# Handoff experiment results",
    "",
    `- Date: ${new Date().toISOString().slice(0, 10)}; model \`${modelName(model)}\`; window ${window.toLocaleString("en-US")}; keep.tokens ${keepTokens.toLocaleString("en-US")}`,
    "- One compaction per run, then one question per planted fact.",
    "",
    "| Side | Transcript | Status | Correct | Correct outside the kept tail | Handoff note | ask_previous calls | Compaction cost | Session cost | Wall s |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const run of runs) {
    const outside = run.scores.filter((score) => run.verbatimFromAge !== null && score.age > run.verbatimFromAge)
    const compaction = run.compactions[0]
    const compactionCost = compaction && run.pricing ? money(estimateCost(compaction.usage, run.pricing)) : "–"
    lines.push(
      `| ${run.side} | ${run.transcript + 1} | ${run.status === "ok" ? "ok" : `error: ${run.reason?.slice(0, 120)}`} | ${run.scores.filter((score) => score.correct).length}/${run.scores.length} | ${outside.filter((score) => score.correct).length}/${outside.length} | ${run.handoffNote ? "yes" : "no"} | ${run.probeTools.ask_previous ?? 0} | ${compactionCost} | ${run.session ? money(run.session.cost) : "–"} | ${(run.wallMs / 1000).toFixed(0)} |`,
    )
  }
  const errors = runs.flatMap((run) => run.toolErrors.map((error) => `- ${run.side} t${run.transcript + 1}: ${error}`))
  if (errors.length > 0) lines.push("", "Tool errors:", "", ...errors)
  return `${lines.join("\n")}\n`
}

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "handoff-"))
const { credential } = exportCredential(model.providerID)
const settings: Settings = { scratch, model, keepTokens, outputLimit: 16_000, turnTimeoutMs: Number(values["turn-timeout"]) * 1_000, seed: 1, credential, plugins: authPlugins, maxInputTokens: 2_000_000 }
const out = resolve(values.out)
const runs: HandoffRun[] = []

try {
  for (let index = 0; index < Number(values.transcripts); index++) {
    const transcript = transcriptFor(index)
    console.log(`transcript ${index + 1}: ${transcript.messages.length} messages, ≈${transcript.tokens.toLocaleString("en-US")} tokens; threshold ${threshold.toLocaleString("en-US")}`)
    for (const side of sides) {
      console.log(`start ${side}`)
      const run = await runSide(side, transcript, settings)
      runs.push(run)
      console.log(`${side}: ${run.status === "ok" ? `${run.scores.filter((score) => score.correct).length}/${run.scores.length} correct, tools ${JSON.stringify(run.probeTools)}, input ${inputTokens(run.usage)}, session cost ${run.session?.cost}` : run.reason}`)
      mkdirSync(out, { recursive: true })
      writeFileSync(join(out, "runs.json"), `${JSON.stringify(runs, null, 2)}\n`)
      writeFileSync(join(out, "results.md"), report(runs))
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
console.log(`results: ${join(out, "results.md")}`)
