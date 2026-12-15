import { afterEach, describe, expect, test } from "bun:test"
import { createECDH, randomUUID } from "node:crypto"

process.env.OPENCODE_NTFY_TOKEN = "test-token"
process.env.OPENCODE_NTFY_URL = "https://ntfy.test/opencode"

const { default: plugin } = await import("./index")

const RELAY = "https://opencode-notify-relay.anomalyco.workers.dev"
const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

type Request = { url: string; headers: Headers; body: string }

function harness(sessions: Record<string, { title: string; parentID?: string }>) {
  const requests: Request[] = []
  globalThis.fetch = (async (input, init) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers), body: String(init?.body ?? "") })
    return new Response(null, { status: 200 })
  }) as typeof fetch

  const store = new Map<string, unknown>()
  let rpc: { pair: (input: unknown, context: unknown) => Promise<unknown> } | undefined
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  const push = (event: unknown) => {
    queue.push(event)
    wake?.()
  }
  async function* events() {
    while (true) {
      while (queue.length) yield queue.shift()
      await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  const pending = new Set<string>()
  const context = {
    options: {},
    location: { directory: "/work" },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    rpc: { register: async (_: unknown, handlers: typeof rpc) => void (rpc = handlers) },
    tool: { transform: async () => undefined },
    event: { subscribe: () => events() },
    permission: { list: async () => [...pending].map((id) => ({ id })) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        sessions[sessionID] && { ...sessions[sessionID], location: { directory: "/work" } },
      generate: async () => ({ text: '{"title":"Generated","body":"Generated body"}' }),
      update: async () => undefined,
    },
  } as unknown as Parameters<typeof plugin.setup>[0]

  const pairPhone = async () => {
    const phone = createECDH("prime256v1")
    const callbackURL = `${RELAY}/v2/notify/sealed${randomUUID().replaceAll("-", "")}`
    await rpc!.pair({ callbackURL, ref: randomUUID(), publicKey: phone.generateKeys().toString("base64") }, {})
    return callbackURL
  }
  return { requests, push, pending, context, pairPhone }
}

const settle = (ms = 1_000) => new Promise((resolve) => setTimeout(resolve, ms))
let n = 0
const id = () => `event-${++n}`

describe("firstParagraph", () => {
  test("skips headings and code, strips markdown", async () => {
    const { firstParagraph } = await import("./src/index")
    expect(firstParagraph("# Title\n\n```ts\ncode\n```\n\n- **Bold** item\n\nnext")).toBe("Bold item")
    expect(firstParagraph("")).toBe("")
  })
})

describe("mobile-notify", () => {
  test("falls back to ntfy for completions, questions and pending approvals when no phone is paired", async () => {
    const h = harness({ ses_top: { title: "Top" }, ses_child: { title: "Child", parentID: "ses_top" } })
    const cleanup = await plugin.setup(h.context)
    h.pending.add("perm-1")
    h.push({ id: id(), type: "permission.asked", data: { id: "perm-1", sessionID: "ses_child", message: "Allow this edit?" } })
    h.push({ id: id(), type: "permission.asked", data: { id: "perm-auto", sessionID: "ses_top", message: "auto" } })
    h.push({ id: id(), type: "form.created", data: { form: { sessionID: "ses_top", title: "Pick one", fields: [{ key: "a", description: "Which?", options: [{ label: "X" }] }] } } })
    h.push({ id: id(), type: "session.inbox.enqueued", data: { sessionID: "ses_top", inboxID: "i1", item: { type: "user", payload: {} } } })
    h.push({ id: id(), type: "session.text.ended", data: { sessionID: "ses_top", text: "Thinking out loud." } })
    h.push({ id: id(), type: "session.text.ended", data: { sessionID: "ses_top", text: "## Done\n\nFixed the **flaky** test in [tests](x).\nAll green.\n\nMore detail here." } })
    h.push({ id: id(), type: "session.execution.succeeded", data: { sessionID: "ses_top" } })
    h.push({ id: id(), type: "session.execution.succeeded", data: { sessionID: "ses_child" } })
    await settle()
    cleanup?.()

    expect(h.requests.every((r) => r.url === "https://ntfy.test/opencode")).toBe(true)
    const titles = h.requests.map((r) => r.headers.get("Title")).sort()
    expect(titles).toEqual(["OpenCode: Needs approval: Top", "OpenCode: Question: Top", "OpenCode: Top"])
    expect(h.requests.find((r) => r.headers.get("Title") === "OpenCode: Top")?.body).toBe("Fixed the flaky test in tests. All green.")
  })

  test("sends to the newest paired phone, encrypted, for sessions the phone never prompted", async () => {
    const h = harness({ ses_top: { title: "Top" } })
    const cleanup = await plugin.setup(h.context)
    await h.pairPhone()
    await settle(5)
    const newest = await h.pairPhone()
    h.push({ id: id(), type: "session.inbox.enqueued", data: { sessionID: "ses_top", inboxID: "i1", item: { type: "user", payload: {} } } })
    h.push({ id: id(), type: "session.execution.failed", data: { sessionID: "ses_top", error: { message: "boom" } } })
    h.push({ id: id(), type: "session.execution.succeeded", data: { sessionID: "ses_top" } })
    await settle(100)
    cleanup?.()

    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]?.url).toBe(newest)
    expect(JSON.parse(h.requests[0]!.body).box).toBeString()
  })
})
