# codex-agents

A Claude Code plugin that lets Claude run [OpenAI Codex](https://github.com/openai/codex) as a background subagent, for a second opinion, a review or a parallel implementation, and shows each run as a live row above the prompt, the same way Claude's own subagents appear:

```
● codex · gpt-6.2-sol  Reading the auth middleware          1m 12s · ↓ 48.3k tokens
```

The row shows the model, Codex's latest progress note, the elapsed time and the tokens used so far. While Codex runs a shell command or a tool call, it also shows how long that has been going (`cmd 1m 05s`, `tool 12s`).

## What it adds

- **A `codex` tool for Claude** (`mcp__codex-agents__codex`). Claude passes a self-contained prompt and a short name. It can also pass a working directory, a sandbox mode (`read-only`, `workspace-write` or `danger-full-access`), a model, an effort level and optional `fast: true` for Codex’s Fast priority tier (about 2x speed at higher quota use). Use Fast only for models whose `model/list` lists the `priority` service tier; the tool marks these as “Fast available”. Omit `fast` or pass `false` for normal speed, including on follow-ups (`thread_id` + `prompt`). Fast cannot be combined with `result`, `wait`, `steer` or `stop`. The tool returns at once; Codex works in the background.
- **The model list from your own Codex account.** At session start the plugin asks Codex which models you can use and which effort levels each supports, and gives Claude that list. Leaving out the model and effort uses your Codex config defaults.
- **Follow-ups.** Claude can continue a finished run's thread with `thread_id`.
- **Waiting for a run.** A Claude subagent gets no finish message (it goes to the main session), so it calls `wait: "<thread_id>"` (optional `timeout_s`, default 600, at most 1800): the call blocks until the run ends and returns the full report, or says the run is still going so it can wait again. A run whose report went to a waiting call sends no finish message.
- **Steer and stop.** Claude can send a running run a message mid-turn with `steer: {thread_id, text}`, or end it with `stop: "<thread_id>"`. A stopped run ends as `interrupted` and can be continued with `thread_id` and a prompt.
- **Runs survive reloads.** When the plugin is reloaded (or its settings change) while Codex is working, it reconnects to the run's own turn: the row comes back and the finish message still arrives, once. Runs also survive `/clear` and follow the conversation to `/resume`: the row stays and the finish message still comes, and a session resumed after Claude Code exited picks up the runs it left. If the connection to a run is lost some other way, its row says `detached`: every minute the plugin reads the turn from Codex and tries to reconnect, which brings back live progress, steer, stop and stall recovery. If reconnecting keeps failing and the turn shows no progress for longer than `stallAfter` (an hour when stall detection is off), the run ends as `stalled`.
- **Stall recovery.** If Codex goes silent for 10 minutes while no command or tool call is running, the plugin interrupts the turn and tells Codex to continue (the row says `stalled · recovering`). A second stall in the same run ends it as `stalled`. A long command or tool call is never a stall, however long it runs.
- **Reports from Codex itself.** `result: "<thread_id>"` answers in this order: a run on that thread still going says so; the report the plugin saved is used unless Codex has a newer turn on the thread (a follow-up made elsewhere); otherwise the final answer of the thread's last turn is read from Codex. So it works after reloads and compaction, and for older threads too.
- **Watching or joining a run.** Every run is a normal Codex thread, so you can open it from a terminal with `codex resume <thread_id>`.

The `sandbox` setting controls what a new run can do.

- **`workspace-write` (default)** allows sandboxed edits in `cwd` and enables network access. Codex auto-review approves or denies requests to go beyond the sandbox. If auto-review is unavailable at startup, the bridge logs a warning and keeps network access on with escalation disabled.
- **`read-only`** allows inspection without edits, network access or approvals.
- **`danger-full-access`** runs without a sandbox or approval prompts. Use it only when explicitly requested.

The bridge declines any requests for manual approval or input and tells Codex not to start subagents of its own.

## Requirements

- Claude Code with plugin hooks modules (mods) support.
- The Codex CLI, installed and signed in (`codex login`). Tested with `codex-cli` 0.174.
- `python3` on your `PATH` (the bridge uses the standard library only).

## Settings

In `/config`, or under `pluginConfigs` in your settings:

- `allowedModels`: Codex model ids Claude may use, separated by commas. Empty (the default) allows every model your Codex account offers. When set, Claude is offered only these, a run that names no model gets one of them by name, and a follow-up on a thread whose model is not allowed switches to an allowed one.
- `stallAfter`: how long Codex may stay silent, with no command running, before the run counts as stalled: seconds or a duration such as `90s`, `10m` (the default) or `1h`. `0` turns stall detection off.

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
Claude ──codex tool──▶ hooks/register.tsx ──holds open──▶ bridge/codex_agent.py ──WebSocket──▶ codex app-server daemon
                         (row above prompt)  ◀── JSON events on stderr ──┘
                                             ── steer/stop on stdin ──▶
```

- `bridge/codex_agent.py` starts the Codex app-server daemon if needed (`codex app-server daemon start`), connects to its control socket, starts or resumes a thread and runs one turn. With `--events` it writes one JSON line per event to stderr (`thread`, `turn`, `commentary`, `message`, `tokens`, `file`, `running`, `command`, `stall`, `ack`, `error`, `done`) and the final answer to stdout. With `--control` it reads JSON lines on stdin: the prompt, then `{"cmd": "steer", "text": ...}` (sent as `turn/steer`) or `{"cmd": "stop"}` (sent as `turn/interrupt`), each answered with an `ack` event. `attach [--turn T] THREAD_ID` rejoins the run's own turn while it runs and follows it to the end (or reports how it ended); `result [--turn T] THREAD_ID` prints a turn's status and final answer as JSON. It watches for stalls itself (`--stall-after`), gives every request to the daemon 60 seconds, and never restarts the daemon, which other Codex clients share. You can also run it by hand: `python3 bridge/codex_agent.py start "your prompt"`, `... list`, `... models`, `... result <thread_id>`.
- `hooks/register.tsx` registers the tool, runs the bridge for each call, and turns its events into the row. It saves the runs still going, per session, in the plugin's data folder, and reattaches them when it is loaded again. When a run finishes, your chat shows one short line with the status, the elapsed time measured by the plugin, and the thread ID. Claude then reads the full report by calling the tool again with `result: "<thread_id>"`, so it shows as a tool call you can expand. The plugin keeps the last 20 reports with the session's runs; for any other thread it reads the answer from Codex. You can always read the thread with `codex resume <thread_id>`.

## Troubleshooting

- **A run fails as unauthorized:** run `codex login`, then `codex app-server daemon restart`.
- **The tool offers no model list:** the plugin could not reach Codex at session start (not installed, not signed in, or the daemon didn't start). Claude can still pass a model by name.
- **A row says "detached":** the plugin lost its connection to the run (the bridge died, or Codex could not be reached when reconnecting). Codex may still be working; the plugin tries to reconnect every minute and reports when the turn ends. You can open the thread with `codex resume <thread_id>`.
- **A run ended "before Codex confirmed the turn started":** the plugin was reloaded in the moment between the tool call and Codex starting the turn. Claude is told, and can read the thread later with `result` or start the run again.

## Developing

Run a session with the plugin loaded from this folder:

```
claude --plugin-dir /path/to/this/repo
```

Check it with `claude plugin validate .`, and run the tests with `claude plugin test .` (the hooks against a fake bridge) and `python3 -m unittest discover -s tests` (the bridge's run logic against a fake daemon).

To provoke a stall when testing the bridge by hand, set `CODEX_AGENT_TEST_WITHHOLD_EVENTS_AFTER=N` (test only): the bridge then ignores every event of a turn after its first `N`, as if Codex went silent. `CODEX_AGENT_TEST_WITHHOLD_TURNS=K` limits that to the run's first `K` turns. For example:

```
CODEX_AGENT_TEST_WITHHOLD_EVENTS_AFTER=2 python3 bridge/codex_agent.py --stall-after=30s start "count to 5, running sleep 20 between numbers"
```

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which Claude Code generates along with the plugin API types when it loads the plugin for development. That folder is not in the repo, so editor type-checking works only once Claude Code has generated it.

## Changelog

- 0.4.2: Optional Fast mode for new runs and follow-ups, preserved during stall recovery and reloads. A Fast turn sends `serviceTierForTurn: "priority"`, which changes only that turn and leaves the thread's tier as it was; normal turns send no tier, as before.
- 0.4.1: Finish notices wait for the main turn, survive reloads, and retry once if delivery fails; background Claude agents do not delay them. Unknown turn state falls back to queued delivery after 90 seconds; a known running main turn has a 30-minute safety cap. `wait` and `result` consume parked notices.

## License

MIT. See [LICENSE](LICENSE).
