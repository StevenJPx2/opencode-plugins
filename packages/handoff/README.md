# handoff

Prototype. When a session fills its context window, it hands off to a fresh window. The old window is saved word for
word, not summarised. The agent gets a short handoff note and the recent messages, and asks the old window anything
else with `ask_previous`. It is the same session: the user still sees the whole conversation, with the same ID and title.

```mermaid
flowchart LR
    Full["window fills up"] --> Hook["compaction hook"]
    Hook --> Archive["ctx.storage window/&lt;session&gt;/N<br/>the transcript, word for word"]
    Hook --> Note["handoff note as the summary<br/>no summary model call"]
    Note --> Fresh["fresh window: note + recent messages"]
    Fresh -->|ask_previous| Generate["ctx.session.generate"]
    Generate --> Swap["generate hook swaps in window N"]
    Swap -->|answer| Fresh
```

## Modules

| File | Responsibility |
| --- | --- |
| `src/archive.ts` | Pure parts: the stored index and transcripts, the handoff note, the interview prompt, input checks. |
| `src/handoff.ts` | `Handoff`: the compaction and generate hooks, `ask_previous`, and cleanup when a session is deleted. |
| `src/index.ts` | `Plugin.define` wiring. |

## At a handoff

OpenCode compacts as usual: automatically near the limit, or with `/compact`. The `compaction` hook:

1. Saves `event.messages`, the transcript the summary would have read, as window N. Reasoning is dropped because it is
   tied to the provider's signatures. Images and other binary data become a placeholder naming their type.
2. Sets `event.result` to the handoff note, so OpenCode skips the summary call. A summary an earlier hook already set is
   kept, with the note after it.

The note says no summary was written, points to `ask_previous`, and quotes the session's first request and the user's
last 12 requests in the window, each up to 800 characters:

```text
## Context handoff (window 2 archived)

The conversation goes on in a fresh context window. Nothing above this note was summarised. …

- To recover anything not shown here (…), call `ask_previous` with a specific question. Window 2 holds the window that
  just ended. Windows 1 to 1 hold the windows before it.
- An archived answer records the past, not the present. Check files, git and test output before acting on it.
- The handoff is not a deadline. Do not cut scope, skip verification or wrap up because it happened.

The session's first request, verbatim:

> Build the invoice service. Never use axios.

The user's requests in window 2, oldest first:

1. Now add PDF export.
```

## Tools

| Tool | Input | Effect |
| --- | --- | --- |
| `ask_previous` | `question`, optional `window` | Answers the question from an archived window, the newest by default. |

```ts
await tools.ask_previous({ question: "Which port did the user pick, and why not 3000?" })
// "Window 1 answers:\n\nPort 8080. The user said …"
```

The tool calls `ctx.session.generate` on the same session. While that call is pending, the `generate` hook replaces its
messages with window N and an interview prompt, and removes its tools. Nothing is added to the session's history.
The tokens count toward the session's cost. Questions in one session run one at a time.

## Tested against a live OpenCode

[experiments/handoff](../../experiments/handoff) runs OpenCode 2.5.1 in isolation with `anthropic/claude-opus-5-5#low`
and a 128k window. It confirmed:

- When the hook supplies the result, OpenCode makes no summary call. The compaction costs $0.00 and still keeps the
  recent messages (`keep.tokens`).
- `ask_previous` works in the middle of a turn: `ctx.session.generate` runs while the same session is busy.
- Interviews read the archive from the prompt cache once the first one has written it. That is why the hook puts a
  cache breakpoint after the archive. Without it, every question wrote the whole window to the cache again: two
  questions cost about $1.07.

- [Live runs](../../experiments/handoff#live-runs-many-handoffs-in-one-session) of up to 18 handoffs in one session, with
  background compaction and a 65% buffer: every handoff wrote its note and kept the recent messages. Recall matched
  native compaction, and the long session cost $2.64 against native's $6.82.

Not tested: models whose provider does native compaction.

## Limits

Archives stay in plugin storage until the session is deleted. One window is roughly as large as the context window it
came from.
