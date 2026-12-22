export const NOTE_HEADING = "## Context handoff"
export const MAX_TASK_CHARS = 2_000
export const MAX_REQUEST_CHARS = 800
export const MAX_REQUESTS = 12
export const MAX_QUESTION_CHARS = 4_000

/** A model message as the compaction and generate hooks carry it; only the fields read here are typed. */
export type MessageLike = { readonly role: string; readonly content: ReadonlyArray<PartLike> }
export type PartLike = { readonly type: string; readonly text?: string; readonly [key: string]: unknown }

/** One archived context window: the transcript as the model last saw it before the handoff. */
export type Window = { readonly n: number; readonly at: number; readonly messages: number }

/** What a session has archived, kept in plugin storage. */
export type Index = { readonly next: number; readonly task?: string; readonly windows: readonly Window[] }

export type AskInput = { readonly question: string; readonly window?: number }

export const EMPTY_INDEX: Index = { next: 1, windows: [] }

export const indexKey = (sessionID: string): string => `index/${sessionID}`
export const windowKey = (sessionID: string, n: number): string => `window/${sessionID}/${n}`

/** Long text keeps its start and its end, where a request usually puts what it asks and the rule it adds. */
const clipMiddle = (text: string, max: number): string => {
  if (text.length <= max) return text

  const half = Math.floor(max / 2)

  return `${text.slice(0, half)}\n… [${text.length - 2 * half} characters left out] …\n${text.slice(-half)}`
}

const userText = (message: MessageLike): string =>
  message.content
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim()

const isNote = (text: string): boolean => text.startsWith(NOTE_HEADING)

/** The user's requests in a transcript, oldest first, leaving out earlier handoff notes. */
export function requests(messages: readonly MessageLike[]): string[] {
  return messages.flatMap((message) => {
    if (message.role !== "user") return []

    const text = userText(message)

    return text === "" || isNote(text) ? [] : [text]
  })
}

/**
 * A transcript made safe for JSON storage: text, tool calls and tool results are kept as they were; reasoning is
 * dropped (it is tied to the provider's signatures) and media becomes a placeholder naming its type.
 */
export function archivable(messages: readonly MessageLike[]): MessageLike[] {
  return messages.map((message) => ({
    ...message,
    content: message.content.flatMap((part): PartLike[] => {
      if (part.type === "reasoning") return []
      if (part.type === "media") return [{ type: "text", text: `[${mediaType(part)} omitted from the archive]` }]

      return [part]
    }),
  }))
}

/**
 * The transcript with a prompt-cache breakpoint on its last part, so later interviews of the same window read it from the
 * cache. `ttl` must match the lifetime OpenCode gives its own breakpoints: Anthropic rejects a request whose longer-lived
 * breakpoint comes after a shorter-lived one.
 */
export function withCacheBreakpoint(messages: readonly MessageLike[], ttl?: string): MessageLike[] {
  const last = messages.at(-1)
  const part = last?.content.at(-1)

  if (last === undefined || part === undefined) return [...messages]

  return [...messages.slice(0, -1), { ...last, content: [...last.content.slice(0, -1), { ...part, cache: ttl === undefined ? { type: "ephemeral" } : { type: "ephemeral", ttl } }] }]
}

/** A value as plain JSON, with any binary data that is left replaced by a placeholder. */
export function toJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) => (ArrayBuffer.isView(item) ? "[binary omitted from the archive]" : item)))
}

function mediaType(part: PartLike): string {
  const media = part.media as { source?: { mediaType?: unknown } } | undefined
  const type = media?.source?.mediaType

  return typeof type === "string" ? type : "media"
}

/** The note that stands where a summary would: pointers and the user's own words, no account of progress. */
/** `summarised`: another plugin's summary stands above the note. */
export function handoffNote(index: Index, window: Window, recent: readonly string[], idle = false, summarised = false): string {
  const earlier = window.n > 1 ? ` Windows 1 to ${window.n - 1} hold the windows before it.` : ""
  const lines = [
    `${NOTE_HEADING} (window ${window.n} archived)`,
    "",
    `${idle ? "The session sat idle past its prompt cache lifetime, so it was handed off instead of being read again in full. " : ""}The conversation goes on in a fresh context window. ${summarised ? "The summary above was written by another plugin; the window it covers is also archived word for word." : "Nothing above this note was summarised."} The user still sees the whole conversation; you see only this note and the recent messages after it.`,
    "",
    `- To recover anything not shown here (a decision and its reason, a value, an error, a file you read, something you ruled out), call \`ask_previous\` with a specific question. Window ${window.n} holds the window that just ended.${earlier}`,
    "- An archived answer records the past, not the present. Check files, git and test output before acting on it.",
    "- The handoff is not a deadline. Do not cut scope, skip verification or wrap up because it happened.",
  ]

  if (index.task !== undefined) lines.push("", "The session's first request, verbatim:", "", quote(index.task))

  if (recent.length > 0) {
    const shown = recent.slice(-MAX_REQUESTS)
    const skipped = recent.length - shown.length
    const heading = skipped > 0 ? `The user's last ${shown.length} requests in window ${window.n} (${skipped} earlier ones not shown), oldest first:` : `The user's requests in window ${window.n}, oldest first:`

    lines.push("", heading, "", ...shown.map((text, position) => `${position + 1}. ${clipMiddle(text, MAX_REQUEST_CHARS).replaceAll("\n", "\n   ")}`))
  }

  return lines.join("\n")
}

const quote = (text: string): string =>
  clipMiddle(text, MAX_TASK_CHARS)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")

/** The instruction that turns a generate call over an archived window into an interview of it. */
export function interviewPrompt(window: number, question: string): string {
  return [
    `You are answering a question from your own continuation. After the conversation above (context window ${window}), the work moved to a fresh context window that cannot see it.`,
    "Answer from the conversation above only. Quote exact values, paths, commands, errors and the user's words where they matter. Say what was decided and why, and what was tried and rejected, when it bears on the question.",
    "If the conversation above does not contain the answer, say so plainly instead of guessing. Mark anything that may have changed since, such as files or test results.",
    "",
    `Question: ${question}`,
  ].join("\n")
}

function object(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("Input must be an object.")

  return input as Record<string, unknown>
}

export function parseAskInput(input: unknown): AskInput {
  const fields = object(input)
  const question = fields.question

  if (typeof question !== "string" || question.trim() === "") throw new Error("`question` must be a non-empty string.")
  if (question.length > MAX_QUESTION_CHARS) throw new Error(`\`question\` is longer than ${MAX_QUESTION_CHARS} characters.`)
  if (fields.window === undefined) return { question: question.trim() }
  if (typeof fields.window !== "number" || !Number.isInteger(fields.window) || fields.window < 1) {
    throw new Error("`window` must be a positive whole number.")
  }

  return { question: question.trim(), window: fields.window }
}

export const firstRequest = (messages: readonly MessageLike[]): string | undefined => requests(messages)[0]

function isWindow(value: unknown): value is Window {
  if (typeof value !== "object" || value === null) return false

  const window = value as Record<string, unknown>

  return typeof window.n === "number" && typeof window.at === "number" && typeof window.messages === "number"
}

/** A stored index, or the empty one when nothing is stored. A malformed index is an error, never silently dropped. */
export function parseIndex(value: unknown): Index {
  if (value === undefined) return EMPTY_INDEX

  const index = value as { next?: unknown; task?: unknown; windows?: unknown }

  if (
    typeof index !== "object" ||
    index === null ||
    typeof index.next !== "number" ||
    (index.task !== undefined && typeof index.task !== "string") ||
    !Array.isArray(index.windows) ||
    !index.windows.every(isWindow)
  ) {
    throw new Error("The stored handoff index is malformed.")
  }

  return index.task === undefined ? { next: index.next, windows: index.windows } : { next: index.next, task: index.task, windows: index.windows }
}

/** A stored transcript; a malformed one is an error. */
export function parseWindow(value: unknown, n: number): MessageLike[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (message) =>
        typeof message === "object" && message !== null && typeof message.role === "string" && Array.isArray(message.content),
    )
  ) {
    throw new Error(`Archived window ${n} is missing or malformed.`)
  }

  return value
}
