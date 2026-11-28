// Recall experiment across context limits: bun experiments/recall/run.ts --help
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { ARMS, estimateCost, inputTokens, runArm } from "./arms.ts"
import type { Arm, RunRecord, Settings } from "./arms.ts"
import { exportCredential, modelName, parseModel } from "./opencode.ts"
import { renderReport } from "./report.ts"
import type { ReportContext } from "./report.ts"
import { TRANSCRIPT_COUNT, buildTranscript } from "./transcripts.ts"
import type { Transcript } from "./transcripts.ts"


const MAX_CONSECUTIVE_ERRORS = 2

/** OpenCode needs this adapter to send requests with a Claude OAuth credential; without it Anthropic answers 429. */
const DEFAULT_AUTH_PLUGIN = "@ex-machina/opencode-anthropic-auth@2.0.0-next.6"

const HELP = `Usage: bun experiments/recall/run.ts [options]

  --model <provider/model#variant>  One model for every arm and summary (default anthropic/claude-opus-5-5#low)
  --arms <ids>                      Comma-separated arms (default ${ARMS.map(arm => arm.id).join(",")})
  --transcripts <n>                 Number of synthetic transcripts, 1 to ${TRANSCRIPT_COUNT} (default ${TRANSCRIPT_COUNT})
  --target-tokens <n>               Estimated tokens per transcript (default 800000)
  --seed <n>                        Transcript seed (default 1)
  --keep-tokens <n>                 Compaction keep.tokens (default 15000, OpenCode's default)
  --output-limit <n>                Model limit.output in every arm (default 32000)
  --turn-timeout <seconds>          Ceiling for one model turn or compaction (default 900)
  --max-input-tokens <n>            Stop a run before its input tokens pass this (default 3000000)
  --auth-plugin <spec|none>         Auth adapter plugin loaded in every arm (default ${DEFAULT_AUTH_PLUGIN})
  --parallel <1-4>                  Runs at once (default 1)
  --out <dir>                       Where results.md and runs.json go (default experiments/recall/results)
  --render-only                     Rewrite results.md from the runs.json in --out, without running anything
`


function options() {
  const { values } = parseArgs({
    options: {
      model: { type: "string", default: "anthropic/claude-opus-5-5#low" },
      arms: { type: "string", default: ARMS.map(arm => arm.id).join(",") },
      transcripts: { type: "string", default: String(TRANSCRIPT_COUNT) },
      "target-tokens": { type: "string", default: "800000" },
      seed: { type: "string", default: "1" },
      "keep-tokens": { type: "string", default: "15000" },
      "output-limit": { type: "string", default: "32000" },
      "turn-timeout": { type: "string", default: "900" },
      "max-input-tokens": { type: "string", default: "3000000" },
      "auth-plugin": { type: "string", default: DEFAULT_AUTH_PLUGIN },
      parallel: { type: "string", default: "1" },
      out: { type: "string", default: join(import.meta.dir, "results") },
      "render-only": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  })
  if (values.help) {
    console.log(HELP)
    process.exit(0)
  }
  const bounded = (name: string, text: string, low: number, high: number) => {
    const value = Number(text)
    if (!Number.isInteger(value) || value < low || value > high) throw new Error(`--${name} must be an integer from ${low} to ${high}`)
    return value
  }
  const ids = values.arms.split(",").map(arm => arm.trim().toLowerCase())
  const unknown = ids.filter(id => !ARMS.some(arm => arm.id === id))
  if (unknown.length > 0) throw new Error(`unknown arm(s): ${unknown.join(", ")}`)
  return {
    model: parseModel(values.model),
    arms: ids.map(id => ARMS.find(arm => arm.id === id)!),
    transcripts: bounded("transcripts", values.transcripts, 1, TRANSCRIPT_COUNT),
    targetTokens: bounded("target-tokens", values["target-tokens"], 20_000, 950_000),
    seed: bounded("seed", values.seed, 1, 1_000_000),
    keepTokens: bounded("keep-tokens", values["keep-tokens"], 0, 200_000),
    outputLimit: bounded("output-limit", values["output-limit"], 1_000, 128_000),
    turnTimeoutMs: bounded("turn-timeout", values["turn-timeout"], 30, 3_600) * 1_000,
    maxInputTokens: bounded("max-input-tokens", values["max-input-tokens"], 10_000, 10_000_000),
    parallel: bounded("parallel", values.parallel, 1, 4),
    plugins: values["auth-plugin"] === "none" ? [] : [values["auth-plugin"]],
    out: resolve(values.out),
    renderOnly: values["render-only"],
  }
}

function opencodeVersion(): string {
  const result = spawnSync("opencode", ["--version"], { timeout: 30_000, encoding: "utf8" })
  return result.stdout?.trim() || "unknown"
}

let interrupted = false
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    interrupted = true
    console.error(`${signal}: no new runs start; the current ones finish and clean up`)
  })
}

function rerender(out: string): void {
  const { context, runs } = JSON.parse(readFileSync(join(out, "runs.json"), "utf8")) as { context: ReportContext; runs: RunRecord[] }
  writeFileSync(join(out, "results.md"), renderReport(context, runs))
  console.log(`results: ${join(out, "results.md")}`)
}

function describe(run: RunRecord): string {
  const usage = run.usage
  const tokens = `${inputTokens(usage).toLocaleString("en-US")} input (${usage.cacheRead.toLocaleString("en-US")} cache read, ${usage.cacheWrite.toLocaleString("en-US")} cache write), ${(usage.output + usage.reasoning).toLocaleString("en-US")} output`
  const cost = run.pricing ? `, ≈$${estimateCost(usage, run.pricing).toFixed(2)}` : ""
  const head = run.status === "ok" ? `${run.scores.filter(score => score.correct).length}/${run.scores.length} correct` : `error: ${run.reason ?? ""}`
  return `${head}; ${run.compactions.length} compactions; ${tokens}${cost}; ${(run.wallMs / 60_000).toFixed(1)} min`
}

async function main(): Promise<void> {
  const config = options()
  if (config.renderOnly) return rerender(config.out)
  const root = join(realpathSync(tmpdir()), "opencode")
  mkdirSync(root, { recursive: true })
  const scratch = mkdtempSync(join(root, "recall-"))
  const { credential } = exportCredential(config.model.providerID)
  const settings: Settings = { ...config, scratch, credential }
  const transcripts: Transcript[] = Array.from({ length: config.transcripts }, (_, index) => buildTranscript(index, config.seed, config.targetTokens))
  const queue: Array<{ arm: Arm; transcript: Transcript }> = transcripts.flatMap(transcript => config.arms.map(arm => ({ arm, transcript })))
  const runs: RunRecord[] = []
  const write = () => {
    mkdirSync(config.out, { recursive: true })
    const context: ReportContext = {
      model: modelName(config.model), opencodeVersion: opencodeVersion(), keepTokens: config.keepTokens, transcripts: config.transcripts, targetTokens: config.targetTokens,
      seed: config.seed, pricing: runs.find(run => run.pricing)?.pricing ?? null, date: new Date().toISOString().slice(0, 10),
      sizes: transcripts.map(transcript => ({ messages: transcript.messages.length, tokens: transcript.tokens })),
    }
    writeFileSync(join(config.out, "runs.json"), `${JSON.stringify({ context, runs }, null, 2)}\n`)
    writeFileSync(join(config.out, "results.md"), renderReport(context, runs))
  }
  console.log(`scratch: ${scratch}`)
  for (const transcript of transcripts) console.log(`transcript ${transcript.index + 1}: ${transcript.messages.length} messages, ≈${transcript.tokens.toLocaleString("en-US")} estimated tokens`)
  let consecutiveErrors = 0
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (interrupted || consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) return
      console.log(`start transcript ${job.transcript.index + 1} arm ${job.arm.id}`)
      const run = await runArm(job.arm, job.transcript, settings)
      runs.push(run)
      consecutiveErrors = run.status === "error" ? consecutiveErrors + 1 : 0
      console.log(`transcript ${job.transcript.index + 1} arm ${job.arm.id}: ${describe(run)}`)
      write()
    }
  }
  try {
    await Promise.all(Array.from({ length: config.parallel }, worker))
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) console.error(`stopped after ${MAX_CONSECUTIVE_ERRORS} consecutive failed runs`)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
  write()
  console.log(`results: ${join(config.out, "results.md")}`)
}

await main()
