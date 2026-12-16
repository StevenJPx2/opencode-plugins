# Handoff experiment results

- Date: 2026-12-16; model `anthropic/claude-opus-5-5#low`; window 128,000; keep.tokens 4,000
- One compaction per run, then one question per planted fact.

| Side | Transcript | Status | Correct | Correct outside the kept tail | Handoff note | ask_previous calls | Compaction cost | Session cost | Wall s |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| native | 1 | ok | 24/24 | 24/24 | no | 0 | $0.59 | $0.64 | 31 |
| handoff | 1 | ok | 24/24 | 24/24 | yes | 1 | $0.00 | $0.64 | 36 |
| native | 2 | ok | 24/24 | 22/22 | no | 0 | $0.49 | $0.54 | 33 |
| handoff | 2 | ok | 23/24 | 21/22 | yes | 20 | $0.00 | $1.08 | 137 |
