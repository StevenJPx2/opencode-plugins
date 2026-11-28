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
const number = (n: number) => n.toLocaleString("en-US")
const thousands = (n: number) => `${number(Math.round(n / 1000))}k`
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

function calibration(label: string, requests: readonly { usage: Usage; estimatedInput: number }[]): string {
  const ratios = requests.filter(request => request.estimatedInput > 0 && inputTokens(request.usage) > 0)
    .map(request => inputTokens(request.usage) / request.estimatedInput)
  if (ratios.length === 0) return `No ${label.toLowerCase()} recorded input tokens.`
  return `${label} used ${Math.min(...ratios).toFixed(2)}–${Math.max(...ratios).toFixed(2)}× the estimated input (mean ${mean(ratios).toFixed(2)}×).`
}

function failedRunNote(run: RunRecord, price: Pricing | null): string {
  const usage = run.usage
  const input = `${number(inputTokens(usage))} input (${number(usage.cacheRead)} cache read, ${number(usage.cacheWrite)} cache write)`
  const cost = price ? `, ≈$${estimateCost(usage, price).toFixed(2)}` : ""
  return `- ${run.arm} / transcript ${run.transcript + 1}: ${run.reason ?? "Failed."} No recall score. Recorded: ${run.compactions.length} compactions, ${input}, ${number(usage.output + usage.reasoning)} output tokens${cost}; ${(run.wallMs / 60_000).toFixed(1)} min elapsed.`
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
  const complete = runs.filter(run => run.status === "ok")
  const compactions = runs.flatMap(run => run.compactions)
  const probes = complete.flatMap(run => run.probe ? [run.probe] : [])
  const fullProbes = complete.flatMap(run => run.arm === "1m" && run.compactions.length === 0 && run.probe
    ? [`transcript ${run.transcript + 1}: ${number(inputTokens(run.probe.usage))}`] : [])
  const matched = compactions.reduce((n, c) => n + c.factsPresent.length, 0)
  const eligible = compactions.reduce((n, c) => n + c.factsEligible, 0)
  const stale = compactions.reduce((n, c) => n + c.factsStale.length, 0)
  return [
    "# Recall experiment results: context limits",
    "",
    `- Date: ${context.date}`,
    `- Model: \`${context.model}\` in every arm and for every compaction summary, OpenCode ${context.opencodeVersion.replace(/^opencode\s+/i, "")}`,
    `- Transcripts: ${context.sizes.map(size => `${size.messages} messages, ≈${thousands(size.tokens)} estimated tokens`).join("; ")}; seed ${context.seed}. 24 planted facts each: exact string, constraint, correction (with a stale value) and rejected approach at six depths.`,
    ...(fullProbes.length === 0 ? [] : [
      `- Transcript target: ${number(context.targetTokens)} tokens. Measured 1M probe input with no compaction, including request overhead: ${fullProbes.join("; ")}.`,
    ]),
    `- Compaction: OpenCode's own summary compaction, \`keep.tokens\` ${context.keepTokens}, default buffer (15%, at least 16k), triggered by the harness where the context crosses \`window − buffer\`.`,
    `- Prices for the cost estimate: ${price ? `$${price.input} input, $${price.output} output, $${price.cacheRead} cache read, $${price.cacheWrite} cache write per million tokens (catalog)` : "not reported"}.`,
    `- Recorded totals over all attempts: ${thousands(inputTokens(total))} input tokens (${thousands(total.cacheRead)} cache read, ${thousands(total.cacheWrite)} cache write), ${thousands(total.output + total.reasoning)} output${price ? `, ≈$${estimateCost(total, price).toFixed(2)}` : ""}.`,
    "",
    `> **Small N.** ${context.transcripts} synthetic transcript${context.transcripts === 1 ? "" : "s"}, at most one attempt per transcript per arm, and one model at one effort. These results do not establish equivalent recall or reliability across windows.`,
    "",
    "Recall and per-run averages below use completed runs only.",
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
    "Facts outside the verbatim tail at the probe, by whether the final summary states them:",
    "",
    "| Arm | Correct when stated in summary | Correct when missing from summary |",
    "| --- | --- | --- |",
    ...arms.map(arm => lossRow(arm.id, runs)),
    "",
    "- Stale overrides count answers that gave a corrected value's old number, or named a rejected approach without the accepted one.",
    "- \"Facts in final summary\" counts facts older than the verbatim tail at the probe whose value, rule or approach the last summary states (string and regex checks, so paraphrases of a rule can be missed).",
    ...(compactions.length === 0 ? [] : [
      `- Across ${compactions.length} recorded summaries, ${fraction(matched, eligible)} eligible fact mentions match and ${stale} are stale. Counts include repeated mentions of the same fact. See [runs.json](runs.json) for every summary and its matched fact IDs.`,
    ]),
    "- Input tokens include fresh input, cache reads and cache writes. Output includes reasoning. Wall time covers staged replay from the first import through the probe or failure, excluding setup and teardown.",
    "- \"Largest request\" is the largest provider-reported compaction or probe input among completed runs in that arm.",
    `- ${calibration("Compaction requests", compactions)}`,
    `- ${calibration("Completed probes", probes)}`,
    ...(failures.length === 0 ? [] : [
      "",
      "## Incomplete attempts",
      "",
      "Recorded totals include partial usage. Work not returned by failed or timed-out calls is not measured.",
      "",
      ...failures.map(run => failedRunNote(run, price)),
    ]),
    "",
  ].join("\n")
}
