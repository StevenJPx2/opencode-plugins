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

## Run it

```sh
bun experiments/handoff/run.ts                       # one transcript, both sides
bun experiments/handoff/run.ts --transcripts 2 --sides handoff --window 128000 --keep-tokens 4000
```

The requirements and isolation are those of the [recall experiment](../recall#isolation-and-safety). A run costs
about $0.50 to $1.10 per side and transcript.
