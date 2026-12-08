# Subagents

Enable the opt-in tool with `pi --tools +agents` or add `+agents` to `defaultTools`.
The main agent calls `agents` to create and control independent Durable conversations.

| Action | Arguments | Behaviour |
| --- | --- | --- |
| `run` | `agents: [{ name, task, ...overrides }]` | Wait for all answers; progress follows completion order, results preserve request order. |
| `spawn` | `agents: [{ name, task, ...overrides }]` | Start work and return child IDs immediately. |
| `send` | `id`, `message`, optional `delivery` | Send work; `delivery` is `steer` (default) or `followUp`. |
| `stop` | `id` | Cancel the child's running and queued requests. |
| `archive` | `id` | Stop the child and hide it from the selector. |
| `status` | none | List the active task's visible children and latest request states. |
| `answer` | `id` | Read the child's latest request outcome. |

Every invocation includes `action`. For example:

```json
{
  "action": "spawn",
  "agents": [
    { "name": "reader", "task": "Inspect the parser and report edge cases", "tools": ["read", "bash"] },
    { "name": "tester", "task": "Run the parser regression tests" }
  ]
}
```

A group has one to eight children with unique, nonempty names and tasks. Replaying a committed
tool-call ID reuses its group. New children inherit the parent's current model, thinking level
and working directory. Each request can override `model: { provider, modelId }`, `thinkingLevel`,
`cwd`, `tools` and `instructions`. Relative directories resolve from the parent directory.
A child with an inherited directory follows directory changes when it receives new work while idle.
Children use Durable coding tools; coding-agent extensions and MCP tools are not installed in them.

Open `/agents`, press `Alt+A` or click the status below the editor to inspect work.
Rebind the shortcut with `app.agents.select` in `keybindings.json`. The selector and child screen
are read only. Scroll to inspect the transcript, use `Ctrl+O` to toggle tool output, and press
Escape to return to the parent. Typed text and paste
cannot send work. Only main-agent tool calls can send, stop or archive children.

The main agent's final successful answer ends the owning task. Remaining child requests and
reporters are cancelled and drained. Every child screen expires, including unopened screens;
the status row and selector entries disappear. Old IDs cannot be reopened or used in a later task.
A later task creates fresh children without importing old child context.

The same selector lists children published by extensions through `pi.registerSubagentView()`.
Both sources appear together and are told apart only by their own stable identities, so two
children with the same name stay separate rows. Extension views are presentation only: they are
in memory, they are not restored after a reload or restart, and the UI grants no control over the
process behind them. Their execution, cancellation and output limits stay the extension's own.
They expire at the same successful-answer boundary as Durable children; an abort, a tool-calling
message or an intermediate answer that continues the task leaves them inspectable.

Closing pi during an unfinished task suspends its host. Reopening that parent session resumes
unfinished work and admits eligible results into its original branch. A finalized task never
resumes generation; interrupted finalization only finishes cleanup. Separate parent tabs have
separate hosts, and background completion does not switch the active tab.

Durable checkpoints support active execution and recovery. There is no retrospective child-screen
or debugging archive feature. This lifecycle does not prescribe physical SQLite deletion or retention.

SDK callers receive `agents` alongside `session` from `createAgentSession()`. Await `agents.close()`
before disposing an SDK session that used children. CLI runtime teardown does this automatically.
