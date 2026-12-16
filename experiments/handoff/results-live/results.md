# Live handoff experiment results

- Date: 2026-12-16; model `anthropic/claude-opus-5-5#low`; window 64,000; compaction `{"background":true,"buffer":"65%","keep":{"tokens":15000}}`
- Transcript 1 (invoice-service): 105 prompts, ≈303,195 estimated tokens; 24 planted facts

| Side | Status | Compactions (handoff notes, kept tails) | Correct | Exact | Constraint | Correction | Rejected | Stale | ask_previous (replay, probe) | Session cost | Wall min |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| handoff | ok | 18 of 18 (18, 18) | 24/24 | 6/6 | 6/6 | 6/6 | 6/6 | 0 | 0, 13 | $2.64 | 4.6 |
| native | ok | 30 of 30 (0, 30) | 24/24 | 6/6 | 6/6 | 6/6 | 6/6 | 0 | 0, 0 | $6.82 | 24.3 |

Correct answers by depth (share of the transcript between the fact and the probe):

| Side | start | 60% | 30% | 12% | 5% | 1% |
| --- | --- | --- | --- | --- | --- | --- |
| handoff | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| native | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
