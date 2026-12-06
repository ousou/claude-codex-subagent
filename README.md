# codex-agents

A Claude Code plugin that lets Claude run [OpenAI Codex](https://github.com/openai/codex) as a background subagent, for a second opinion, a review or a parallel implementation, and shows each run as a live row above the prompt, the same way Claude's own subagents appear:

```
● codex · gpt-6.2-sol  Reading the auth middleware          1m 12s · ↓ 48.3k tokens
```

The row shows the model, Codex's latest progress note, the elapsed time and the tokens used so far.

## What it adds

- **A `codex` tool for Claude** (`mcp__codex-agents__codex`). Claude passes a self-contained prompt and a short name. It can also pass a working directory, a sandbox mode (`read-only`, `workspace-write` or `danger-full-access`), a model and an effort level. The tool returns at once; Codex works in the background.
- **The model list from your own Codex account.** At session start the plugin asks Codex which models you can use and which effort levels each supports, and gives Claude that list. Leaving out the model and effort uses your Codex config defaults.
- **Follow-ups.** Claude can continue a finished run's thread with `thread_id`.
- **Watching or joining a run.** Every run is a normal Codex thread, so you can open it from a terminal with `codex resume <thread_id>`.

Codex runs with approvals off (`approvalPolicy: never`): what it can do is set by the sandbox mode alone, and it is told not to start subagents of its own.

## Requirements

- Claude Code with plugin hooks modules (mods) support.
- The Codex CLI, installed and signed in (`codex login`). Tested with `codex-cli` 0.174.
- `python3` on your `PATH` (the bridge uses the standard library only).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install codex-agents --marketplace ousou/claude-codex-subagent
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it available in every session).

From a shell:

```
claude plugin install codex-agents --marketplace ousou/claude-codex-subagent
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `ousou/claude-codex-subagent`, then Add plugin.

## How it works

```
Claude ──codex tool──▶ hooks/register.tsx ──spawns──▶ bridge/codex_agent.py ──WebSocket──▶ codex app-server daemon
                         (row above prompt)  ◀── JSON events on stderr ──┘
```

- `bridge/codex_agent.py` starts the Codex app-server daemon if needed (`codex app-server daemon start`), connects to its control socket, starts or resumes a thread and runs one turn. With `--events` it writes one JSON line per event to stderr (`thread`, `commentary`, `message`, `tokens`, `file`, `running`, `command`, `error`, `done`) and the final answer to stdout. You can also run it by hand: `python3 bridge/codex_agent.py start "your prompt"`, `... list`, `... models`.
- `hooks/register.tsx` registers the tool, runs the bridge for each call, and turns its events into the row. When a run finishes, your chat shows one short line with the status, the elapsed time measured by the plugin, and the thread ID. Claude then reads the full report by calling the tool again with `result: "<thread_id>"`, so it shows as a tool call you can expand. The plugin keeps the last 20 reports in memory until it is reloaded. You can always read the thread with `codex resume <thread_id>`.

## Troubleshooting

- **A run fails as unauthorized:** run `codex login`, then `codex app-server daemon restart`.
- **The tool offers no model list:** the plugin could not reach Codex at session start (not installed, not signed in, or the daemon didn't start). Claude can still pass a model by name.
- **A row says "lost on reload":** the plugin was reloaded while Codex was working. The Codex thread may still be running; open it with `codex resume <thread_id>`.

## Developing

Run a session with the plugin loaded from this folder:

```
claude --plugin-dir /path/to/this/repo
```

Check it with `claude plugin validate .`.

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which Claude Code generates along with the plugin API types when it loads the plugin for development. That folder is not in the repo, so editor type-checking works only once Claude Code has generated it.

## License

MIT. See [LICENSE](LICENSE).
