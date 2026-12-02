// Plain-TS tool summary labels, shared by the web activity table and the TUI contract line. No JSX: both bundles import it.
import { keyedRegistry } from "./chord.ts";

/** Words for `count` calls of one tool, as used by the web's run summary and the TUI's contract line. */
export type ToolSummary = (count: number) => string;

/** TUI registry of tool summaries, keyed by tool name; filled by the core facet. */
export const ToolSummaries = keyedRegistry<ToolSummary>("p2.tool-summaries");

export const ranCommand: ToolSummary = (count) => (count === 1 ? "ran a command" : `ran ${count} commands`);
export const readFile: ToolSummary = (count) => (count === 1 ? "read a file" : `read ${count} files`);
export const editedFile: ToolSummary = (count) => (count === 1 ? "edited a file" : `edited ${count} files`);
export const ranScript: ToolSummary = (count) => (count === 1 ? "ran a script" : `ran ${count} scripts`);
export const workedOnArtifact: ToolSummary = (count) =>
	count === 1 ? "worked on an artifact" : `worked on artifacts ${count} times`;
export const usedView: ToolSummary = (count) => (count === 1 ? "used a view" : `used views ${count} times`);
export const sentFile: ToolSummary = (count) => (count === 1 ? "sent a file" : `sent ${count} files`);
export const usedTerminal: ToolSummary = (count) =>
	count === 1 ? "used the terminal" : `used the terminal ${count} times`;
export const askedAgent: ToolSummary = (count) => (count === 1 ? "asked an agent" : `asked ${count} agents`);
export const usedSubagent: ToolSummary = (count) => (count === 1 ? "used a subagent" : `used subagents ${count} times`);
export const lookedThroughHistory: ToolSummary = () => "looked through the history";
export const handedOff: ToolSummary = () => "handed off";

/** Words for a tool without its own summary. */
export const usedTool =
	(name: string): ToolSummary =>
	(count) =>
		count === 1 ? `used ${name}` : `used ${name} ${count} times`;

/** The built-in tools' summaries, contributed once by the TUI core facet. */
export const builtinToolSummaries: Readonly<Record<string, ToolSummary>> = {
	bash: ranCommand,
	read: readFile,
	write: editedFile,
	edit: editedFile,
	codemode: ranScript,
	send_file: sentFile,
	terminal: usedTerminal,
	agent: askedAgent,
	subagent: usedSubagent,
	history_search: lookedThroughHistory,
	history_read: lookedThroughHistory,
	history_handoff: handedOff,
	artifact_list: workedOnArtifact,
	artifact_read: workedOnArtifact,
	artifact_write: workedOnArtifact,
	artifact_edit: workedOnArtifact,
	artifact_show: workedOnArtifact,
	artifact_open: workedOnArtifact,
	artifact_delete: workedOnArtifact,
	artifact_html_errors: workedOnArtifact,
	artifact_html_logs: workedOnArtifact,
	artifact_html_eval: workedOnArtifact,
	artifact_html_state: workedOnArtifact,
	artifact_html_set_state: workedOnArtifact,
	view_list: usedView,
	view_open: usedView,
	view_close: usedView,
	view_arrange: usedView,
	view_resolve: usedView,
};
