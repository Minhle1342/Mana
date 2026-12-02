// A transient read-only rendering of the existing Durable conversation, not another AgentSession.
import type { AgentState, ConversationView, LiveState } from "@earendil-works/pi-durable";
import { type Component, getKeybindings, Markdown, truncateToWidth } from "@earendil-works/pi-tui";
import type { ChildSummary } from "../../../core/durable/manager.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";

/** Renders committed messages and live progress; keyboard input supports scrolling and back only. */
export class SubagentConversation implements Component {
	private readonly child: ChildSummary;
	private readonly back: () => void;
	private readonly height: () => number;
	private view?: ConversationView;
	private offset = 0;
	private following = true;
	constructor(child: ChildSummary, back: () => void, height: () => number) {
		this.child = child;
		this.back = back;
		this.height = height;
	}
	setView(view: ConversationView): void {
		this.view = view;
	}
	invalidate(): void {}
	render(width: number): string[] {
		const view = this.view;
		// Durable's structural view mounts these built-in document kinds with their declared types.
		const live = view?.docs["pi.live"] as LiveState | undefined;
		const agent = view?.docs["pi.agent"] as AgentState | undefined;
		const parts: string[] = [];
		for (const entry of view?.entries ?? []) {
			for (const message of entry.model ?? []) {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.flatMap((part) =>
									part.type === "text"
										? [part.text]
										: part.type === "toolCall"
											? [`Tool: ${part.name}\n${JSON.stringify(part.arguments)}`]
											: [],
								)
								.join("\n");
				parts.push(`**${message.role}**\n\n${text}`);
			}
		}
		const partial = live?.generation?.message?.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("");
		if (partial) parts.push(partial);
		for (const tool of live?.tools ?? []) parts.push(`**${tool.name}: ${tool.status}**\n\n${tool.output ?? ""}`);
		const lines = new Markdown(parts.join("\n\n"), 0, 0, getMarkdownTheme()).render(Math.max(1, width));
		const available = Math.max(1, this.height() - 3);
		const max = Math.max(0, lines.length - available);
		this.offset = this.following ? max : Math.min(this.offset, max);
		const model = agent?.model ? ` | ${agent.model.provider}/${agent.model.modelId}` : "";
		return [
			truncateToWidth(theme.bold(`Subagent: ${this.child.name}${model}`), width),
			truncateToWidth(theme.fg("muted", this.child.cwd), width),
			...lines.slice(this.offset, this.offset + available),
			truncateToWidth(theme.fg("muted", "Read only | scroll to inspect | back to parent"), width),
		];
	}
	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.back();
		else if (keys.matches(data, "tui.select.up")) {
			this.following = false;
			this.offset = Math.max(0, this.offset - 1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.following = false;
			this.offset++;
		} else if (keys.matches(data, "tui.select.pageUp")) {
			this.following = false;
			this.offset = Math.max(0, this.offset - Math.max(1, this.height() - 3));
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.following = false;
			this.offset += Math.max(1, this.height() - 3);
		}
	}
}
