// Live check of idle handoff while a question waits: the agent asks the user a question, the answer comes after the
// plugin's idleAfter, and the turn goes on from the handoff note instead of reading the whole context again.
// bun experiments/handoff/question.ts
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { ApiMessage, Arm } from "../recall/arms.ts"
import { failureCheck, listMessages, resolvedModel, usageOf, waitIdle } from "../recall/arms.ts"
import { exportCredential, Instance, parseModel } from "../recall/opencode.ts"
import { codeModule, random } from "../recall/filler.ts"

const HANDOFF_PLUGIN = resolve(import.meta.dir, "../../packages/handoff")
const IDLE_SECONDS = 20
const SLUG = "sentry-q7k2xv"
const model = parseModel("anthropic/claude-opus-5-5#low")
const window = 128_000
const scenario = { name: "invoice-service", files: ["src/invoice/totals.ts"], nouns: ["invoice", "line", "taxRate"], routes: ["/v1/invoices"] }
const paste = (seed: number) => codeModule(scenario, random(seed), 900)

const scratch = mkdtempSync(join(realpathSync(tmpdir()), "handoff-question-"))
const { credential } = exportCredential(model.providerID, Date.now(), 15 * 60_000)
const instance = new Instance({
  scratch, model, keepTokens: 2_000, contextLimit: window, outputLimit: 8_000, turnTimeoutMs: 600_000,
  plugins: ["@ex-machina/opencode-anthropic-auth@2.0.0-next.6", { package: HANDOFF_PLUGIN, options: { idleAfter: `${IDLE_SECONDS}s`, minTokens: 2_000 } }],
  // BACKGROUND=1 lets OpenCode write the note ahead of time, before the wait; then it does not say why the handoff happened.
  compaction: { background: process.env.BACKGROUND === "1", buffer: "65%" },
  allow: ["question"],
})

const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}`)
  if (!ok) process.exitCode = 1
}

const text = (message: ApiMessage) => (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("")
const contextOf = (message: ApiMessage | undefined) => (message?.tokens?.input ?? 0) + (message?.tokens?.cache.read ?? 0) + (message?.tokens?.cache.write ?? 0)

type Form = { id: string; fields: Array<{ key?: string; id?: string; options?: Array<{ label: string; value?: string }> }> }

try {
  instance.start(credential)
  await resolvedModel(instance, model, { id: "question", label: "question", contextLimit: window } as Arm)
  const session = await instance.api<{ id: string }>("POST", "/api/session", { title: "question handoff", model, location: { directory: instance.work } })
  const prompt = async (body: string) => {
    await instance.api("POST", `/api/session/${session.id}/prompt`, { text: body })
    await waitIdle(instance, session.id)
    await failureCheck(instance, session.id, body.slice(0, 40))
  }

  await prompt(`Remember this for later: the Sentry project slug is \`${SLUG}\`. Here is the module I'm working on:\n\n${paste(1)}\n\n(Reply with only the word: ok)`)
  await prompt(`And this one, the next file to refactor:\n\n${paste(2)}\n\n(Reply with only the word: ok)`)

  await instance.api("POST", `/api/session/${session.id}/prompt`, {
    text: "Use the question tool to ask me whether to rename taxRate to vatRate, with the options Yes and No. After I answer, reply with only the Sentry project slug I gave you earlier.",
  })

  let form: Form | undefined
  for (let tries = 0; tries < 120 && form === undefined; tries++) {
    const listed = await instance.api<Form[] | { data: Form[] }>("GET", `/api/session/${session.id}/form`)
    form = (Array.isArray(listed) ? listed : listed?.data ?? [])[0]
    if (form === undefined) await Bun.sleep(1_000)
  }
  if (form === undefined) {
    const latest = await listMessages(instance, session.id)
    console.log(JSON.stringify(latest.slice(-8).map((message) => ({ type: message.type, time: (message as { time?: { created?: number } }).time?.created, summary: (message as { summary?: string }).summary?.slice(0, 120), text: text(message).slice(0, 160), parts: (message.content ?? []).map((part) => ({ type: part.type, name: (part as { name?: string }).name, state: (part as { state?: unknown }).state, text: part.text?.slice(0, 200) })) }))).slice(0, 3000))
  }
  check(form !== undefined, "the agent asked a question")
  if (form === undefined) throw new Error("no question was asked")
  console.log(`form: ${JSON.stringify(form).slice(0, 400)}`)

  const beforeAnswer = await listMessages(instance, session.id)
  const contextBefore = contextOf(beforeAnswer.filter((message) => message.type === "assistant" && contextOf(message) > 0).at(-1))
  const answeredAt = Date.now() + (IDLE_SECONDS + 15) * 1_000
  console.log(`waiting ${IDLE_SECONDS + 15} s before answering; context was ${contextBefore} tokens`)
  await Bun.sleep((IDLE_SECONDS + 15) * 1_000)

  const field = form.fields[0]
  const key = field?.key ?? field?.id ?? "0"
  const option = field?.options?.[0]
  await instance.api("POST", `/api/session/${session.id}/form/${form.id}/reply`, { answer: { [key]: option?.value ?? option?.label ?? "Yes" } })
  await waitIdle(instance, session.id)
  await failureCheck(instance, session.id, "after the answer")

  const final = await listMessages(instance, session.id)
  const compactions = final.filter((message) => message.type === "compaction")
  const note = compactions.at(-1)
  for (const compaction of compactions) {
    const created = (compaction as { time?: { created?: number } }).time?.created ?? 0
    console.log(`compaction ${(compaction as { reason?: string }).reason} ${Math.round((created - answeredAt) / 1000)} s from the answer: ${(compaction.summary ?? "").slice(0, 300).replaceAll("\n", " ")}`)
  }
  check(compactions.length === 1, `exactly one compaction (found ${compactions.length})`)
  check((note?.summary ?? "").includes("sat idle"), "its note says the session sat idle")
  check(usageOf(compactions).cost === 0 && (note?.tokens?.output ?? 0) === 0, "the handoff made no model call")

  const after = final.slice(beforeAnswer.length).filter((message) => message.type === "assistant")
  const reply = after.map(text).filter(Boolean).at(-1) ?? ""
  const contextAfter = contextOf(after[0])
  check(reply.includes(SLUG), `the turn went on and recovered the fact (reply: ${JSON.stringify(reply.slice(0, 120))})`)
  check(contextAfter > 0 && contextAfter < contextBefore, `the first request after the answer read ${contextAfter} tokens against ${contextBefore}`)
  const totals = await instance.api<{ cost: number }>("GET", `/api/session/${session.id}`)
  console.log(`session cost $${totals.cost.toFixed(2)}`)
} finally {
  await instance.dispose()
  rmSync(scratch, { recursive: true, force: true })
}
