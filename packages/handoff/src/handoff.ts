import type { Plugin } from "@opencode/plugin"
import type { SessionHooks } from "@opencode/plugin/promise/session"
import {
  archivable,
  firstRequest,
  handoffNote,
  type Index,
  indexKey,
  interviewPrompt,
  MAX_TASK_CHARS,
  type MessageLike,
  parseAskInput,
  parseIndex,
  parseWindow,
  requests,
  toJson,
  type Window,
  windowKey,
  withCacheBreakpoint,
} from "./archive.ts"

/** The parts of the plugin context this plugin uses. */
export type Host = Pick<Plugin.Context, "storage" | "session" | "tool" | "event">

type Json = Parameters<Host["storage"]["set"]>[1]

type Interview = { readonly window: number; readonly prompt: string }

export class Handoff {
  readonly #host: Host
  readonly #now: () => number
  // One interview per session at a time, so the generate hook knows which window the pending call is for.
  readonly #queues = new Map<string, Promise<unknown>>()
  readonly #interviews = new Map<string, Interview>()

  constructor(host: Host, now: () => number) {
    this.#host = host
    this.#now = now
  }

  /** Archive the window that is ending and stand a handoff note where the summary would be, skipping the summary call. */
  async onCompaction(event: SessionHooks["compaction"]): Promise<void> {
    const sessionID = String(event.sessionID)
    const messages = event.messages as unknown as MessageLike[]

    const note = await this.#serial(sessionID, async () => {
      const index = await this.#load(sessionID)
      const window: Window = { n: index.next, at: this.#now(), messages: messages.length }
      const task = index.task ?? firstRequest(messages)?.slice(0, MAX_TASK_CHARS)
      const next: Index = {
        next: index.next + 1,
        ...(task === undefined ? {} : { task }),
        windows: [...index.windows, window],
      }

      await this.#host.storage.set(windowKey(sessionID, window.n), toJson(archivable(messages)) as Json)
      await this.#host.storage.set(indexKey(sessionID), next)

      return handoffNote(next, window, requests(messages))
    })

    // A summary an earlier hook supplied is kept, with the note after it.
    event.result = event.result === undefined ? { summary: note } : { ...event.result, summary: `${event.result.summary}\n\n${note}` }
  }

  /** During an interview, answer from the archived window instead of the current context. */
  async onGenerate(event: SessionHooks["generate"]): Promise<void> {
    const sessionID = String(event.sessionID)
    const interview = this.#interviews.get(sessionID)

    if (interview === undefined) return

    const archived = parseWindow(await this.#host.storage.get(windowKey(sessionID, interview.window)), interview.window)
    const question: MessageLike = { role: "user", content: [{ type: "text", text: interview.prompt }] }

    event.messages = [...withCacheBreakpoint(archived), question] as unknown as typeof event.messages

    for (const name of Object.keys(event.tools)) delete event.tools[name]
  }

  async ask(sessionID: string, input: unknown): Promise<string> {
    const { question, window: requested } = parseAskInput(input)
    const index = await this.#load(sessionID)
    const latest = index.windows.at(-1)

    if (latest === undefined) throw new Error("No context window has been handed off in this session yet; everything is still in your context.")

    const window = requested ?? latest.n

    if (!index.windows.some((candidate) => candidate.n === window)) {
      throw new Error(`There is no archived window ${window}; windows 1 to ${latest.n} exist.`)
    }

    return this.#serial(`ask:${sessionID}`, async () => {
      const prompt = interviewPrompt(window, question)

      this.#interviews.set(sessionID, { window, prompt })

      try {
        const answer = await this.#host.session.generate({ sessionID, prompt })

        return `Window ${window} answers:\n\n${answer.text}`
      } finally {
        this.#interviews.delete(sessionID)
      }
    })
  }

  async forget(sessionID: string): Promise<void> {
    const index = await this.#load(sessionID).catch(() => undefined)

    for (const window of index?.windows ?? []) await this.#host.storage.remove(windowKey(sessionID, window.n))

    await this.#host.storage.remove(indexKey(sessionID))
  }

  async #load(sessionID: string): Promise<Index> {
    return parseIndex(await this.#host.storage.get(indexKey(sessionID)))
  }

  #serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(key) ?? Promise.resolve()
    const next = previous.then(work)
    const tail = next.catch(() => {})

    this.#queues.set(key, tail)
    void tail.then(() => {
      if (this.#queues.get(key) === tail) this.#queues.delete(key)
    })

    return next
  }
}

function followDeletions(host: Host, handoff: Handoff): () => void {
  const controller = new AbortController()

  void (async () => {
    try {
      for await (const event of host.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
        await handoff.forget(event.data.sessionID).catch((error: unknown) => {
          console.error("[handoff] removing a deleted session's archive failed", error)
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[handoff] event stream ended", error)
    }
  })()

  return () => controller.abort()
}

export async function register(host: Host, now: () => number): Promise<{ handoff: Handoff; stop: () => void }> {
  const handoff = new Handoff(host, now)

  await host.tool.transform((editor) => {
    editor.add({
      name: "ask_previous",
      description:
        "Ask an earlier context window of this session a question. After a context handoff the earlier conversation is archived, not summarised; this answers from it word for word. Ask one specific thing: a decision and its reason, an exact value or path, an error, what was tried and ruled out. `window` defaults to the one that just ended.",
      input: {
        type: "object",
        properties: {
          question: { type: "string", description: "One specific question for the earlier window." },
          window: { type: "integer", minimum: 1, description: "Which archived window to ask; the newest when omitted." },
        },
        required: ["question"],
        additionalProperties: false,
      },
      execute: async (input, context) => ({ content: await handoff.ask(String(context.sessionID), input) }),
    })
  })

  await host.session.hook("compaction", (event) => handoff.onCompaction(event))
  await host.session.hook("generate", (event) => handoff.onGenerate(event))

  return { handoff, stop: followDeletions(host, handoff) }
}
