// An isolated OpenCode for one experiment run: its own XDG config, data, state
// and cache under a scratch root, its own background service on a free port,
// a scratch HOME (so ~/.claude and ~/.agents instructions and skills stay
// out), and one model credential copied in from the user's store. Nothing here
// reads or writes the user's OpenCode configuration or database.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface ModelRef { readonly providerID: string; readonly id: string; readonly variant?: string }

/** Parses `provider/model` or `provider/model#variant`. */
export function parseModel(text: string): ModelRef {
  const [path = "", variant, extra] = text.split("#")
  const slash = path.indexOf("/")
  if (slash <= 0 || slash === path.length - 1 || extra !== undefined || variant === "") throw new Error(`model must be provider/model[#variant], got "${text}"`)
  const ref = { providerID: path.slice(0, slash), id: path.slice(slash + 1) }
  return variant === undefined ? ref : { ...ref, variant }
}

export const modelName = (model: ModelRef) => `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`

const CLI_TIMEOUT_MS = 60_000
const SHORT_API_TIMEOUT_MS = 60_000

/**
 * Tools the probe never needs; denied so a run cannot touch files, the network
 * or other agents. Denying `execute` turns Code Mode off, so plugin tools are
 * called directly and each call is counted under its own name.
 */
const DENIED_ACTIONS = ["shell", "edit", "webfetch", "websearch", "subagent", "question", "skill", "generate_image", "external_directory", "execute"]

export interface InstanceOptions {
  readonly scratch: string
  readonly model: ModelRef
  /** Package names or paths, or `{ package, options }` for a plugin that takes options. */
  readonly plugins: readonly (string | { readonly package: string; readonly options?: Readonly<Record<string, unknown>> })[]
  readonly keepTokens: number
  /** Context window for this run, written to the model's `limit.context` and `limit.input`. */
  readonly contextLimit: number
  /** Output limit written beside it, the same in every arm. */
  readonly outputLimit: number
  /** Ceiling for one blocking API call, such as waiting for a reply. */
  readonly turnTimeoutMs: number
  /** Compaction settings laid over the defaults, such as `{ background: true, buffer: "65%" }`. */
  readonly compaction?: Readonly<Record<string, unknown>>
  /** Settings for the model's provider, such as `{ cache: { ttl: "1h" } }`. */
  readonly providerSettings?: Readonly<Record<string, unknown>>
  /** Actions to allow out of the ones denied by default, such as "question". */
  readonly allow?: readonly string[]
}

export class Instance {
  readonly root: string
  readonly work: string
  private readonly env: Record<string, string>
  private started = false
  private origin = ""
  private authorization = ""

  constructor(private readonly options: InstanceOptions) {
    this.root = mkdtempSync(join(options.scratch, "run-"))
    this.work = join(this.root, "work")
    this.env = isolatedEnv(this.root)
    writeConfig(this.root, options)
    mkdirSync(this.work)
    git(this.work, ["init", "-q"])
    git(this.work, ["-c", "user.name=recall", "-c", "user.email=recall@example.invalid", "commit", "-q", "--allow-empty", "-m", "scratch"])
  }

  start(credential?: string): void {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
    const port = probe.port!
    probe.stop(true)
    this.cli(["service", "set", "hostname", "127.0.0.1"])
    this.cli(["service", "set", "port", String(port)])
    this.cli(["service", "start"])
    this.started = true
    const db = this.cli(["debug", "paths", "db"])
    if (!db.startsWith(this.root)) throw new Error(`isolation failed: database is ${db}`)
    // The isolated service's own password, generated for this scratch root; it guards nothing of the user's.
    const service = JSON.parse(readFileSync(join(this.root, "config", "opencode", "service.json"), "utf8")) as { port: number; password?: string }
    if (service.port !== port || !service.password) throw new Error("isolated service config has no password or a different port")
    this.origin = `http://127.0.0.1:${port}`
    this.authorization = `Basic ${btoa(`opencode:${service.password}`)}`
    if (credential !== undefined) this.cli(["auth", "import"], CLI_TIMEOUT_MS, credential)
  }

  /** Stops only this run's service, checks that its port no longer answers, and deletes its scratch root. */
  async dispose(): Promise<string | undefined> {
    let problem: string | undefined
    if (this.started) {
      try {
        this.cli(["service", "stop"])
        if (await this.reachable()) problem = `isolated service at ${this.origin} still answers after service stop`
      } catch (error) {
        problem = `could not stop the isolated service: ${String(error)}`
      }
      this.started = false
    }
    rmSync(this.root, { recursive: true, force: true })
    if (problem) console.error(problem)
    return problem
  }

  private async reachable(): Promise<boolean> {
    if (!this.origin) return false
    try {
      await fetch(`${this.origin}/api/info`, { headers: { authorization: this.authorization }, signal: AbortSignal.timeout(5_000) })
      return true
    } catch {
      return false
    }
  }

  async api<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = SHORT_API_TIMEOUT_MS): Promise<T> {
    return (await this.response<{ data: T }>(method, path, body, timeoutMs))?.data as T
  }

  /** The whole response body, for endpoints whose cursor sits beside `data`. Large bodies go over HTTP, not argv. */
  async response<T>(method: string, path: string, body?: unknown, timeoutMs = SHORT_API_TIMEOUT_MS): Promise<T | undefined> {
    if (!this.origin) throw new Error("instance not started")
    const response = await fetch(`${this.origin}${path}`, {
      method,
      headers: { authorization: this.authorization, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${path.split("?")[0]} → HTTP ${response.status}: ${text.slice(0, 500)}`)
    return text ? (JSON.parse(text) as T) : undefined
  }

  /** Blocking calls such as waiting for a turn get the turn timeout. */
  get turnTimeoutMs(): number {
    return this.options.turnTimeoutMs
  }

  private cli(args: readonly string[], timeout = CLI_TIMEOUT_MS, input?: string): string {
    const result = spawnSync("opencode", args, { cwd: this.work, env: this.env, timeout, input, maxBuffer: 64 << 20, encoding: "utf8" })
    if (result.error) throw new Error(`opencode ${args.slice(0, 3).join(" ")}: ${result.error.message}`)
    if (result.status !== 0) throw new Error(`opencode ${args.slice(0, 3).join(" ")} exited ${result.status}: ${result.stderr.slice(0, 500)}`)
    return result.stdout.trim()
  }
}

/** A run must finish well before a copied access token expires. */
const MIN_TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000

interface StoredCredential { integrationID: string; active: boolean; value: { type?: string; expires?: number; refresh?: string } }

/**
 * Reads the provider's active credential from the user's store for this run.
 * An API key is copied as is. An OAuth credential is copied without its
 * refresh token, so the isolated instance can never rotate (and thereby
 * revoke) the user's own token; it fails instead once the access token
 * expires. The secret stays in memory and is never printed.
 */
export function exportCredential(providerID: string, now = Date.now(), minLifetimeMs = MIN_TOKEN_LIFETIME_MS): { credential: string; expires?: number } {
  const result = spawnSync("opencode", ["auth", "export", providerID], { timeout: CLI_TIMEOUT_MS, maxBuffer: 1 << 20, encoding: "utf8" })
  if (result.error || result.status !== 0) throw new Error(`could not export the ${providerID} credential (exit ${result.status})`)
  const entry = accessOnly(JSON.parse(result.stdout) as StoredCredential[], providerID, now, minLifetimeMs)
  return { credential: JSON.stringify([entry]), expires: entry.value.expires }
}

/** A run of a few minutes can pass a shorter `minLifetimeMs` than the two hours a full study needs. */
export function accessOnly(entries: readonly StoredCredential[], providerID: string, now: number, minLifetimeMs = MIN_TOKEN_LIFETIME_MS): StoredCredential {
  const entry = entries.find(candidate => candidate.integrationID === providerID && candidate.active)
  if (!entry) throw new Error(`no active credential for ${providerID}`)
  if (entry.value.type === "key") return entry
  if (entry.value.type !== "oauth") throw new Error(`unsupported ${providerID} credential type ${entry.value.type}`)
  if ((entry.value.expires ?? 0) < now + minLifetimeMs) throw new Error(`the ${providerID} access token expires within ${Math.round(minLifetimeMs / 60_000)} minutes; refresh it in OpenCode first`)
  return { ...entry, value: { ...entry.value, refresh: "" } }
}

/** The only variables an isolated instance inherits; provider keys and OPENCODE_* settings stay out. */
export const INHERITED_ENV = ["PATH", "TMPDIR", "LANG", "TERM"] as const

export function isolatedEnv(root: string, source: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of INHERITED_ENV) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  mkdirSync(join(root, "home"), { recursive: true })
  return { ...env, HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache") }
}

export function instanceConfig(options: Omit<InstanceOptions, "scratch" | "turnTimeoutMs">) {
  const limit = { context: options.contextLimit, input: options.contextLimit, output: options.outputLimit }
  return {
    $schema: "https://opencode.ai/config.json",
    model: `${options.model.providerID}/${options.model.id}`,
    plugins: options.plugins,
    providers: { [options.model.providerID]: { ...(options.providerSettings ? { settings: options.providerSettings } : {}), models: { [options.model.id]: { limit } } } },
    compaction: { auto: true, background: false, keep: { tokens: options.keepTokens }, ...options.compaction },
    permissions: DENIED_ACTIONS.filter(action => !options.allow?.includes(action)).map(action => ({ action, resource: "*", effect: "deny" })),
  }
}

function writeConfig(root: string, options: InstanceOptions): void {
  const dir = join(root, "config", "opencode")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify(instanceConfig(options), null, 2))
}

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync("git", args, { cwd, timeout: CLI_TIMEOUT_MS, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`)
}
