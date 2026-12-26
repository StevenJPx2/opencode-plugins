# Handoff experiment

Compares OpenCode's native compaction with the [handoff plugin](../../packages/handoff) across one context boundary.
It reuses the [recall experiment](../recall)'s isolated OpenCode, synthetic transcripts, probe and scoring.

Each run imports a transcript that fills the window to just under OpenCode's compaction threshold, compacts once, and
then asks one question per planted fact (24). On the native side the facts live only in the summary. On the handoff
side they are only in the archive, which the agent reaches with `ask_previous`. Both sides keep the same recent
messages.

## Results

`anthropic/claude-opus-5-5#low`, 128k window, `keep.tokens` 4,000, OpenCode 2.5.1, two transcripts of about 104k
tokens each ([results](results/results.md), [run records](results/runs.json)):

| Side | Transcript | Correct | Outside the kept tail | `ask_previous` calls | Compaction cost | Session cost | Wall s |
| --- | --- | --- | --- | --- | --- | --- | --- |
| native | 1 | 24/24 | 24/24 | 0 | $0.59 | $0.64 | 31 |
| handoff | 1 | 24/24 | 24/24 | 1 | $0.00 | $0.64 | 36 |
| native | 2 | 24/24 | 22/22 | 0 | $0.49 | $0.54 | 33 |
| handoff | 2 | 23/24 | 21/22 | 20 | $0.00 | $1.08 | 137 |

- The handoff side's one miss is a stale override: for a value corrected later in the conversation, it gave the old one.
- The handoff costs nothing at the boundary and pays per question instead. One batched question cost the same as
  the native summary. Twenty separate questions cost about twice as much: 1.78M tokens were read from the cache, and the
  window was written to it only once.
- The native summaries kept all 24 facts. At this size and on this model, the summary loses nothing that the archive
  wins back.

Four runs say nothing about statistical significance. The test also favours summaries: one boundary, short facts, and
a probe that asks for them directly. Posthorse's gains came from long unattended tasks over many boundaries, where
summaries dropped rules and weakened the end condition.

## Live runs: many handoffs in one session

`live.ts` imports nothing. It grows one real session prompt by prompt (each user message of the transcript, with "reply
with only: ok") until OpenCode compacts on its own, many times. It uses the compaction settings of the author's config:
background compaction on, `buffer: "65%"` (compact at about 35% of the window), and the default `keep.tokens` of 15,000.
The window is 64k. Then it asks the same 24 questions.

**Long session**: 105 prompts, ≈303k tokens ([results](results-live/results.md)):

| Side | Compactions | Correct | Session cost | Wall min |
| --- | --- | --- | --- | --- |
| native | 30 | 24/24 | $6.82 | 24.3 |
| handoff | 18 | 24/24 | $2.64 | 4.6 |

**Short sessions**: 35 or 36 prompts, ≈105k tokens, five to nine compactions ([runs](results-live/short)):

| Run | Native | Handoff |
| --- | --- | --- |
| 1 | 24/24, $0.82 | 23/24, $1.22 |
| 2 | – | 21/24, $1.08 |
| 3 | 24/24, $0.80 | 24/24, $1.19 |
| 4 | 24/24, $0.79 | 24/24, $1.08 |
| 5 (transcript 2) | 24/24, $2.00 | 24/24, $0.94 |

- Both sides answer about equally well. Native got all 120 right; handoff got 140 of 144. Handoff's four misses
  came in runs 1 and 2: three of the newest facts, one of them a stale correction. Runs 3 to 5 and the long run had none.
  A dump of the model's context in run 3 showed the newest facts there word for word. Runs 1 and 2 recorded no
  context, so it is unknown whether those facts were missing or misread.
- Handoff gets cheaper as the session grows. Native writes a summary at every boundary (188k output tokens over the
  long run) and fills the window again sooner, so it compacted 30 times to handoff's 18. Handoff pays per question
  instead, and those questions mostly read the archive from the cache.
- On short sessions native usually costs less, except in run 5, where native's agent spent tokens searching the empty
  work folder.
- Every handoff wrote its note, and every one kept the recent messages, background compaction included. The agent
  found facts many windows back by asking each window in turn.

The long run used the note after two changes: long requests keep their start and end, and the first request is capped at
2,000 characters. The short runs used the earlier note.

```sh
bun experiments/handoff/live.ts --target-tokens 100000 --window 64000          # short: both sides, about $2
bun experiments/handoff/live.ts --target-tokens 300000 --window 64000          # long: about $10, 25 min
```

## Idle handoff check

`idle.ts` checks [idle handoff](../../packages/handoff#idle-handoff) live in about three minutes, for about $0.20. It
prints PASS or FAIL for each step: no compaction before the idle period, one model-free handoff after it, no turn
started by itself, and the first message's fact still answered afterwards.

```sh
bun experiments/handoff/idle.ts
```

`ask.ts` does the same with `settings.cache.ttl: "1h"` on the provider, then has the agent call `ask_previous` twice. Before
the fix both calls failed with Anthropic's `cache_control.ttl` ordering error; after it both complete. It prints the
model, tokens and cost of each question; `ASK_MODEL=session` has the session's model answer instead of Haiku.

```sh
bun experiments/handoff/ask.ts
```

`question.ts` has the agent ask a question with the question tool and answers it after `idleAfter` has passed. The
handoff runs at the answer, before the next model call, and the turn goes on from the note. `BACKGROUND=1` turns
background compaction on; OpenCode then writes the note ahead of time and it does not say the session sat idle.

```sh
bun experiments/handoff/question.ts
```

## Run it

```sh
bun experiments/handoff/run.ts                       # one transcript, both sides
bun experiments/handoff/run.ts --transcripts 2 --sides handoff --window 128000 --keep-tokens 4000
```

The requirements and isolation are those of the [recall experiment](../recall#isolation-and-safety). A run costs
about $0.50 to $1.10 per side and transcript.
