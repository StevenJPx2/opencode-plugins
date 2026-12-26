const UNITS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const

export const DEFAULT_IDLE_AFTER = "61m"
export const DEFAULT_MIN_TOKENS = 20_000
export const DEFAULT_ASK_MODEL = "anthropic/claude-haiku-5-5"

export type ModelChoice = { readonly providerID: string; readonly id: string }

export type IdleOptions = {
  /** How long a session sits idle before it is handed off; undefined turns idle handoff off. */
  readonly afterMs: number | undefined
  /** Contexts smaller than this, estimated, are cheap to read again uncached and are left alone. */
  readonly minTokens: number
  /** The model that answers ask_previous; undefined uses the session's own model. */
  readonly askModel?: ModelChoice | undefined
}

/** "provider/model"; "session", "off" and false keep the session's own model. */
export function parseModel(value: unknown): ModelChoice | undefined {
  if (value === false || value === "off" || value === "session") return undefined

  const match = typeof value === "string" ? /^([^/\s]+)\/(\S+)$/.exec(value.trim()) : null

  if (match === null) throw new Error(`askModel must be "provider/model" such as "${DEFAULT_ASK_MODEL}", or "session"; got ${JSON.stringify(value)}.`)

  return { providerID: match[1] as string, id: match[2] as string }
}

/** A duration such as "61m", "1h" or "90s"; "off", false and 0 turn idle handoff off. */
export function parseDuration(value: unknown): number | undefined {
  if (value === false || value === "off" || value === 0 || value === "0") return undefined
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value * UNITS.m

  const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim()) : null

  if (match === null) throw new Error(`idleAfter must be a duration such as "61m" or "1h", minutes as a number, or "off"; got ${JSON.stringify(value)}.`)

  return Number(match[1]) * UNITS[match[2] as keyof typeof UNITS]
}

/** The plugin's options from opencode.jsonc, each falling back to its default. */
export function parseOptions(options: Readonly<Record<string, unknown>>): IdleOptions {
  const minTokens = options.minTokens

  return {
    afterMs: parseDuration(options.idleAfter ?? DEFAULT_IDLE_AFTER),
    minTokens: typeof minTokens === "number" && Number.isInteger(minTokens) && minTokens >= 0 ? minTokens : DEFAULT_MIN_TOKENS,
    askModel: parseModel(options.askModel ?? DEFAULT_ASK_MODEL),
  }
}

export type IdleHost = {
  /** Whether the session is worth handing off now: one of this location's top-level sessions with a large context. */
  readonly eligible: (sessionID: string) => Promise<boolean>
  readonly handOff: (sessionID: string) => Promise<void>
  /** Runs `run` after `ms`; the returned function cancels it. */
  readonly later: (run: () => void, ms: number) => () => void
}

type State = { cancel?: () => void; epoch: number; prompted: boolean }

/**
 * Hands a session off once it has sat idle past the prompt cache's lifetime. The next request would read the whole
 * context again at the uncached price; after a handoff it reads only the note and the recent messages. A handoff costs
 * no model call, so doing it while nobody waits is free. Only a session the user prompted since its last idle handoff
 * qualifies, so a quiet session is handed off once, not over and over.
 */
export class IdleWatch {
  readonly #host: IdleHost
  readonly #afterMs: number
  readonly #sessions = new Map<string, State>()

  constructor(host: IdleHost, afterMs: number) {
    this.#host = host
    this.#afterMs = afterMs
  }

  #state(sessionID: string): State {
    const known = this.#sessions.get(sessionID)

    if (known !== undefined) return known

    const created: State = { epoch: 0, prompted: false }

    this.#sessions.set(sessionID, created)

    return created
  }

  #cancel(state: State): void {
    state.cancel?.()
    delete state.cancel
    state.epoch += 1
  }

  /** The user sent a prompt. */
  prompted(sessionID: string): void {
    this.#state(sessionID).prompted = true
  }

  /** The session started work: the idle clock stops. */
  busy(sessionID: string): void {
    this.#cancel(this.#state(sessionID))
  }

  /** The session finished work: the idle clock starts again from now. */
  idle(sessionID: string): void {
    const state = this.#state(sessionID)

    this.#cancel(state)

    if (!state.prompted) return

    const epoch = state.epoch

    state.cancel = this.#host.later(() => void this.#fire(sessionID, state, epoch), this.#afterMs)
  }

  /** The session is waiting on the user to answer a question: to the cache it is idle, so the clock starts. */
  waiting(sessionID: string): void {
    this.idle(sessionID)
  }

  /** The user answered or dismissed the question; answering counts as being there, like a prompt. */
  answered(sessionID: string, replied: boolean): void {
    const state = this.#state(sessionID)

    this.#cancel(state)

    if (replied) state.prompted = true
  }

  forget(sessionID: string): void {
    const state = this.#sessions.get(sessionID)

    if (state !== undefined) this.#cancel(state)

    this.#sessions.delete(sessionID)
  }

  async #fire(sessionID: string, state: State, epoch: number): Promise<void> {
    delete state.cancel

    if (state.epoch !== epoch || !(await this.#host.eligible(sessionID))) return
    // The session woke while eligibility was being checked.
    if (state.epoch !== epoch) return

    state.prompted = false

    await this.#host.handOff(sessionID)
  }
}
