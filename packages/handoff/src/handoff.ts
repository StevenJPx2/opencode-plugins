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
import { IdleWatch, type IdleOptions, type ModelChoice } from "./idle.ts"

/** The parts of the plugin context this plugin uses. */
export type Host = Pick<Plugin.Context, "storage" | "session" | "tool" | "event" | "location" | "model" | "provider">

type Json = Parameters<Host["storage"]["set"]>[1]

type Interview = { readonly window: number; readonly prompt: string; readonly breakpoint: boolean; readonly model?: ModelChoice | undefined; answeredBy?: string }

/** What ask_previous reports besides the answer: the model that answered and what the question cost. */
export type AskMetadata = { readonly model?: string | undefined; readonly cost: number; readonly tokens: unknown }

/** The window assumed for a model whose window the host does not report. */
const UNKNOWN_WINDOW = 200_000
/** Room kept in the answering model's window for the question and the answer. */
const ANSWER_TOKENS = 16_000
/** Characters per token when sizing an archive; low, so a dense one is not judged to fit when it does not. */
const ARCHIVE_CHARS_PER_TOKEN = 3

const cacheError = (error: unknown): boolean => /cache_control|cache control|ttl/i.test(String((error as Error)?.message ?? error))

export class Handoff {
  readonly #host: Host
  readonly #now: () => number
  readonly #askModel: ModelChoice | undefined
  // One interview per session at a time, so the generate hook knows which window the pending call is for.
  readonly #queues = new Map<string, Promise<unknown>>()
  readonly #interviews = new Map<string, Interview>()
  // Sessions whose next compaction is an idle handoff, so the note can say why it happened.
  readonly #idle = new Set<string>()

  constructor(host: Host, now: () => number, askModel?: ModelChoice) {
    this.#host = host
    this.#now = now
    this.#askModel = askModel
  }

  /** During an interview, serve it with the cheaper answering model when it is the session's provider's. */
  onModelResolve(event: SessionHooks["experimental.model.resolve"]): void {
    if (event.kind !== "generate") return

    const interview = this.#interviews.get(String(event.sessionID))

    if (interview === undefined) return

    const model = interview.model

    if (model !== undefined && String(event.model.providerID) === model.providerID) event.model = { providerID: event.model.providerID, id: model.id } as typeof event.model

    interview.answeredBy = `${String(event.model.providerID)}/${String(event.model.id)}`
  }

  /** The answering model, when one is set and the archive fits in its window. */
  async #answeringModel(archive: unknown): Promise<ModelChoice | undefined> {
    const model = this.#askModel

    if (model === undefined) return undefined

    const listed = await this.#host.model.list().then((models) => models.data.find((candidate) => String(candidate.providerID) === model.providerID && String(candidate.id) === model.id)).catch(() => undefined)
    const window = (listed as { limit?: { context?: number } } | undefined)?.limit?.context ?? UNKNOWN_WINDOW

    return JSON.stringify(archive ?? null).length / ARCHIVE_CHARS_PER_TOKEN + ANSWER_TOKENS <= window ? model : undefined
  }

  /** Archive the window that is ending and stand a handoff note where the summary would be, skipping the summary call. */
  async onCompaction(event: SessionHooks["compaction"]): Promise<void> {
    const sessionID = String(event.sessionID)
    const messages = event.messages as unknown as MessageLike[]
    const idle = this.#idle.delete(sessionID)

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

      return handoffNote(next, window, requests(messages), idle, event.result !== undefined)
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

    const transcript = interview.breakpoint ? withCacheBreakpoint(archived, await cacheTtl(this.#host, event.model)) : archived

    event.messages = [...transcript, question] as unknown as typeof event.messages

    for (const name of Object.keys(event.tools)) delete event.tools[name]
  }

  async ask(sessionID: string, input: unknown): Promise<{ text: string; metadata: AskMetadata }> {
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

      const model = await this.#answeringModel(await this.#host.storage.get(windowKey(sessionID, window)))

      const generate = async (breakpoint: boolean, answering: ModelChoice | undefined) => {
        const interview: Interview = { window, prompt, breakpoint, model: answering }

        this.#interviews.set(sessionID, interview)

        const answer = await this.#host.session.generate({ sessionID, prompt })

        return { ...answer, answeredBy: interview.answeredBy }
      }

      // A provider that rejects the breakpoint gets the question again without one; it costs the cache, not the answer.
      const ask = (answering: ModelChoice | undefined) =>
        generate(true, answering).catch((error: unknown) => {
          if (!cacheError(error)) throw error

          return generate(false, answering)
        })

      try {
        // If the cheaper model fails, the session's own model answers.
        const answer = await ask(model).catch((error: unknown) => {
          if (model === undefined) throw error

          console.error(`[handoff] ${model.providerID}/${model.id} could not answer; asking the session's model`, error)

          return ask(undefined)
        })

        return {
          text: `Window ${window} answers:\n\n${answer.text}`,
          metadata: { model: answer.answeredBy, cost: Number(answer.cost ?? 0), tokens: answer.tokens },
        }
      } finally {
        this.#interviews.delete(sessionID)
      }
    })
  }

  /** Hand the session off now because it sat idle past its prompt cache lifetime. */
  async idleHandoff(sessionID: string): Promise<void> {
    this.#idle.add(sessionID)

    try {
      await this.#host.session.compact({ sessionID })
    } catch (error) {
      this.#idle.delete(sessionID)
      throw error
    }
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

const CHARS_PER_TOKEN = 4

type CacheSettings = { readonly settings?: { readonly cache?: { readonly ttl?: string } } }

/** The prompt-cache lifetime OpenCode requests for this model: the model's setting, else its provider's, else none. */
async function cacheTtl(host: Host, model: { readonly id: unknown; readonly providerID: unknown }): Promise<string | undefined> {
  try {
    const providerID = String(model.providerID)
    const models = await host.model.list()
    const info = models.data.find((candidate) => String(candidate.providerID) === providerID && String(candidate.id) === String(model.id)) as CacheSettings | undefined

    if (info?.settings?.cache?.ttl !== undefined) return info.settings.cache.ttl

    const provider = await host.provider.get({ providerID } as Parameters<Host["provider"]["get"]>[0])

    return (provider.data as CacheSettings).settings?.cache?.ttl
  } catch {
    return undefined
  }
}

/** Every plugin instance sees every session's events; act only on this location's top-level sessions. */
async function eligible(host: Host, sessionID: string, minTokens: number): Promise<boolean> {
  try {
    const session = await host.session.get({ sessionID })

    if (session.parentID !== undefined && session.parentID !== null) return false
    if (String(session.location.directory) !== String(host.location.directory)) return false

    const context = await host.session.context({ sessionID })

    return JSON.stringify(context).length / CHARS_PER_TOKEN >= minTokens
  } catch {
    return false
  }
}

function followEvents(host: Host, handoff: Handoff, idle: IdleWatch | undefined): () => void {
  const controller = new AbortController()
  const types = [
    "session.deleted",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "form.created",
    "form.replied",
    "form.cancelled",
  ] as const

  void (async () => {
    try {
      for await (const event of host.event.subscribe({ types: [...types], signal: controller.signal })) {
        const sessionID = String(event.type === "form.created" ? event.data.form.sessionID : event.data.sessionID)

        switch (event.type) {
          case "session.deleted":
            idle?.forget(sessionID)
            await handoff.forget(sessionID).catch((error: unknown) => {
              console.error("[handoff] removing a deleted session's archive failed", error)
            })

            break
          case "session.execution.started":
            idle?.busy(sessionID)

            break
          // A question tool call keeps the turn running while the cache expires; its compaction steers in before the next model call.
          case "form.created":
            idle?.waiting(sessionID)

            break
          case "form.replied":
          case "form.cancelled":
            idle?.answered(sessionID, event.type === "form.replied")

            break
          default:
            idle?.idle(sessionID)
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error("[handoff] event stream ended", error)
    }
  })()

  return () => controller.abort()
}

const timer = (run: () => void, ms: number): (() => void) => {
  const handle = setTimeout(run, ms)

  return () => clearTimeout(handle)
}

export async function register(
  host: Host,
  now: () => number,
  options: IdleOptions = { afterMs: undefined, minTokens: 0 },
  later: (run: () => void, ms: number) => () => void = timer,
): Promise<{ handoff: Handoff; stop: () => void }> {
  const handoff = new Handoff(host, now, options.askModel)
  const idle =
    options.afterMs === undefined
      ? undefined
      : new IdleWatch(
          {
            eligible: (sessionID) => eligible(host, sessionID, options.minTokens),
            handOff: (sessionID) =>
              handoff.idleHandoff(sessionID).catch((error: unknown) => {
                console.error("[handoff] idle handoff failed", error)
              }),
            later,
          },
          options.afterMs,
        )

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
      execute: async (input, context) => {
        const { text, metadata } = await handoff.ask(String(context.sessionID), input)

        return { content: text, metadata }
      },
    })
  })

  await host.session.hook("compaction", (event) => handoff.onCompaction(event))
  await host.session.hook("generate", (event) => handoff.onGenerate(event))
  await host.session.hook("experimental.model.resolve", (event) => handoff.onModelResolve(event))

  if (idle !== undefined) await host.session.hook("prompt", (event) => idle.prompted(String(event.sessionID)))

  return { handoff, stop: followEvents(host, handoff, idle) }
}
