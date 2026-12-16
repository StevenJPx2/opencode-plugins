# Live handoff experiment results

- Date: 2026-12-16; model `anthropic/claude-opus-5-5#low`; window 64,000; compaction `{"background":true,"buffer":"65%","keep":{"tokens":15000}}`
- Transcript 1 (invoice-service): 36 prompts, ≈105,996 estimated tokens; 24 planted facts

| Side | Status | Compactions (handoff notes, kept tails) | Correct | Exact | Constraint | Correction | Rejected | Stale | ask_previous (replay, probe) | Session cost | Wall min |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| native | ok | 5 of 5 (0, 5) | 24/24 | 6/6 | 6/6 | 6/6 | 6/6 | 0 | 0, 0 | $0.82 | 2.1 |
| handoff | ok | 6 of 6 (6, 6) | 23/24 | 6/6 | 6/6 | 5/6 | 6/6 | 1 | 0, 11 | $1.22 | 2.5 |

Correct answers by depth (share of the transcript between the fact and the probe):

| Side | start | 60% | 30% | 12% | 5% | 1% |
| --- | --- | --- | --- | --- | --- | --- |
| native | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 |
| handoff | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 3/4 |

Wrong answers:

- handoff t1-correction-1%: "11462" (stale)
