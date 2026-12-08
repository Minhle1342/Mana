// Renders one child's shared transcript inside the read-only overlay.
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	getKeybindings,
	type MarkdownTheme,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, ToolRenderers } from "../../../core/extensions/types.ts";
import type {
	SubagentViewMessage,
	SubagentViewSnapshot,
	SubagentViewSummary,
	SubagentViewTool,
} from "../../../core/subagent-views.ts";
import type { Theme } from "../theme/theme.ts";
import { AssistantMessageComponent } from "./assistant-message.ts";
import { keyHint } from "./keybinding-hints.ts";
import { ToolExecutionComponent, type ToolExecutionOptions } from "./tool-execution.ts";
import { UserMessageComponent } from "./user-message.ts";

export type SubagentConversationContext = {
	tui: TUI;
	theme: Theme;
	cwd: string;
	markdownTheme: MarkdownTheme;
	markdownTransformers: readonly MarkdownTransformer[];
	hideThinkingBlock: boolean;
	hiddenThinkingLabel: string;
	toolOptions: ToolExecutionOptions;
	resolveToolRenderers: (name: string) => ToolRenderers | undefined;
};

/** Renders a read-only transcript with local scrolling and tool output controls. */
export class SubagentConversation implements Component {
	private readonly child: SubagentViewSummary;
	private readonly back: () => void;
	private readonly height: () => number;
	private readonly context: SubagentConversationContext;
	private readonly transcript = new Container();
	private messages: { message: SubagentViewMessage; component: Component }[] = [];
	private tools = new Map<string, { tool: SubagentViewTool; component: ToolExecutionComponent }>();
	private live?: { value: string | AssistantMessage; component: AssistantMessageComponent };
	private toolsExpanded = false;
	private view?: SubagentViewSnapshot;
	private offset = 0;
	private following = true;
	constructor(
		child: SubagentViewSummary,
		back: () => void,
		height: () => number,
		context: SubagentConversationContext,
	) {
		this.child = child;
		this.back = back;
		this.height = height;
		this.context = context;
	}
	setView(view: SubagentViewSnapshot): void {
		this.view = view;
	}
	invalidate(): void {
		this.transcript.invalidate();
	}

	private assistant(): AssistantMessageComponent {
		const { hideThinkingBlock, markdownTheme, hiddenThinkingLabel, toolOptions, markdownTransformers } = this.context;
		return new AssistantMessageComponent(
			undefined,
			hideThinkingBlock,
			markdownTheme,
			hiddenThinkingLabel,
			toolOptions.outputPad,
			markdownTransformers,
		);
	}

	private updateTool(tool: SubagentViewTool): ToolExecutionComponent {
		const previous = this.tools.get(tool.callId);
		const old = previous?.tool;
		let component = previous?.component;
		const started = tool.started ?? tool.status !== "pending";
		const wasStarted = old?.started ?? (old !== undefined && old.status !== "pending");
		if (!component || old?.name !== tool.name || (wasStarted && !started)) {
			component = new ToolExecutionComponent(
				tool.name,
				tool.callId,
				tool.args ?? {},
				this.context.toolOptions,
				this.context.resolveToolRenderers(tool.name),
				this.context.tui,
				this.child.followsCwd === false ? this.child.cwd : this.context.cwd,
			);
			if (this.toolsExpanded) component.setExpanded(true);
			component.setArgsComplete();
			if (started) component.markExecutionStarted();
			this.updateToolResult(component, tool);
			return component;
		}
		if (old.args !== tool.args) component.updateArgs(tool.args ?? {});
		if (!wasStarted && started) component.markExecutionStarted();
		if (old.result !== tool.result || old.output !== tool.output || old.status !== tool.status)
			this.updateToolResult(component, tool);
		return component;
	}

	private updateToolResult(component: ToolExecutionComponent, tool: SubagentViewTool): void {
		const finished = tool.status === "done" || tool.status === "error";
		if (tool.result) {
			component.updateResult({ ...tool.result, content: [...tool.result.content] }, !finished);
		} else {
			component.updateResult(
				{ content: tool.output ? [{ type: "text", text: tool.output }] : [], isError: tool.status === "error" },
				!finished,
			);
		}
	}

	private sync(view: SubagentViewSnapshot): void {
		const { markdownTheme, markdownTransformers, toolOptions } = this.context;
		this.messages = view.messages.map((message, index) => {
			const previous = this.messages[index];
			if (
				previous?.message.role === message.role &&
				previous.message.text === message.text &&
				previous.message.message === message.message
			)
				return previous;
			const full = message.message;
			if (full?.role === "user" || (!full && message.role === "user")) {
				const content = full?.content ?? message.text;
				const text =
					typeof content === "string"
						? content
						: content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
				return {
					message: { ...message },
					component: new UserMessageComponent(text, markdownTheme, toolOptions.outputPad, markdownTransformers),
				};
			}
			const component = this.assistant();
			component.updateContent(full?.role === "assistant" ? full : fauxAssistantMessage(message.text));
			return { message: { ...message }, component };
		});

		const tools = new Map<string, { tool: SubagentViewTool; component: ToolExecutionComponent }>();
		const toolGroups = new Map<number | undefined, ToolExecutionComponent[]>();
		for (const tool of view.tools) {
			const component = this.updateTool(tool);
			tools.set(tool.callId, { tool: { ...tool }, component });
			const index =
				tool.messageIndex !== undefined && this.messages[tool.messageIndex] ? tool.messageIndex : undefined;
			const group = toolGroups.get(index);
			if (group) group.push(component);
			else toolGroups.set(index, [component]);
		}
		this.tools = tools;

		const live = view.liveMessage ?? view.live;
		if (!live) this.live = undefined;
		else if (this.live?.value !== live) {
			const component = this.live?.component ?? this.assistant();
			component.updateContent(typeof live === "string" ? fauxAssistantMessage(live) : live, true);
			this.live = { value: live, component };
		}
		this.transcript.children = this.messages.flatMap(({ component }, index) => [
			component,
			...(toolGroups.get(index) ?? []),
		]);
		if (this.live) this.transcript.addChild(this.live.component);
		this.transcript.children.push(...(toolGroups.get(undefined) ?? []));
	}

	private availableRows(): number {
		return Math.max(1, this.height() - (this.child.followsCwd === false ? 3 : 2));
	}

	render(width: number): string[] {
		const view = this.view;
		if (view) {
			this.sync(view);
			this.view = undefined;
		}
		const lines = this.transcript.render(Math.max(1, width));
		const available = this.availableRows();
		const max = Math.max(0, lines.length - available);
		this.offset = this.following ? max : Math.min(this.offset, max);
		const { theme } = this.context;
		const model = this.child.model ? ` · ${this.child.model}` : "";
		return [
			truncateToWidth(theme.bold(`${this.child.name}${model}`), width),
			...(this.child.followsCwd === false ? [truncateToWidth(theme.fg("muted", this.child.cwd), width)] : []),
			...lines.slice(this.offset, this.offset + available),
			truncateToWidth(
				theme.fg(
					"muted",
					`↑↓ scroll · Esc back · read only · ${keyHint("app.tools.expand", this.toolsExpanded ? "collapse tools" : "expand tools")}`,
				),
				width,
			),
		];
	}
	handleInput(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "tui.select.cancel")) this.back();
		else if (keys.matches(data, "app.tools.expand")) {
			this.toolsExpanded = !this.toolsExpanded;
			for (const { component } of this.tools.values()) component.setExpanded(this.toolsExpanded);
		} else if (keys.matches(data, "tui.select.up")) {
			this.following = false;
			this.offset = Math.max(0, this.offset - 1);
		} else if (keys.matches(data, "tui.select.down")) {
			this.following = false;
			this.offset++;
		} else if (keys.matches(data, "tui.select.pageUp")) {
			this.following = false;
			this.offset = Math.max(0, this.offset - this.availableRows());
		} else if (keys.matches(data, "tui.select.pageDown")) {
			this.following = false;
			this.offset += this.availableRows();
		}
	}
}
