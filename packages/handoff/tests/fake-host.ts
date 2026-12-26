import type { SessionHooks } from "@opencode/plugin/promise/session"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { MessageLike } from "../src/archive.ts"
import type { Host } from "../src/handoff.ts"

type Execute = (input: unknown, context: ToolContext) => Promise<{ content?: unknown }>
type Hook = (event: unknown) => Promise<void> | void
type Event = { type: string; data: { sessionID: string } }

export const SESSION = "ses_test"
const DIRECTORY = "/work/project"

/** An in-memory stand-in for the parts of the plugin context the plugin uses. */
export function fakeHost() {
  const storage = new Map<string, unknown>()
  const tools = new Map<string, Execute>()
  const hooks = new Map<string, Hook>()
  const generated: { sessionID: string; prompt: string; messages: unknown[]; tools: string[] }[] = []
  const pending: Event[] = []
  const compacted: string[] = []
  const sessions = new Map<string, { parentID?: string; directory: string }>([[SESSION, { directory: DIRECTORY }]])
  let wake = () => {}
  // The cache lifetimes configured for the session's model, and the one OpenCode's own breakpoints use, which a
  // breakpoint the hook adds must not be shorter than, as on Anthropic.
  const cache: { provider?: string; model?: string; enforced?: string } = {}
  // Which model answered each generate call; a model in `failing` errors as a provider would.
  const answeredBy: string[] = []
  const models = { haikuWindow: 200_000 as number | undefined, failing: new Set<string>() }

  async function* subscribe({ signal }: { signal: AbortSignal }): AsyncGenerator<Event> {
    while (!signal.aborted) {
      const next = pending.shift()

      if (next !== undefined) {
        yield next
        continue
      }

      await new Promise<void>((resolve) => {
        wake = resolve
        signal.addEventListener("abort", () => resolve(), { once: true })
      })
    }
  }

  const live: MessageLike[] = [{ role: "user", content: [{ type: "text", text: "the current window" }] }]

  const MODEL = { providerID: "anthropic", id: "claude-opus-5-5" }
  const settings = (ttl: string | undefined) => (ttl === undefined ? {} : { settings: { cache: { ttl } } })

  const host = {
    location: { directory: DIRECTORY },
    model: { list: async () => ({ data: [{ ...MODEL, ...settings(cache.model) }, { providerID: "anthropic", id: "other", ...settings("24h") }, { providerID: "anthropic", id: "claude-haiku-5-5", ...(models.haikuWindow === undefined ? {} : { limit: { context: models.haikuWindow } }) }] }) },
    provider: { get: async ({ providerID }: { providerID: string }) => ({ data: { id: providerID, ...settings(cache.provider) } }) },
    event: { subscribe },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => void storage.set(key, structuredClone(value)),
      remove: async (key: string) => void storage.delete(key),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)

        if (session === undefined) throw new Error(`no session ${sessionID}`)

        return { parentID: session.parentID, location: { directory: session.directory } }
      },
      context: async () => live,
      // Like OpenCode: compacting runs the compaction hook over the current context.
      compact: async ({ sessionID }: { sessionID: string }) => {
        const event = { sessionID, system: [], messages: [...live], tools: {}, result: undefined as { summary: string } | undefined }

        await hooks.get("compaction")?.(event)
        compacted.push(event.result?.summary ?? "")
      },
      // Like OpenCode: the generate hook sees the current context plus the prompt, and may replace them.
      generate: async ({ sessionID, prompt }: { sessionID: string; prompt: string }) => {
        const resolve = { sessionID, kind: "generate", agent: "build", model: { ...MODEL } }

        await hooks.get("experimental.model.resolve")?.(resolve)

        const event = {
          sessionID,
          model: resolve.model,
          system: [],
          messages: [...live, { role: "user", content: [{ type: "text", text: prompt }] }],
          tools: { read: { description: "", input: {} }, bash: { description: "", input: {} } },
        }

        await hooks.get("generate")?.(event)
        answeredBy.push(`${resolve.model.providerID}/${resolve.model.id}`)

        if (models.failing.has(resolve.model.id)) throw new Error(`${resolve.model.id} is overloaded`)

        const hints = (event.messages as MessageLike[]).flatMap((message) => message.content.flatMap((part) => ("cache" in part ? [part.cache as { ttl?: string }] : [])))

        if (cache.enforced !== undefined && hints.some((hint) => hint.ttl !== cache.enforced)) {
          throw new Error(`messages.1.content.0.cache_control.ttl: a ttl='${cache.enforced}' cache_control block must not come after a ttl='5m' cache_control block.`)
        }

        generated.push({ sessionID, prompt, messages: event.messages, tools: Object.keys(event.tools) })

        return { text: `answer #${generated.length}`, tokens: {}, cost: 0 }
      },
      hook: async (name: string, callback: Hook) => {
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
    },
    tool: {
      transform: async (callback: (editor: { add: (tool: { name: string; execute: Execute }) => void }) => void) => {
        callback({ add: (tool) => void tools.set(tool.name, tool.execute) })
        return { dispose: async () => {} }
      },
    },
  }

  const call = async (name: string, input: unknown): Promise<unknown> => {
    const execute = tools.get(name)

    if (execute === undefined) throw new Error(`no tool ${name}`)

    return (await execute(input, { sessionID: SESSION } as ToolContext)).content
  }

  const compact = async (messages: MessageLike[], result?: { summary: string }) => {
    const event = { sessionID: SESSION, system: [], messages, tools: {}, result } as unknown as SessionHooks["compaction"]

    await hooks.get("compaction")?.(event)

    return event
  }

  const emit = (type: string, sessionID: string): void => {
    pending.push({ type, data: { sessionID } })
    wake()
  }

  const deleted = (sessionID: string): void => emit("session.deleted", sessionID)
  const asked = (sessionID: string): void => {
    pending.push({ type: "form.created", data: { form: { id: "frm_1", sessionID } } } as unknown as Event)
    wake()
  }

  return { host: host as unknown as Host, cache, answeredBy, models, storage, tools, hooks, generated, compacted, sessions, live, call, compact, emit, deleted, asked }
}
