# opencode-plugins

A Bun/TypeScript workspace for the small OpenCode plugins that used to live in dotfiles.

## Plugins

| Package | Plugin id | Description |
| --- | --- | --- |
| packages/mobile-notify | opencode-notify-callback | Push encrypted OpenCode iOS notifications for completions, questions and pending approvals in every session, falling back to ntfy. Forked from the unlicensed opencode-mobile-notifications, so not MIT. |
| packages/openai-context-limit | openai-context-limit | Restore models.dev context limits for OpenAI models clamped by ChatGPT OAuth. |
| packages/quick-quote | quick-quote | TUI plugin that inserts random literary quotes as blockquotes. |
| packages/codemode-only | codemode-only | Move direct tools into Code Mode while keeping question and todowrite direct. |
| packages/pdf-ocr | pdf-ocr | Wrap the read tool to prepend OCR text for PDF files. |
| packages/pinned-constraints | pinned-constraints | Pin user constraints with a verbatim quote as keyed session instructions, re-sent word for word on every request and restored after compaction. |
| packages/handoff | handoff | Hand off to a fresh context window instead of summarising: the old window is archived word for word and the agent asks it questions with `ask_previous`. |
| packages/todos | opencode-todos | Reminds the agent to carry on when it stops with built-in todos still open, on top of OpenCode's native todowrite tool and sidebar. |

## Experiments

- [experiments/recall](experiments/recall): a bounded harness that measures recall
  in long synthetic coding sessions at 1M, 300k, 128k and 64k context limits.
- [experiments/handoff](experiments/handoff): native compaction against the handoff plugin across one context boundary.

## Larger plugins

The larger OpenCode plugins live in their own repositories:

- [opencode-agents](https://github.com/StevenJPx2/opencode-agents)
- [opencode-history](https://github.com/StevenJPx2/opencode-history)
- [opencode-antigravity](https://github.com/StevenJPx2/opencode-antigravity) (paused)

## Development

```sh
bun install
bun test
bun run typecheck
```

Notes:

- `@opencode/plugin` is pinned to 2.0.12; `packages/pinned-constraints` pins 2.4.1 for session instruction entries, and `packages/handoff` does too.
- Plugins are consumed from this checkout via explicit paths and are not published to npm.
- Licensed MIT, except `packages/mobile-notify/src`, forked from the unlicensed opencode-mobile-notifications.
