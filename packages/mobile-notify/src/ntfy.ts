import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const NTFY_URL = (process.env.OPENCODE_NTFY_URL ?? "https://ntfy.stjhn.xyz/opencode").replace(/\/+$/, "")

/** Token from OPENCODE_NTFY_TOKEN, else ~/.local/share/opencode/ntfy-token. No token, no fallback. */
function loadToken(): string | undefined {
  const fromEnv = process.env.OPENCODE_NTFY_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    return readFileSync(join(homedir(), ".local/share/opencode/ntfy-token"), "utf8").trim() || undefined
  } catch {
    return undefined
  }
}

// ntfy header values must be single-line ASCII; keep any unicode in the body.
function headerSafe(text: string, max = 100): string {
  return text.replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7E]/g, "").trim().slice(0, max) || "OpenCode"
}

export type NtfyMessage = { title: string; body: string; tags: string; priority: "default" | "high" }

/** Publishes to ntfy, for when no phone is paired or the relay refuses. */
export async function publishNtfy(message: NtfyMessage, signal?: AbortSignal): Promise<boolean> {
  const token = loadToken()
  if (!token) return false
  try {
    const response = await fetch(NTFY_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Title: headerSafe(message.title),
        Tags: message.tags,
        Priority: message.priority,
      },
      body: message.body,
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(5_000)]),
    })
    return response.ok
  } catch {
    return false
  }
}
