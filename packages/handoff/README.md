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
| `src/handoff.ts` | `Handoff`: the compaction and generate hooks, `ask_previous`, idle handoff and cleanup when a session is deleted. |
| `src/idle.ts` | `IdleWatch`, the idle clock per session, and the plugin's options. |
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

## Idle handoff

When you come back to a session after its prompt cache has expired, the next request reads the whole context again at
the uncached price. A handoff makes no model call, so the plugin hands an idle session off while nobody is waiting.
The next request then reads only the note and the recent messages. The note opens by saying the session sat idle,
unless background compaction already wrote it ahead of time.

- The clock starts when a session finishes work and stops when it starts again.
- A question waiting for your answer counts as idle: the turn is still running, but the cache expires all the same.
  The handoff is queued and runs when you answer, before the next model call. Answering counts as a prompt.
- Only a session you prompted since its last idle handoff qualifies, so a quiet session is handed off once.
- Child sessions (subagents), sessions in other directories, and contexts under `minTokens` are left alone.
- Timers live in memory; a restart forgets them until the session next goes idle.

| Option | Default | Meaning |
| --- | --- | --- |
| `idleAfter` | `"61m"` | Idle time before a handoff: a duration (`"6m"`, `"1h"`), minutes as a number, or `"off"`. Set it just past your provider's cache lifetime: `settings.cache.ttl` if you set one, otherwise the provider's default, such as Anthropic's five minutes. |
| `minTokens` | `20000` | Contexts smaller than this, estimated at 4 characters per token, are cheap to read again and are not handed off. |

```jsonc
{
  "plugins": [
    { "package": "github:StevenJPx2/opencode-plugins#main::path:packages/handoff", "options": { "idleAfter": "6m" } },
  ],
}
```

A [live check](../../experiments/handoff/idle.ts) ran with `idleAfter: "20s"`. After 35 seconds idle the session had
one completed handoff, written with no model call and with no turn started. The next prompt read 10,792 tokens
instead of 31,132 and still answered a question about the first message.

A [second check](../../experiments/handoff/question.ts) had the agent ask a question and answered it after 35 seconds.
The handoff ran at the answer with no model call, and the turn went on reading 14,741 tokens instead of 34,828 and
still recovered the first message's fact.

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

### The answering model

Questions are answered by `askModel`, Claude Haiku by default, not by the session's model. The
`experimental.model.resolve` hook switches only the question's request, and only when the session's provider is the
model's provider; any other request, and any other provider, keeps the session's model. The session's model answers
instead when the archive, estimated at 3 characters per token, would not fit the cheaper model's window with 16k tokens
to spare, or when the cheaper model fails. The tool's metadata records the model that answered, the cost and the tokens.

Nothing is lost on caching: removing the tools already makes a question's request start differently from the
session's, so it never read the session's cache. Each model writes its own cache of the archive.

| Option | Default | Meaning |
| --- | --- | --- |
| `askModel` | `"anthropic/claude-haiku-5-5"` | `"provider/model"` that answers `ask_previous`, or `"session"` for the session's own model. |

[`ask.ts`](../../experiments/handoff/ask.ts) asked one 23k-token archive two questions. Both models answered correctly:

| Answered by | First question (writes the cache) | Second question (reads it) | Total |
| --- | --- | --- | --- |
| Claude Haiku (default) | $0.0030 | $0.0005 | $0.0035 |
| Claude Opus (`askModel: "session"`) | $0.1201 | $0.0153 | $0.1354 |

This is one check on a short archive. Haiku's recall over long archives has not been compared with Opus's.

## Tested against a live OpenCode

[experiments/handoff](../../experiments/handoff) runs OpenCode 2.5.1 in isolation with `anthropic/claude-opus-5-5#low`
and a 128k window. It confirmed:

- When the hook supplies the result, OpenCode makes no summary call. The compaction costs $0.00 and still keeps the
  recent messages (`keep.tokens`).
- `ask_previous` works in the middle of a turn: `ctx.session.generate` runs while the same session is busy.
- Interviews read the archive from the prompt cache once the first one has written it. That is why the hook puts a
  cache breakpoint after the archive. Without it, every question wrote the whole window to the cache again: two
  questions cost about $1.07.
- The breakpoint takes the cache lifetime OpenCode uses for the model (`settings.cache.ttl` on the model, else its
  provider). With `ttl: "1h"` set, a breakpoint left at the default 5 minutes made Anthropic reject every interview
  ("a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block"). If a provider still rejects the
  breakpoint, the question is asked again without one. [`ask.ts`](../../experiments/handoff/ask.ts) checks this live.

- [Live runs](../../experiments/handoff#live-runs-many-handoffs-in-one-session) of up to 18 handoffs in one session, with
  background compaction and a 65% buffer: every handoff wrote its note and kept the recent messages. Recall matched
  native compaction, and the long session cost $2.64 against native's $6.82.

Not tested: models whose provider does native compaction.

## Limits

Archives stay in plugin storage until the session is deleted. One window is roughly as large as the context window it
came from.
