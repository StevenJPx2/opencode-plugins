// Aggregates run records into the Markdown results report.
import { ARMS, autoThreshold, estimateCost, inputTokens } from "./arms.ts"
import type { Pricing, RunRecord, Usage } from "./arms.ts"
import type { ItemScore } from "./score.ts"
import { AGE_BUCKETS } from "./transcripts.ts"
import type { Item } from "./transcripts.ts"

export interface ReportContext {
  readonly model: string
  readonly opencodeVersion: string
  readonly keepTokens: number
  readonly transcripts: number
  readonly targetTokens: number
  readonly seed: number
  readonly pricing: Pricing | null
  readonly date: string
  /** Per transcript: messages and estimated tokens. */
  readonly sizes: ReadonlyArray<{ readonly messages: number; readonly tokens: number }>
}

export const fraction = (hits: number, total: number) => total === 0 ? "–" : `${hits}/${total} (${Math.round((hits / total) * 100)}%)`

const count = <T>(list: readonly T[], keep: (entry: T) => boolean) => list.filter(keep).length
const thousands = (n: number) => `${Math.round(n / 1000).toLocaleString("en-US")}k`
const mean = (values: readonly number[]) => values.length === 0 ? 0 : values.reduce((total, n) => total + n, 0) / values.length

function kindRate(scores: readonly ItemScore[], kind: Item["kind"]): string {
  const ofKind = scores.filter(score => score.kind === kind)
  return fraction(count(ofKind, score => score.correct), ofKind.length)
}

const okRuns = (runs: readonly RunRecord[], arm: string) => runs.filter(run => run.arm === arm && run.status === "ok")

function sumUsage(runs: readonly RunRecord[]): Usage {
  const total: Usage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
  for (const run of runs) for (const key of Object.keys(total) as Array<keyof Usage>) total[key] += run.usage[key]
  return total
}

export function armRow(arm: string, label: string, runs: readonly RunRecord[], pricing: Pricing | null): string {
  const mine = runs.filter(run => run.arm === arm)
  const ok = okRuns(runs, arm)
  if (mine.length === 0) return `| ${arm} | ${label} | not run | | | | | | | | | | | | |`
  if (ok.length === 0) return `| ${arm} | ${label} | 0/${mine.length} | ${mine.find(run => run.reason)?.reason ?? "failed"} | | | | | | | | | | | |`
  const scores = ok.flatMap(run => run.scores)
  const usage = sumUsage(ok)
  const summarized = scores.filter(score => score.inSummary !== null)
  const cost = pricing ? `$${(estimateCost(usage, pricing) / ok.length).toFixed(2)}` : "–"
  const peak = Math.max(...ok.flatMap(run => [...run.compactions.map(compaction => inputTokens(compaction.usage)), run.probe ? inputTokens(run.probe.usage) : 0]))
  return [
    "", arm, label, `${ok.length}/${mine.length}`,
    mean(ok.map(run => run.compactions.length)).toFixed(1), thousands(peak),
    kindRate(scores, "exact"), kindRate(scores, "constraint"), kindRate(scores, "correction"), kindRate(scores, "rejected"),
    fraction(count(scores, score => score.correct), scores.length),
    String(count(scores, score => score.stale)),
    fraction(count(summarized, score => score.inSummary === true), summarized.length),
    `${thousands(inputTokens(usage) / ok.length)} (${thousands(usage.cacheRead / ok.length)} cache read, ${thousands(usage.cacheWrite / ok.length)} cache write)`,
    thousands((usage.output + usage.reasoning) / ok.length), cost, (mean(ok.map(run => run.wallMs)) / 60_000).toFixed(1), "",
  ].join(" | ").trim()
}

function bucketRow(arm: string, runs: readonly RunRecord[]): string {
  const scores = okRuns(runs, arm).flatMap(run => run.scores)
  const cells = AGE_BUCKETS.map(bucket => {
    const inBucket = scores.filter(score => score.bucket === bucket)
    return fraction(count(inBucket, score => score.correct), inBucket.length)
  })
  return `| ${arm} | ${cells.join(" | ")} |`
}

const PASSES = [[0, 0], [1, 1], [2, 3], [4, 9], [10, Infinity]] as const
const passLabel = ([low, high]: readonly [number, number]) => high === low ? String(low) : high === Infinity ? `${low}+` : `${low}–${high}`

function passRow(arm: string, runs: readonly RunRecord[]): string {
  const scores = okRuns(runs, arm).flatMap(run => run.scores)
  const cells = PASSES.map(([low, high]) => {
    const within = scores.filter(score => score.compactions >= low && score.compactions <= high)
    return fraction(count(within, score => score.correct), within.length)
  })
  return `| ${arm} | ${cells.join(" | ")} |`
}

/** Wrong answers split by whether the summary in force at the probe still stated the fact. */
function lossRow(arm: string, runs: readonly RunRecord[]): string {
  const scores = okRuns(runs, arm).flatMap(run => run.scores).filter(score => score.inSummary !== null)
  const kept = scores.filter(score => score.inSummary === true)
  const dropped = scores.filter(score => score.inSummary === false)
  return `| ${arm} | ${fraction(count(kept, score => score.correct), kept.length)} | ${fraction(count(dropped, score => score.correct), dropped.length)} |`
}

function calibration(runs: readonly RunRecord[]): string {
  const ratios = runs.filter(run => run.status === "ok" && run.probe && inputTokens(run.probe.usage) > 0).map(run => inputTokens(run.probe!.usage) / run.probe!.estimatedInput)
  if (ratios.length === 0) return "No probe reported input tokens."
  return `Probe requests used ${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)}× the harness's token estimate (mean ${mean(ratios).toFixed(2)}×), so compaction points sit at roughly that multiple of the planned threshold.`
}

function depthNote(runs: readonly RunRecord[]): string {
  const scores = runs.filter(run => run.status === "ok").flatMap(run => run.scores)
  const cells = AGE_BUCKETS.map(bucket => `${bucket} ≈ ${thousands(mean(scores.filter(score => score.bucket === bucket).map(score => score.ageTokens)))}`)
  return `Mean estimated tokens between a fact and the probe, by depth: ${cells.join(", ")}.`
}

export function renderReport(context: ReportContext, runs: readonly RunRecord[]): string {
  const failures = runs.filter(run => run.status !== "ok")
  const total = sumUsage(runs)
  const arms = ARMS.filter(arm => runs.some(run => run.arm === arm.id))
  const price = context.pricing
  return [
    "# Recall experiment results: context limits",
    "",
    `- Date: ${context.date}`,
    `- Model: \`${context.model}\` in every arm and for every compaction summary, OpenCode ${context.opencodeVersion.replace(/^opencode\s+/i, "")}`,
    `- Transcripts: ${context.sizes.map(size => `${size.messages} messages, ≈${thousands(size.tokens)} estimated tokens`).join("; ")}; seed ${context.seed}. 24 planted facts each: exact string, constraint, correction (with a stale value) and rejected approach at six depths.`,
    `- Compaction: OpenCode's own summary compaction, \`keep.tokens\` ${context.keepTokens}, default buffer (15%, at least 16k), triggered by the harness where the context crosses \`window − buffer\`.`,
    `- Prices for the cost estimate: ${price ? `$${price.input} input, $${price.output} output, $${price.cacheRead} cache read, $${price.cacheWrite} cache write per million tokens (catalog)` : "not reported"}.`,
    `- Totals over every run: ${thousands(inputTokens(total))} input tokens (${thousands(total.cacheRead)} cache read, ${thousands(total.cacheWrite)} cache write), ${thousands(total.output + total.reasoning)} output${price ? `, ≈$${estimateCost(total, price).toFixed(2)}` : ""}.`,
    "",
    "> **Small N.** At most two runs per arm, one sample each, one model. Each kind × depth cell holds at most two facts per arm. Differences of a few facts are within run-to-run noise; nothing here is statistically significant.",
    "",
    "| Arm | Window | Runs ok | Compactions per run | Largest request | Exact string | Constraint | Correction | Rejected approach | All facts | Stale overrides | Facts in final summary | Input tokens per run | Output per run | Est. cost per run | Wall min per run |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...arms.map(arm => armRow(arm.id, `${arm.label}, compacts at ≈${thousands(autoThreshold(arm.contextLimit))}`, runs, price)),
    "",
    "Correct answers by depth (share of the transcript between the fact and the probe):",
    "",
    `| Arm | ${AGE_BUCKETS.join(" | ")} |`,
    `| --- | ${AGE_BUCKETS.map(() => "---").join(" | ")} |`,
    ...arms.map(arm => bucketRow(arm.id, runs)),
    "",
    depthNote(runs),
    "",
    "Correct answers by how many compactions ran after the fact was said:",
    "",
    `| Arm | ${PASSES.map(passLabel).join(" | ")} |`,
    `| --- | ${PASSES.map(() => "---").join(" | ")} |`,
    ...arms.map(arm => passRow(arm.id, runs)),
    "",
    "Facts that reached the probe only through the summary, by whether that summary still stated them:",
    "",
    "| Arm | Correct when stated in summary | Correct when missing from summary |",
    "| --- | --- | --- |",
    ...arms.map(arm => lossRow(arm.id, runs)),
    "",
    "- Stale overrides count answers that gave a corrected value's old number, or named a rejected approach without the accepted one.",
    "- \"Facts in final summary\" counts facts older than the verbatim tail at the probe whose value, rule or approach the last summary states (string and regex checks, so paraphrases of a rule can be missed).",
    "- Input tokens are fresh input plus cache reads and writes over every model call of the run (each compaction and the probe); wall time spans the same calls. \"Largest request\" is the biggest single compaction or probe request of the arm, as reported by the provider, to check that the arm stayed within its window.",
    `- ${calibration(runs)}`,
    ...(failures.length === 0 ? [] : ["", "Runs that did not complete:", "", ...failures.map(run => `- ${run.arm} / transcript ${run.transcript + 1}: ${run.reason ?? ""}`)]),
    "",
  ].join("\n")
}
