# Live "Running..." line in contract mode

## Intent

With `contractTools: true` the assistant's tool cards are hidden and collapsed into a past-tense
line such as "ran a command" / "read a file". While a tool is actually executing there is no
transcript line at all: the only feedback is the generic "Working" spinner near the editor.
Add a transient line in the transcript that reports which tools are currently running, for
every tool that emits start/end events (built-ins and MCP tools alike).

## Goals

- While one or more top-level tools run in contract mode, show one line in the transcript:
  "Running a command...", "Running 2 commands...", "Reading a file...", "Using grep...".
- The line is removed when the last running tool ends; it is never restored from history.
- The existing completed summary stays exactly as it is: "ran a command", "read a file",
  "edited 2 files", including its click targets and merge behaviour.
- Count concurrent calls by tool name; mixed names are joined with ", " in the same style as
  `ToolSummaryComponent`.

## Non-goals

- No new event type and no changes to `AgentSession`, the extension API, or MCP: the existing
  `tool_execution_start` / `tool_execution_end` events already cover built-ins and MCP tools.
- No change to the "Working" status indicator, the p2 app, print/RPC modes, or the user-typed
  `!command` path (that path already has its own `Running...` loader in `bash-execution.ts`).
- No history replay of a running line; nested calls (`parentToolCallId`) keep being shown
  inside their parent's row and are not counted here.

## Constraints found

- `ToolSummaryComponent` is only created by `ToolContract.summary()` at the start of the *next*
  assistant message (`interactive-mode.ts:4584`). During the current tool execution there is no
  summary to attach a line to, so the live line cannot be a second row of that component
  without changing the summary lifecycle.
- `interactive-mode.ts:4660-4691` already handles start/end: it creates/reuses the hidden
  `ContractToolExecutionComponent` in `pendingTools`, routes results to it, and deletes the
  entry on end. That is the natural place to register/unregister a running call.
- `ToolContract.add()` already appends each call's card to `chatContainer`. Appending the live
  component there puts it directly after the hidden cards, i.e. beside the summary region.
- `ToolContract.clear()` / `setView()` / `startUserTurn()` are the reset points for transcript
  rebuilds, settings changes and new user turns; the live line must be cleared there too.

## Approaches

**A. Separate live component owned by `ToolContract` (chosen).** Create it lazily on the first
running call and append it to `chatContainer`; keep an id -> name map of in-flight calls, derive
counts from it, and remove the component when the map is empty. Only the start/end handlers and
`ToolContract` change. The completed summary path is untouched, so its events and labels survive.

**B. Second row inside `ToolSummaryComponent`, created eagerly at `tool_execution_start`.**
Would put the live text literally on the summary, but changes when summaries are created and
merged, touching `ToolContract.summary()` and the replay/group tests in
`interactive-contract-mode.test.ts`. Rejected as higher risk for no user-visible gain.

**C. Reuse the "Working" status indicator message.** Rejected by the user: the line must live
in the transcript.

## Decisions

- Add `components/tool-running.ts` exporting a `ToolRunningComponent` that renders zero or one
  line and has no mouse handling. Add an exported label helper in `tool-summary.ts` so present
  and past labels share one switch.
- Add a running map (`toolCallId -> name`) and a live-component reference to `ToolContract`,
  plus `startRunning(id, name)` and `endRunning(id)`. The component is shown only when
  `contract && !expanded`.
- Call those two methods from the existing `tool_execution_start` / `tool_execution_end` cases;
  call a `clearRunning()` from `agent_end` and from `ToolContract.clear()`/`setView()` when the
  view leaves contract mode.
- Extend `interactive-contract-mode.test.ts`: one call, two concurrent calls, decrement, mixed
  names, non-contract mode, nested calls, and coexistence of "Running a command..." with the
  later "ran a command" summary.

## What is left to the builder

Follow the plan produced by `superpowers:writing-plans`; keep the live component out of any
history replay and do not change `ToolContract.summary()`'s counting or merge rules.
