import { expect, test } from "bun:test"
import { DEFAULT_MIN_TOKENS, IdleWatch, parseDuration, parseOptions } from "../src/idle.ts"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** An idle watch on a clock the test winds by hand. */
function harness(eligible = true) {
  const handed: string[] = []
  const timers: Array<{ run: () => void; ms: number; live: boolean }> = []
  let answer = eligible
  let hold: Promise<void> | undefined

  const watch = new IdleWatch(
    {
      eligible: async () => {
        await hold
        return answer
      },
      handOff: async (sessionID) => void handed.push(sessionID),
      later: (run, ms) => {
        const timer = { run, ms, live: true }

        timers.push(timer)

        return () => {
          timer.live = false
        }
      },
    },
    61 * 60_000,
  )

  return {
    watch,
    handed,
    timers,
    setEligible: (value: boolean) => {
      answer = value
    },
    holdEligibility: () => {
      let release = () => {}
      hold = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    },
    /** The idle period passes. */
    async elapse() {
      for (const timer of timers.filter((candidate) => candidate.live)) {
        timer.live = false
        timer.run()
      }

      await settle()
    },
  }
}

test("a prompted session that goes idle is handed off once the idle period passes", async () => {
  const { watch, handed, timers, elapse } = harness()

  watch.prompted("ses_a")
  watch.busy("ses_a")
  watch.idle("ses_a")

  expect(timers.map((timer) => timer.ms)).toEqual([61 * 60_000])
  expect(handed).toEqual([])

  await elapse()

  expect(handed).toEqual(["ses_a"])
})

test("work before the period ends restarts the clock", async () => {
  const { watch, handed, timers, elapse } = harness()

  watch.prompted("ses_a")
  watch.idle("ses_a")
  watch.busy("ses_a")

  expect(timers.filter((timer) => timer.live)).toEqual([])

  watch.idle("ses_a")
  await elapse()

  expect(handed).toEqual(["ses_a"])
})

test("a session nobody prompted since its last idle handoff is left alone", async () => {
  const { watch, handed, elapse } = harness()

  watch.idle("ses_a")
  await elapse()

  expect(handed).toEqual([])

  watch.prompted("ses_a")
  watch.idle("ses_a")
  await elapse()
  // The handoff's own compaction ends in an idle event too.
  watch.idle("ses_a")
  await elapse()

  expect(handed).toEqual(["ses_a"])
})

test("an ineligible session is not handed off and stays a candidate", async () => {
  const { watch, handed, setEligible, elapse } = harness(false)

  watch.prompted("ses_a")
  watch.idle("ses_a")
  await elapse()

  expect(handed).toEqual([])

  setEligible(true)
  watch.idle("ses_a")
  await elapse()

  expect(handed).toEqual(["ses_a"])
})

test("a session that wakes while eligibility is checked is not handed off", async () => {
  const { watch, handed, holdEligibility, elapse } = harness()
  const release = holdEligibility()

  watch.prompted("ses_a")
  watch.idle("ses_a")
  await elapse()
  watch.busy("ses_a")
  release()
  await settle()

  expect(handed).toEqual([])
})

test("a forgotten session's timer is cancelled", async () => {
  const { watch, handed, timers, elapse } = harness()

  watch.prompted("ses_a")
  watch.idle("ses_a")
  watch.forget("ses_a")
  await elapse()

  expect(timers.filter((timer) => timer.live)).toEqual([])
  expect(handed).toEqual([])
})

test("options: durations, minutes, off, and defaults", () => {
  expect(parseDuration("61m")).toBe(61 * 60_000)
  expect(parseDuration("1h")).toBe(3_600_000)
  expect(parseDuration("1.5h")).toBe(5_400_000)
  expect(parseDuration("90s")).toBe(90_000)
  expect(parseDuration(6)).toBe(360_000)
  expect(parseDuration("off")).toBeUndefined()
  expect(parseDuration(false)).toBeUndefined()
  expect(parseDuration(0)).toBeUndefined()
  expect(() => parseDuration("soon")).toThrow(new Error('idleAfter must be a duration such as "61m" or "1h", minutes as a number, or "off"; got "soon".'))
  const haiku = { providerID: "anthropic", id: "claude-haiku-5-5" }

  expect(parseOptions({})).toEqual({ afterMs: 61 * 60_000, minTokens: DEFAULT_MIN_TOKENS, askModel: haiku })
  expect(parseOptions({ idleAfter: "6m", minTokens: 5_000, askModel: "openai/gpt-6-mini" })).toEqual({ afterMs: 360_000, minTokens: 5_000, askModel: { providerID: "openai", id: "gpt-6-mini" } })
  expect(parseOptions({ idleAfter: "off", minTokens: -1, askModel: "session" })).toEqual({ afterMs: undefined, minTokens: DEFAULT_MIN_TOKENS, askModel: undefined })
  expect(() => parseOptions({ askModel: "haiku" })).toThrow('askModel must be "provider/model" such as "anthropic/claude-haiku-5-5", or "session"; got "haiku".')
})
