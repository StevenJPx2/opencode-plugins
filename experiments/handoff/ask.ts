// Live check of ask_previous under a configured prompt-cache lifetime. With `settings.cache.ttl: "1h"` OpenCode gives its
// own breakpoints a 1h lifetime, and Anthropic rejected the archive's default 5m breakpoint before them. The session is
// handed off (idle, to keep it short), then the agent must ask the archive twice.
// bun experiments/handoff/ask.ts
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { ApiMessage, Arm } from "../recall/arms.ts"
import { failureCheck, listMessages, resolvedModel, usageOf, waitIdle } from "../recall/arms.ts"
import { exportCredential, Instance, parseModel } from "../recall/opencode.ts"
import { codeModule, random } from "../recall/filler.ts"

// ASK_MODEL=session has the session's own model answer, to compare with the default cheaper one.
const ASK_MODEL = process.env.ASK_MODEL ?? "anthropic/claude-haiku-5-5"
const HANDOFF_PLUGIN = resolve(import.meta.dir, "../../packages/handoff")
const IDLE_SECONDS = 20
const SLUG = "sentry-q7k2xv"
const model = parseModel("anthropic/claude-opus-5-5#low")
const window = 128_000
const scenario = { name: "invoice-service", files: ["src/invoice/totals.ts"], nouns: ["invoice", "line", "taxRate"], routes: ["/v1/invoices"] }
const paste = (seed: number) => codeModule(scenario, random(seed), 900)

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "handoff-ask-"))
// The check takes about three minutes.
const { credential } = exportCredential(model.providerID, Date.now(), 15 * 60_000)
const instance = new Instance({
  scratch, model, keepTokens: 2_000, contextLimit: window, outputLimit: 8_000, turnTimeoutMs: 600_000,
  plugins: ["@ex-machina/opencode-anthropic-auth@2.0.0-next.6", { package: HANDOFF_PLUGIN, options: { idleAfter: `${IDLE_SECONDS}s`, minTokens: 2_000, askModel: ASK_MODEL } }],
  compaction: { background: true, buffer: "65%" },
  providerSettings: { cache: { ttl: "1h" } },
})

const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`)
  if (!ok) process.exitCode = 1
}

const text = (message: ApiMessage) => (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("")

try {
  instance.start(credential)
  await resolvedModel(instance, model, { id: "idle", label: "idle", contextLimit: window } as Arm)
  const session = await instance.api<{ id: string }>("POST", "/api/session", { title: "ask handoff", model, location: { directory: instance.work } })
  const prompt = async (body: string) => {
    await instance.api("POST", `/api/session/${session.id}/prompt`, { text: body })
    await waitIdle(instance, session.id)
    await failureCheck(instance, session.id, body.slice(0, 40))
  }

  await prompt(`Remember this for later: the Sentry project slug is \`${SLUG}\`. Here is the module I'm working on:\n\n${paste(1)}\n\n(Reply with only the word: ok)`)
  await prompt(`And this one, the next file to refactor:\n\n${paste(2)}\n\n(Reply with only the word: ok)`)
  const beforeIdle = await listMessages(instance, session.id)
  const lastTurn = beforeIdle.filter((message) => message.type === "assistant").at(-1)
  const contextBefore = (lastTurn?.tokens?.input ?? 0) + (lastTurn?.tokens?.cache.read ?? 0) + (lastTurn?.tokens?.cache.write ?? 0)
  check(!beforeIdle.some((message) => message.type === "compaction"), "no compaction before the idle period")

  console.log(`idle for ${IDLE_SECONDS + 15} s; context was ${contextBefore} tokens`)
  await Bun.sleep((IDLE_SECONDS + 15) * 1_000)
  const afterIdle = await listMessages(instance, session.id)
  const compactions = afterIdle.filter((message) => message.type === "compaction")
  const note = compactions.at(-1)
  check(compactions.length === 1, `exactly one compaction while idle (found ${compactions.length})`)
  check(note?.status === "completed", `it completed (${note?.status})`)
  check((note?.summary ?? "").startsWith("## Context handoff"), "its summary is a handoff note")
  check(usageOf(compactions).cost === 0 && (note?.tokens?.output ?? 0) === 0, "the handoff made no model call")
  check(afterIdle.filter((message) => message.type === "assistant").length === beforeIdle.filter((message) => message.type === "assistant").length, "no turn started by itself")

  await prompt("Call ask_previous twice, one call after the other: first ask for the Sentry project slug I gave you, then ask which file I said to refactor next. Then reply with just the slug.")
  const final = await listMessages(instance, session.id)
  const turn = final.slice(afterIdle.length)
  const calls = turn.flatMap((message) => (message.content ?? []).filter((part) => part.type === "tool" && part.name === "ask_previous")) as Array<{ state?: { status?: string; error?: { message?: string }; metadata?: { model?: string; cost?: number; tokens?: { input?: number; output?: number; cache?: { read?: number; write?: number } } } } }>
  const reply = turn.filter((message) => message.type === "assistant").map(text).filter(Boolean).at(-1) ?? ""
  for (const call of calls) {
    const meta = call.state?.metadata
    console.log(`ask_previous: ${call.state?.status}${call.state?.error ? ` ${call.state.error.message}` : ""} by ${meta?.model} for $${(meta?.cost ?? 0).toFixed(4)} (input ${meta?.tokens?.input}, cache read ${meta?.tokens?.cache?.read}, cache write ${meta?.tokens?.cache?.write}, output ${meta?.tokens?.output})`)
  }
  const askCost = calls.reduce((sum, call) => sum + (call.state?.metadata?.cost ?? 0), 0)
  console.log(`ask_previous total $${askCost.toFixed(4)}`)
  check(calls.length >= 2, `ask_previous was called at least twice (${calls.length})`)
  check(calls.every((call) => call.state?.status === "completed"), "every ask_previous call completed")
  check(reply.includes(SLUG), `the archive answered (reply: ${JSON.stringify(reply.slice(0, 120))})`)
  const totals = await instance.api<{ cost: number }>("GET", `/api/session/${session.id}`)
  console.log(`session cost $${totals.cost.toFixed(2)}`)
} finally {
  await instance.dispose()
  rmSync(scratch, { recursive: true, force: true })
}
