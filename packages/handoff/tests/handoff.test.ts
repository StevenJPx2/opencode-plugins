import { afterEach, expect, test } from "bun:test"
import plugin from "../index.ts"
import { handoffNote, interviewPrompt, MAX_REQUESTS, type MessageLike, NOTE_HEADING, windowKey } from "../src/archive.ts"
import { register } from "../src/handoff.ts"
import { fakeHost, SESSION } from "./fake-host.ts"

const user = (text: string): MessageLike => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): MessageLike => ({ role: "assistant", content: [{ type: "text", text }] })

const WINDOW_ONE: MessageLike[] = [
  user("Build the invoice service. Never use axios."),
  {
    role: "assistant",
    content: [
      { type: "reasoning", text: "thinking", providerMetadata: { anthropic: { signature: "sig" } } },
      { type: "tool-call", id: "call_1", name: "read", input: { path: "src/app.ts" } },
    ],
  },
  { role: "tool", content: [{ type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "export {}" } }] },
  user("Use port 8080."),
  assistant("Done."),
]

const running: (() => void)[] = []

afterEach(() => running.splice(0).forEach((stop) => stop()))

async function setup(askModel?: { providerID: string; id: string }) {
  const fake = fakeHost()
  const { stop } = await register(fake.host, () => 1_000, { afterMs: undefined, minTokens: 0, askModel })

  running.push(stop)

  return fake
}

async function settle(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn++) await Bun.sleep(1)
}

test("the plugin registers ask_previous and the compaction and generate hooks", async () => {
  const fake = await setup()

  expect(plugin.id).toBe("handoff")
  expect([...fake.tools.keys()]).toEqual(["ask_previous"])
  expect([...fake.hooks.keys()]).toEqual(["compaction", "generate", "experimental.model.resolve"])
})

test("a compaction archives the window and records a handoff note instead of a summary", async () => {
  const fake = await setup()
  const event = await fake.compact(WINDOW_ONE)

  expect(fake.storage.get(`index/${SESSION}`)).toEqual({
    next: 2,
    task: "Build the invoice service. Never use axios.",
    windows: [{ n: 1, at: 1_000, messages: 5 }],
  })
  expect(event.result?.summary).toBe(
    [
      `${NOTE_HEADING} (window 1 archived)`,
      "",
      "The conversation goes on in a fresh context window. Nothing above this note was summarised. The user still sees the whole conversation; you see only this note and the recent messages after it.",
      "",
      "- To recover anything not shown here (a decision and its reason, a value, an error, a file you read, something you ruled out), call `ask_previous` with a specific question. Window 1 holds the window that just ended.",
      "- An archived answer records the past, not the present. Check files, git and test output before acting on it.",
      "- The handoff is not a deadline. Do not cut scope, skip verification or wrap up because it happened.",
      "",
      "The session's first request, verbatim:",
      "",
      "> Build the invoice service. Never use axios.",
      "",
      "The user's requests in window 1, oldest first:",
      "",
      "1. Build the invoice service. Never use axios.",
      "2. Use port 8080.",
    ].join("\n"),
  )
})

test("the archive drops reasoning, replaces media and binary data, and keeps tool calls and results", async () => {
  const fake = await setup()
  const image: MessageLike = {
    role: "user",
    content: [
      { type: "text", text: "Here is the screenshot." },
      { type: "media", media: { source: { type: "bytes", data: new Uint8Array([1, 2]), mediaType: "image/png" } } },
    ],
  }
  const binary: MessageLike = { role: "tool", content: [{ type: "tool-result", id: "c", name: "x", result: { type: "json", value: new Uint8Array([3]) } }] }

  await fake.compact([...WINDOW_ONE, image, binary])

  const archived = fake.storage.get(windowKey(SESSION, 1)) as MessageLike[]

  expect(archived[1]?.content).toEqual([{ type: "tool-call", id: "call_1", name: "read", input: { path: "src/app.ts" } }])
  expect(archived[2]).toEqual(WINDOW_ONE[2] as MessageLike)
  expect(archived[5]?.content).toEqual([
    { type: "text", text: "Here is the screenshot." },
    { type: "text", text: "[image/png omitted from the archive]" },
  ])
  expect(archived[6]?.content).toEqual([
    { type: "tool-result", id: "c", name: "x", result: { type: "json", value: "[binary omitted from the archive]" } },
  ])
})

test("a later window keeps the first request and leaves earlier notes out of the requests", async () => {
  const fake = await setup()
  const first = await fake.compact(WINDOW_ONE)
  const second = await fake.compact([user(first.result?.summary ?? ""), user("Now add PDF export."), assistant("Added.")])

  expect(fake.storage.get(`index/${SESSION}`)).toMatchObject({ next: 3, task: "Build the invoice service. Never use axios." })
  expect(second.result?.summary).toContain("Window 2 holds the window that just ended. Windows 1 to 1 hold the windows before it.")
  expect(second.result?.summary).toContain("The user's requests in window 2, oldest first:\n\n1. Now add PDF export.")
})

test("a summary supplied by an earlier hook is kept, with the note after it", async () => {
  const fake = await setup()
  const event = await fake.compact(WINDOW_ONE, { summary: "Earlier summary." })

  expect(event.result?.summary.startsWith(`Earlier summary.\n\n${NOTE_HEADING} (window 1 archived)`)).toBe(true)
  expect(event.result?.summary).toContain("The summary above was written by another plugin; the window it covers is also archived word for word.")
  expect(event.result?.summary).not.toContain("Nothing above this note was summarised.")

  const plain = await fake.compact(WINDOW_ONE)

  expect(plain.result?.summary).toContain("Nothing above this note was summarised.")
})

test("only the newest requests are listed, and a long one keeps its start and its end", () => {
  const many = Array.from({ length: MAX_REQUESTS + 3 }, (_, index) => `request ${index + 1}`)
  const long = `Fix the parser.${"x".repeat(1_000)}Never use axios.`
  const note = handoffNote({ next: 2, windows: [] }, { n: 1, at: 0, messages: 0 }, [...many.slice(0, -1), long])

  expect(note).toContain(`The user's last ${MAX_REQUESTS} requests in window 1 (3 earlier ones not shown), oldest first:\n\n1. request 4`)
  expect(note).toContain(`${MAX_REQUESTS}. Fix the parser.${"x".repeat(385)}\n   … [231 characters left out] …\n   ${"x".repeat(384)}Never use axios.`)
  expect(note).not.toContain("first request")
})

test("ask_previous answers from the archived window, with no tools and a cache breakpoint after the archive", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)

  expect(await fake.call("ask_previous", { question: "  Which port did the user pick? " })).toBe("Window 1 answers:\n\nanswer #1")

  const prompt = interviewPrompt(1, "Which port did the user pick?")
  const archived = fake.storage.get(windowKey(SESSION, 1)) as MessageLike[]
  const cached = [...archived.slice(0, -1), { role: "assistant", content: [{ type: "text", text: "Done.", cache: { type: "ephemeral" } }] }]

  expect(fake.generated).toEqual([{ sessionID: SESSION, prompt, messages: [...cached, user(prompt)], tools: [] }])
  expect(archived.at(-1)).toEqual(assistant("Done."))
})

test("the archive's cache breakpoint takes the configured cache lifetime, the model's over its provider's", async () => {
  const fake = await setup()
  const lastHint = () => (fake.generated.at(-1)?.messages.at(-2) as MessageLike).content.at(-1)

  await fake.compact(WINDOW_ONE)
  // As in the user's config: a 1h lifetime on the provider, which OpenCode puts on its own breakpoints.
  fake.cache.provider = "1h"
  fake.cache.enforced = "1h"
  await fake.call("ask_previous", { question: "Which port?" })

  expect(lastHint()).toEqual({ type: "text", text: "Done.", cache: { type: "ephemeral", ttl: "1h" } })

  fake.cache.model = "5m"
  fake.cache.enforced = undefined
  await fake.call("ask_previous", { question: "Which port?" })

  expect(lastHint()).toEqual({ type: "text", text: "Done.", cache: { type: "ephemeral", ttl: "5m" } })
})

test("a provider that rejects the breakpoint is asked again without one", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)
  fake.cache.enforced = "1h"

  expect(await fake.call("ask_previous", { question: "Which port?" })).toBe("Window 1 answers:\n\nanswer #1")
  expect(fake.generated[0]?.messages.slice(0, -1)).toEqual(fake.storage.get(windowKey(SESSION, 1)) as MessageLike[])
})

test("ask_previous can ask an older window, and parallel questions each reach their own window", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)
  await fake.compact([user("Second window request.")])
  await Promise.all([fake.call("ask_previous", { question: "a", window: 1 }), fake.call("ask_previous", { question: "b" })])

  expect(fake.generated.map((call) => [call.prompt.split("\n").at(-1), (call.messages[0] as MessageLike).content[0]?.text])).toEqual([
    ["Question: a", "Build the invoice service. Never use axios."],
    ["Question: b", "Second window request."],
  ])
})

test("outside an interview the generate hook leaves the request alone", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)
  await fake.host.session.generate({ sessionID: SESSION, prompt: "title this" })

  expect(fake.generated[0]?.messages).toEqual([user("the current window"), user("title this")])
  expect(fake.generated[0]?.tools).toEqual(["read", "bash"])
})

test("ask_previous refuses bad input and windows that do not exist", async () => {
  const fake = await setup()
  const ask = (input: unknown) => fake.call("ask_previous", input)

  await expect(ask({ question: "x" })).rejects.toThrow(new Error("No context window has been handed off in this session yet; everything is still in your context."))

  await fake.compact(WINDOW_ONE)

  await expect(ask({ question: "x", window: 4 })).rejects.toThrow(new Error("There is no archived window 4; windows 1 to 1 exist."))
  await expect(ask({ question: " " })).rejects.toThrow(new Error("`question` must be a non-empty string."))
  await expect(ask({ question: "x", window: 0 })).rejects.toThrow(new Error("`window` must be a positive whole number."))
  await expect(ask("nope")).rejects.toThrow(new Error("Input must be an object."))
  expect(fake.generated).toEqual([])
})

test("a malformed index or archive is an error", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)
  fake.storage.set(windowKey(SESSION, 1), { not: "messages" })

  await expect(fake.call("ask_previous", { question: "x" })).rejects.toThrow(new Error("Archived window 1 is missing or malformed."))

  fake.storage.set(`index/${SESSION}`, { next: "two", windows: [] })

  await expect(fake.call("ask_previous", { question: "x" })).rejects.toThrow(new Error("The stored handoff index is malformed."))
})

test("deleting a session removes its archive", async () => {
  const fake = await setup()

  await fake.compact(WINDOW_ONE)
  await fake.compact([user("Second window request.")])
  fake.storage.set("index/ses_other", { next: 1, windows: [] })
  fake.deleted(SESSION)
  await settle(() => fake.storage.size === 1)

  expect([...fake.storage.keys()]).toEqual(["index/ses_other"])
})

/** The plugin with idle handoff on, on timers the test fires by hand. */
async function idleSetup(minTokens = 0) {
  const fake = fakeHost()
  const timers: Array<() => void> = []
  const { stop } = await register(fake.host, () => 1_000, { afterMs: 60_000, minTokens }, (run) => {
    timers.push(run)
    return () => {}
  })

  running.push(stop)

  const goIdle = async (sessionID = SESSION) => {
    await fake.hooks.get("prompt")?.({ sessionID })
    fake.emit("session.execution.started", sessionID)
    fake.emit("session.execution.succeeded", sessionID)
    await settle(() => timers.length > 0)
    timers.splice(0).forEach((run) => run())
    await Bun.sleep(5)
  }

  const fire = async () => {
    await settle(() => timers.length > 0)
    timers.splice(0).forEach((run) => run())
    await Bun.sleep(5)
  }

  return { fake, goIdle, fire }
}

test("a session waiting on the user to answer a question is handed off once the cache lifetime passes", async () => {
  const { fake, fire } = await idleSetup()

  await fake.hooks.get("prompt")?.({ sessionID: SESSION })
  fake.emit("session.execution.started", SESSION)
  fake.asked(SESSION)
  await fire()

  expect(fake.compacted).toHaveLength(1)
  expect(fake.compacted[0]).toContain("sat idle")

  // Answering counts as the user being there: the next long wait is handed off too.
  fake.emit("form.replied", SESSION)
  fake.asked(SESSION)
  await fire()

  expect(fake.compacted).toHaveLength(2)
})

test("a question answered before the cache lifetime passes is not handed off", async () => {
  const { fake, fire } = await idleSetup()

  await fake.hooks.get("prompt")?.({ sessionID: SESSION })
  fake.emit("session.execution.started", SESSION)
  fake.asked(SESSION)
  fake.emit("form.replied", SESSION)
  await Bun.sleep(10)
  // The clock the question started runs out after the answer.
  await fire()

  expect(fake.compacted).toEqual([])
})

test("a prompted session idle past the cache lifetime is handed off, and the note says why", async () => {
  const { fake, goIdle } = await idleSetup()

  expect([...fake.hooks.keys()]).toEqual(["compaction", "generate", "experimental.model.resolve", "prompt"])

  await goIdle()

  expect(fake.compacted).toHaveLength(1)
  expect(fake.compacted[0]).toContain("The session sat idle past its prompt cache lifetime, so it was handed off instead of being read again in full. The conversation goes on")
  expect(fake.storage.get(windowKey(SESSION, 1))).toEqual(fake.live)

  // A compaction that is not an idle handoff does not say so.
  const event = await fake.compact(WINDOW_ONE)

  expect(event.result?.summary).not.toContain("sat idle")
})

test("child sessions, other locations and small contexts are not handed off when idle", async () => {
  const { fake, goIdle } = await idleSetup()

  fake.sessions.set("ses_child", { parentID: SESSION, directory: "/work/project" })
  fake.sessions.set("ses_other", { directory: "/somewhere/else" })
  await goIdle("ses_child")
  await goIdle("ses_other")

  expect(fake.compacted).toEqual([])

  const small = await idleSetup(1_000_000)

  await small.goIdle()

  expect(small.fake.compacted).toEqual([])
})

const HAIKU = { providerID: "anthropic", id: "claude-haiku-5-5" }

test("the cheaper answering model answers ask_previous; the session keeps its own model otherwise", async () => {
  const fake = await setup(HAIKU)

  await fake.compact(WINDOW_ONE)
  await fake.call("ask_previous", { question: "Which port?" })

  expect(fake.answeredBy).toEqual(["anthropic/claude-haiku-5-5"])
  // Only interviews switch model.
  await fake.host.session.generate({ sessionID: SESSION, prompt: "an ordinary request" } as never)
  expect(fake.answeredBy.at(-1)).toBe("anthropic/claude-opus-5-5")
})

test("the session's model answers when the archive does not fit the cheaper model, when it fails, or for another provider", async () => {
  const small = await setup(HAIKU)

  await small.compact(WINDOW_ONE)
  small.models.haikuWindow = 16_010
  await small.call("ask_previous", { question: "Which port?" })

  expect(small.answeredBy).toEqual(["anthropic/claude-opus-5-5"])

  const failing = await setup(HAIKU)

  await failing.compact(WINDOW_ONE)
  failing.models.failing.add("claude-haiku-5-5")

  expect(await failing.call("ask_previous", { question: "Which port?" })).toBe("Window 1 answers:\n\nanswer #1")
  expect(failing.answeredBy).toEqual(["anthropic/claude-haiku-5-5", "anthropic/claude-opus-5-5"])

  const other = await setup({ providerID: "openai", id: "gpt-6-mini" })

  await other.compact(WINDOW_ONE)
  await other.call("ask_previous", { question: "Which port?" })

  expect(other.answeredBy).toEqual(["anthropic/claude-opus-5-5"])
})
