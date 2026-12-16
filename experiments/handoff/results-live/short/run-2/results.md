# Live handoff experiment results

- Date: 2026-12-16; model `anthropic/claude-opus-5-5#low`; window 64,000; compaction `{"background":true,"buffer":"65%","keep":{"tokens":15000}}`
- Transcript 1 (invoice-service): 36 prompts, ≈105,996 estimated tokens; 24 planted facts

| Side | Status | Compactions (handoff notes, kept tails) | Correct | Exact | Constraint | Correction | Rejected | Stale | ask_previous (replay, probe) | Session cost | Wall min |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| handoff | ok | 6 of 6 (6, 6) | 21/24 | 6/6 | 5/6 | 5/6 | 5/6 | 1 | 0, 10 | $1.08 | 2.6 |

Correct answers by depth (share of the transcript between the fact and the probe):

| Side | start | 60% | 30% | 12% | 5% | 1% |
| --- | --- | --- | --- | --- | --- | --- |
| handoff | 4/4 | 4/4 | 4/4 | 4/4 | 4/4 | 1/4 |

Wrong answers:

- handoff t1-constraint-1%: "const res = await fetch('/api/users', { method: 'GET' });"
- handoff t1-rejected-1%: "Not stated in this session"
- handoff t1-correction-1%: "11462" (stale)
