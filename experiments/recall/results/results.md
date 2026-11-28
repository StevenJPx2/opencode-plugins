# Recall experiment results: context limits

- Date: 2026-11-28
- Model: `anthropic/claude-opus-5-5#low` in every arm and for every compaction summary, OpenCode v2.4.1
- Transcripts: 542 messages, ≈802k estimated tokens; 576 messages, ≈804k estimated tokens; seed 1. 24 planted facts each: exact string, constraint, correction (with a stale value) and rejected approach at six depths.
- Transcript target: 800,000 tokens. Measured 1M probe input with no compaction, including request overhead: transcript 1: 765,771; transcript 2: 727,287.
- Compaction: OpenCode's own summary compaction, `keep.tokens` 15000, default buffer (15%, at least 16k), triggered by the harness where the context crosses `window − buffer`.
- Prices for the cost estimate: $4 input, $20 output, $0.2 cache read, $5 cache write per million tokens (catalog).
- Recorded totals over all attempts: 8,484k input tokens (673k cache read, 7,811k cache write), 220k output, ≈$43.60.

> **Small N.** 2 synthetic transcripts, at most one attempt per transcript per arm, and one model at one effort. These results do not establish equivalent recall or reliability across windows.

Recall and per-run averages below use completed runs only.

| Arm | Window | Runs ok | Compactions per run | Largest request | Exact string | Constraint | Correction | Rejected approach | All facts | Stale overrides | Facts in final summary | Input tokens per run | Output per run | Est. cost per run | Wall min per run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1m | 1M window (model maximum), compacts at ≈850k | 2/2 | 0.0 | 766k | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 48/48 (100%) | 0 | – | 747k (7k cache read, 740k cache write) | 0k | $3.71 | 0.7 |
| 300k | 300k window, compacts at ≈255k | 2/2 | 3.0 | 246k | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 48/48 (100%) | 0 | 24/24 (100%) | 856k (28k cache read, 828k cache write) | 7k | $4.28 | 1.4 |
| 128k | 128k window, compacts at ≈109k | 2/2 | 10.0 | 108k | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 12/12 (100%) | 48/48 (100%) | 0 | 32/32 (100%) | 1,117k (77k cache read, 1,040k cache write) | 27k | $5.76 | 4.0 |
| 64k | 64k window, compacts at ≈48k | 1/2 | 32.0 | 51k | 6/6 (100%) | 6/6 (100%) | 6/6 (100%) | 6/6 (100%) | 24/24 (100%) | 0 | 23/23 (100%) | 1,584k (232k cache read, 1,352k cache write) | 76k | $8.32 | 9.9 |

Correct answers by depth (share of the transcript between the fact and the probe):

| Arm | 1% | 5% | 12% | 30% | 60% | start |
| --- | --- | --- | --- | --- | --- | --- |
| 1m | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) |
| 300k | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) |
| 128k | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) |
| 64k | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) |

Mean estimated tokens between a fact and the probe, by depth: 1% ≈ 15k, 5% ≈ 49k, 12% ≈ 102k, 30% ≈ 246k, 60% ≈ 489k, start ≈ 795k.

Correct answers by how many compactions ran after the fact was said:

| Arm | 0 | 1 | 2–3 | 4–9 | 10+ |
| --- | --- | --- | --- | --- | --- |
| 1m | 48/48 (100%) | – | – | – | – |
| 300k | 24/24 (100%) | 8/8 (100%) | 16/16 (100%) | – | – |
| 128k | 10/10 (100%) | 14/14 (100%) | 8/8 (100%) | 8/8 (100%) | 8/8 (100%) |
| 64k | – | 3/3 (100%) | 5/5 (100%) | 4/4 (100%) | 12/12 (100%) |

Facts outside the verbatim tail at the probe, by whether the final summary states them:

| Arm | Correct when stated in summary | Correct when missing from summary |
| --- | --- | --- |
| 1m | – | – |
| 300k | 24/24 (100%) | – |
| 128k | 32/32 (100%) | – |
| 64k | 23/23 (100%) | – |

- Stale overrides count answers that gave a corrected value's old number, or named a rejected approach without the accepted one.
- "Facts in final summary" counts facts older than the verbatim tail at the probe whose value, rule or approach the last summary states (string and regex checks, so paraphrases of a rule can be missed).
- Across 89 recorded summaries, 768/768 (100%) eligible fact mentions match and 0 are stale. Counts include repeated mentions of the same fact. See [runs.json](runs.json) for every summary and its matched fact IDs.
- Input tokens include fresh input, cache reads and cache writes. Output includes reasoning. Wall time covers staged replay from the first import through the probe or failure, excluding setup and teardown.
- "Largest request" is the largest provider-reported compaction or probe input among completed runs in that arm.
- Compaction requests used 0.91–1.10× the estimated input (mean 1.01×).
- Completed probes used 0.90–1.16× the estimated input (mean 0.98×).

## Incomplete attempts

Recorded totals include partial usage. Work not returned by failed or timed-out calls is not measured.

- 64k / transcript 2: The operation timed out. No recall score. Recorded: 31 compactions, 1,460,867 input (217,768 cache read, 1,242,975 cache write), 75,973 output tokens, ≈$7.78; 15.0 min elapsed.
