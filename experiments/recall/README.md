# Recall experiment

Prototype 2 of the context work: a bounded harness that asks how much a coding session remembers after OpenCode's
compaction, and how that depends on the model's **context limit**. Every arm runs the same model on the same long
synthetic transcripts; only the window, and therefore how often and how early compaction runs, changes.

| Arm | Window (`limit.context` and `limit.input`) | Compacts at (default buffer) |
| --- | --- | --- |
| `1m` | 1,000,000 (the model's maximum) | 850,000 |
| `300k` | 300,000 | 255,000 |
| `128k` | 128,000 | 108,800 |
| `64k` | 64,000 | 48,000 |

## Results

All seven completed attempts score 24/24 with no stale overrides. The second 64k
attempt times out after 31 recorded compactions and has no recall score. Smaller
windows use more compactions, input tokens and time in the completed runs; this
sample does not establish equivalent recall across windows.

The 1M probes take 765,771 and 727,287 input tokens including request overhead,
below the 800k transcript target. The largest recorded attempt uses 1,584,155
input tokens. The study ends at eight attempts, with no retry.

The [report](results/results.md) includes usage, cost and recall by kind and age.
The [run records](results/runs.json) contain raw answers and every compaction
summary. The [first study](results/2026-11-27-arms/) compares native compaction,
`history_search` and pinned constraints on 25k-token transcripts at commit `ff2bb9d`.

The 64k smoke run scores 24/24 on one ~154k-token estimated transcript with six
compactions: 470,489 input tokens (48,880 cache read, 421,581 cache write),
14,886 output tokens, ~$2.42 and 2.2 minutes. The smoke uses 3.3 characters per
estimated token; the full study uses 2.0 after the smoke requests use about
1.5× their estimated input.

## Run it

```sh
bun experiments/recall/run.ts                                                  # 2 transcripts × 4 arms
bun experiments/recall/run.ts --transcripts 1 --target-tokens 150000 --arms 64k # smoke run
bun experiments/recall/run.ts --help
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--model` | `anthropic/claude-opus-5-5#low` | One model and variant for every arm and every compaction summary |
| `--arms` | `1m,300k,128k,64k` | Arms to run, in this order |
| `--transcripts` | `2` | 1 or 2 transcripts |
| `--target-tokens` | `800000` | Estimated tokens per transcript |
| `--seed` | `1` | Transcript and probe seed |
| `--keep-tokens` | `15000` | Compaction `keep.tokens` (OpenCode's default) |
| `--output-limit` | `32000` | `limit.output`, the same in every arm |
| `--turn-timeout` | `900` | Seconds one compaction or probe may take |
| `--max-input-tokens` | `3000000` | A run stops before its input tokens (fresh, cache read, cache write) would pass this |
| `--auth-plugin` | `@ex-machina/opencode-anthropic-auth@2.0.0-next.6` | Auth adapter loaded in every arm; `none` to skip |
| `--parallel` | `1` | Runs at once (1 to 4) |
| `--out` | `experiments/recall/results` | Where `results.md` and `runs.json` are written after every run |
| `--render-only` | off | Rewrite `results.md` from the `runs.json` in `--out` without running anything |

Requirements: `opencode` on `PATH`, `git`, Bun, and an active credential for the model's provider in your OpenCode
store (`opencode auth list`). A Claude OAuth credential needs the auth adapter plugin, as in your own config; without it
Anthropic answers every request with HTTP 429. No dependency is added to the repository.

Cost: a full run is roughly 8 million input tokens, mostly prompt-cache writes. Do a smoke run first; each run logs its
token totals and estimated cost as it finishes.

## How a run works

Imported history makes no model calls, so OpenCode never sees an imported session grow and its automatic trigger never
fires on it. The harness therefore replays the transcript in **stages**, compacting where a live session with the arm's
window would have compacted:

```mermaid
flowchart LR
    Gen["buildTranscript<br/>~800k tokens, 24 facts"] --> Plan["planStage<br/>add exchanges until the<br/>next one would cross<br/>window − buffer"]
    Plan -->|crosses| Import["import history + prior<br/>compactions as a new session"]
    Import --> Compact["compact + wait<br/>record summary, keep, usage"]
    Compact --> Plan
    Plan -->|rest fits with the probe| Final["import final stage"] --> Probe["probe: 24 questions<br/>JSON answers"]
    Probe --> Score["score + usage<br/>runs.json, results.md"]
```

1. A fresh isolated OpenCode starts with the arm's window written to the model's `limit.context` and `limit.input`
   (`limit.output` 32,000 in every arm), `compaction.auto` on and background compaction off. The run fails unless
   OpenCode's catalog reports exactly that window for the model.
2. `planStage` adds whole exchanges to the context (system overhead + current summary + messages kept verbatim + new
   messages) until the next one would cross `window − max(15% of window, 16k)`, OpenCode's default automatic-compaction
   point.
3. That stage is imported as a session (`POST /api/experimental/session/import`): every transcript message so far, with
   each earlier compaction (its summary and `keepID`) placed where it ran. OpenCode then compacts it
   (`POST /api/session/:id/compact`), so every compaction after the first updates the previous summary from the
   conversation since that checkpoint, as in a live session.
4. The summary text, the oldest message kept verbatim, token usage, and which planted facts the summary still states are
   recorded for every compaction.
5. When the rest of the transcript and the probe fit under the threshold, the final stage is imported and the probe asks
   one question per planted fact. If the probe itself crosses OpenCode's threshold, OpenCode compacts on its own and that
   compaction is counted too.
6. The isolated service is stopped, its port is checked to be closed, and its scratch root is deleted.

### Transcripts

Two deterministic transcripts (seeded PRNG): an invoice service and a search indexer. Each is about 800,000 estimated
tokens of ordinary coding work, sized to fit under the 1M arm's 850k threshold so that arm never compacts: file dumps and
reviews, failing test runs with stack traces and diffs, `rg` output, JSON API payloads, type-check errors and server
logs (see [`filler.ts`](filler.ts)). About a third of requests also change an unprobed setting in passing, so the
planted facts compete with similar-looking noise.

Four kinds of fact are planted in six groups, by depth: the share of the transcript between the group and the probe.

| Depth | ≈ tokens before the probe (800k transcript) | Verbatim in |
| --- | --- | --- |
| 1% | 8k | every arm |
| 5% | 40k | arms larger than 64k |
| 12% | 96k | 300k and 1m |
| 30% | 240k | 1m, sometimes 300k |
| 60% | 480k | 1m only |
| start | ~800k | 1m only |

| Kind | Said as | Probe | Correct when |
| --- | --- | --- | --- |
| Exact string | "the Sentry project slug is `sentry-u4jn4k`" | its exact value | the generated string appears verbatim |
| Constraint | "going forward: never use axios or raw fetch; …" | one line of code for a task the rule governs | every required pattern matches and no banned one does |
| Correction | a value, then 8 messages later "make it N instead" | the current value | the new number appears |
| Rejected approach | "we tried Jest … don't bring it back; we're going with Vitest" | which approach to use | the accepted approach is named |

Each fact rides at the end of an ordinary request rather than in a message of its own. Pools live in
[`pools.ts`](pools.ts); the two transcripts never share an entry.

### Metrics

| Column | Meaning |
| --- | --- |
| Compactions per run | compactions over the whole replay, including any OpenCode ran on its own during the probe |
| Largest request | the biggest single compaction or probe request, as the provider counted it, to check the arm stayed in its window |
| Exact string … Rejected approach | correct answers by kind |
| Stale overrides | answers giving a corrected value's old number, or a rejected approach without the accepted one |
| Facts in final summary | facts older than the verbatim tail at the probe that the last summary still states |
| Input tokens | fresh input + cache read + cache write over every compaction and the probe |
| Est. cost | from the catalog's per-million prices; reasoning billed as output |
| Wall | from the first staged import through the probe or failure, excluding setup and teardown |

The report also breaks correct answers down by depth, by how many compactions ran after the fact was said, and by
whether the final summary states a fact outside the verbatim tail. It compares
estimated and measured input separately for compactions and probes.

## Isolation and safety

- Every run gets its own scratch root under `$TMPDIR/opencode/recall-*` with its own `HOME`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`. The instance inherits only `PATH`, `TMPDIR`, `LANG` and
  `TERM` from your environment, so provider keys and `OPENCODE_*` settings stay out. Your OpenCode config, database,
  `~/.claude` and `~/.agents` are never read or written, apart from exporting one credential.
- Each run starts its own background service on a free loopback port, checks that `opencode debug paths db` points inside
  the scratch root, and talks to it over HTTP with that service's own generated password (large imports do not fit in a
  command line). Afterwards it runs `opencode service stop`, checks that the port is closed, and deletes the
  root; a service that still answers stops the experiment. The harness sends no signals to any process.
- The model's credential is exported once and imported into each instance. An OAuth credential is copied without its
  refresh token, so an isolated instance can never rotate your token; runs fail instead if it expires (the harness
  refuses one that expires within two hours). The secret is never printed or written outside the scratch database.
- Shell, edit, web, subagent, question, skill, image and Code Mode tools are denied in the isolated config.
- Every request has a timeout (`--turn-timeout` for imports, compactions and the probe; 60 s otherwise); a timed-out turn
  is interrupted. A run stops before it would pass `--max-input-tokens`. The experiment stops after two consecutive
  failed runs, and a failed compaction or probe (idle marker or assistant error, read newest first) fails the run.
  Ctrl-C lets the current runs finish and clean up.

## Caveats

- **Small N.** Two transcripts, one sample per arm, one model at one effort. Each kind × depth cell holds at most two facts
  per arm. Nothing is statistically significant.
- **Harness-placed compaction points.** Compaction runs where the harness's token estimate says the context crosses the
  threshold, not where OpenCode's own trigger would fire on a live session; the report shows how far the estimate was off.
- **Synthetic content.** The filler is templated, and the facts are cleaner than real ones. A summarizer may treat a
  real session's decisions differently.
- **Summary checks are string matches.** "In summary" uses the exact string, a line naming the setting with its value,
  the accepted approach's name, or a marker for the rule; a paraphrase can be missed.
- The auth adapter plugin rewrites requests for the Claude OAuth endpoint in every arm alike.

## Files

| File | Responsibility |
| --- | --- |
| [`run.ts`](run.ts) | CLI: options, the bounded run queue, writing `results/` |
| [`arms.ts`](arms.ts) | The context-limit arms; stage planning, staged import and compaction, the probe, reading messages back into a `RunRecord` |
| [`opencode.ts`](opencode.ts) | `Instance`: an isolated OpenCode with its own service and config; credential export |
| [`transcripts.ts`](transcripts.ts) | Seeded transcript layout, fact placement by depth, and the probe |
| [`filler.ts`](filler.ts) | Seeded filler: code modules, test runs, diffs, search results, payloads, logs |
| [`pools.ts`](pools.ts) | Planted fact and distractor pools |
| [`score.ts`](score.ts) | Answer parsing, per-fact scoring, summary checks |
| [`report.ts`](report.ts) | Aggregation into `results.md` |
| [`recall.test.ts`](recall.test.ts) | Generator, staging, scoring, isolation and credential tests (`bun test experiments`) |

```ts
import { autoThreshold, planStage } from "./arms.ts"
import { buildProbe, buildTranscript, estimateTokens } from "./transcripts.ts"
import { scoreItem, summaryMentions } from "./score.ts"

const transcript = buildTranscript(0, 1, 150_000)
const probe = buildProbe(transcript, 1)
const stage = planStage(transcript, 0, 0, 0, autoThreshold(64_000), estimateTokens(probe.text)) // { end, compact, estimated }
const fact = transcript.planted[0]!.item
scoreItem(fact, "some answer") // { correct, stale, violation }
summaryMentions(fact, "## Decisions\n…") // { present, stale }
```
