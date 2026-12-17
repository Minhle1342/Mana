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

## Private Git worktrees

Set `ownedFiles` on a `run` or `spawn` child to give it a private detached Git worktree:

```json
{ "action": "spawn", "agents": [{ "name": "parser-writer", "task": "Fix the parser", "ownedFiles": ["src/parser.ts"] }] }
```

Use a nonempty list of literal repository-root-relative file paths with `/` separators, even when
`cwd` is nested. A batch rejects duplicates and ancestor/descendant overlaps, ignoring case.
Both the child and the parent see the assignment. This is a cooperative contract: it is not
filesystem enforcement, does not lock other calls, and does not stop shell commands from accessing
other checkouts. Children without `ownedFiles` keep their normal shared working directory.

The private checkout starts from committed `HEAD`, not the parent's index, dirty files or untracked
files. Its nested `cwd` must exist at that commit. Git setup must succeed; there is no fallback to the
parent checkout. Durable's shell inherits the process environment, so unset `GIT_*` variables in the
environment that starts pi before using isolated Durable children.

A `run` result or `status` entry for an isolated child includes `workspace` with `root`, `baseCommit`,
`ownedFiles` and the child's actual `cwd`. `spawn` returns `{ id, workspace }` for opted-in children
and bare ID strings for the others. Replay reuses the same checkout; follow-up work does not change
its cwd. If an unfinished checkout is missing or replaced on recovery, its pending work is cancelled
without stopping healthy siblings. Keep checkouts until the task is finished, including any follow-ups.

Worktrees are retained after failure, cancellation, archive and finalization. Review the reported paths
or run `git worktree list` from the parent repository after an interruption. Inspect each checkout's
status and commits, create a branch at any detached commit you need to keep (for example
`git -C "<workspace-root>" branch rescue/parser HEAD`), and save or integrate tracked, untracked
and ignored work. Only then run `git worktree remove "<workspace-root>"` without force. Worktrees use
disk space until you remove them; pi does not merge or clean them up automatically.

## Markdown profiles

For `run` or `spawn`, set a child's optional `profile` to the exact frontmatter `name` of a Markdown
agent under the configured pi agent directory's `agents/` folder (normally `~/.pi/agent/agents/`).
The child `name` is a separate, unique label. It never selects a profile by itself. Project agent
directories are not searched, even when a request sets `cwd`. This does not enable or change the
example `subagent` extension.

For example, save `agents/reader.md` in the pi agent directory:

```markdown
---
name: reader
description: Inspect existing code without editing it
tools: [read]
---
Explain what the code does and cite the files you inspected.
```

```json
{
  "action": "spawn",
  "agents": [{ "name": "parser-reader", "profile": "reader", "task": "Inspect the parser" }]
}
```

A profile requires `name`, `description`, and a Markdown body. The body supplies the child's
instructions; an explicit `instructions` replaces it. An optional `model` is an exact `provider/model-id`
reference (slashes inside the model ID are preserved) or an unambiguous bare model ID in pi's model
catalog. An explicit request `model` wins; with neither, the child inherits the parent's model.
Thinking level and working directory still follow the normal inheritance and override rules.

`tools` accepts a YAML list or comma-separated names. When present it is an allowlist: the request can
narrow it but cannot add tools outside it. Use `tools: []` for no tools. With no profile allowlist, the
usual request `tools` override applies. Missing or duplicate profiles, malformed fields, unresolved
profile models, and unsupported tools in the selected list fail the call before any children start.
If the request omits `tools`, Durable validates the whole profile list; it never silently drops tools.

Durable provides `read`, `write`, `edit`, `bash`, and `powershell` on Windows. The example extension's
scout, planner, and reviewer profiles include `grep`, `find`, and `ls`, which Durable does not provide.
Use an explicit request override like `"tools": ["read"]` to use those profiles without editing them.
The worker profile has no tool restriction. If an example's model ID does not resolve, set a model
from your catalog or override it in the request. A tool allowlist controls what is offered to the
model, not what a shell tool can do.

Resolved instructions, model references, and tool restrictions are saved in the child conversation
when it is created. Editing or deleting the file affects only new children, not recovery, follow-up
work on an existing child, or replay of a committed `run` or `spawn`.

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
