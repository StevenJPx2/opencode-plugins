# Live handoff experiment results

- Date: 2026-12-16; model `anthropic/claude-opus-5-5#low`; window 64,000; compaction `{"background":true,"buffer":"65%","keep":{"tokens":15000}}`
- Transcript 2 (search-indexer): 35 prompts, ≈103,050 estimated tokens; 24 planted facts

| Side | Status | Compactions (handoff notes, kept tails) | Correct | Exact | Constraint | Correction | Rejected | Stale | ask_previous (replay, probe) | Session cost | Wall min |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| handoff | ok | 5 of 5 (5, 5) | 24/24 | 6/6 | 6/6 | 6/6 | 6/6 | 0 | 0, 6 | $0.94 | 1.9 |
| native | ok | 9 of 9 (0, 9) | 24/24 | 6/6 | 6/6 | 6/6 | 6/6 | 0 | 0, 0 | $2.00 | 7.9 |

Correct answers by depth (share of the transcript between the fact and the probe):

| Side | start | 60% | 30% | 12% | 5% | 1% |
| --- | --- | --- | --- | --- | --- | --- |
| handoff | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| native | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |

Tool errors:

- native: read: {"type":"tool.execution","message":"File not found: src/index/tokens.ts\n\nThe folder /private/var/folders/tg/n2ghb0wx6x3flzwbvg_t32rw0000gn/T/handoff-live-xiLjU8/run-YxMipV/work/src does not exist. The nearest folder that does is /private/var/folders/tg/n2ghb0wx6x3flzwbvg_t32rw0000gn/T/handoff-live
