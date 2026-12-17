import fs from "node:fs";

const taskArg = process.argv.find((arg) => arg.startsWith("@"));
if (!taskArg) throw new Error("Missing @file task argument");
const prompt = fs.readFileSync(taskArg.slice(1), "utf8");
if (!prompt.startsWith("Task: ")) throw new Error("Missing task prefix");
const task = prompt.slice("Task: ".length);
const requestedModelIndex = process.argv.indexOf("--model");
const requestedModel = requestedModelIndex >= 0 ? process.argv[requestedModelIndex + 1] : "fixture-model";

const zeroUsage = () => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const assistant = (text, options = {}) => ({
	role: "assistant",
	content: options.toolCall
		? [
				{ type: "text", text },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
			]
		: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "fixture",
	model: options.model ?? requestedModel,
	usage: options.usage ?? zeroUsage(),
	stopReason: options.stopReason ?? "stop",
	...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
	timestamp: Date.now(),
});

const emit = (event, onWritten) => process.stdout.write(`${JSON.stringify(event)}\n`, onWritten);
const emitMessage = (message, onWritten) => emit({ type: "message_end", message }, onWritten);

if (task.startsWith("workspace:")) {
	const [command, assignment] = task.split("\n\nThis is a private Git worktree.");
	const [file] = JSON.parse(assignment.slice(assignment.indexOf("files: ") + "files: ".length, -1));
	fs.writeFileSync(file, JSON.stringify({
		cwd: process.cwd(),
		assignment,
		gitVariables: Object.keys(process.env).filter((name) => /^GIT_/i.test(name)),
	}));
	if (command === "workspace:hold") setInterval(() => {}, 1000);
	else emitMessage(assistant(command.slice("workspace:".length)));
} else if (task.startsWith("record-argv:")) {
	fs.writeFileSync(task.slice("record-argv:".length), JSON.stringify(process.argv));
	emitMessage(assistant("done"));
} else if (task.startsWith("record-invocation:")) {
	fs.writeFileSync(
		task.slice("record-invocation:".length),
		JSON.stringify({ argv: process.argv, cwd: process.cwd() }),
	);
	emitMessage(assistant("done"));
} else if (task === "plain") {
	emitMessage(assistant("done"));
} else if (task === "length") {
	emitMessage(assistant("partial answer", { stopReason: "length" }));
} else if (task === "no-answer") {
	process.stderr.write("startup diagnostic\n");
} else if (task === "unfinished-tool") {
	emitMessage(assistant("working", { stopReason: "toolUse", toolCall: true }));
} else if (task === "multipart") {
	const message = assistant("first $& $$ $' $` {previous}\r\n");
	message.content.push({ type: "thinking", thinking: "not part of the answer" });
	message.content.push({ type: "text", text: '  "quotes" & | < > ^ % ! \u{1D11E}\t ' });
	emitMessage(message);
} else if (task.startsWith("echo:")) {
	emitMessage(assistant(task.slice("echo:".length)));
} else if (task === "tool-then-final") {
	emitMessage(assistant("working", { stopReason: "toolUse", toolCall: true }));
	setTimeout(() => emitMessage(assistant("finished")), 150);
} else if (task === "stream-tools") {
	emit({
		type: "message_start",
		message: {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "fixture",
			model: requestedModel,
			usage: zeroUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		},
	});
	const deltaLine = `${JSON.stringify({
		type: "message_update",
		usage: zeroUsage(),
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "streamed " },
	})}\n`;
	// One wire line arrives in two writes, so the reader must reassemble it before parsing.
	process.stdout.write(deltaLine.slice(0, 20));
	setTimeout(() => {
		process.stdout.write(deltaLine.slice(20));
		for (const assistantMessageEvent of [
			{ type: "toolcall_start", contentIndex: 1, id: "call-1", toolName: "read" },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":"README.md' },
		]) emit({ type: "message_update", usage: zeroUsage(), assistantMessageEvent });
		emitMessage(assistant("streamed ", { stopReason: "toolUse", toolCall: true }));
		emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "README.md" } });
		emit({
			type: "tool_execution_update",
			toolCallId: "call-1",
			toolName: "read",
			args: {},
			partialResult: { content: [{ type: "text", text: "partial output" }] },
		});
		emit({
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "read",
			result: { content: [{ type: "text", text: "final output" }] },
			isError: false,
		});
		emitMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text", text: "final output" }],
			isError: false,
			timestamp: Date.now(),
		});
		emitMessage(assistant("finished"));
	}, 20);
} else if (task.startsWith("tool-wait:")) {
	const releaseFile = task.slice("tool-wait:".length);
	emitMessage(assistant("working", { stopReason: "toolUse", toolCall: true }));
	const timer = setInterval(() => {
		if (!fs.existsSync(releaseFile)) return;
		clearInterval(timer);
		emitMessage(assistant("finished"));
	}, 10);
} else if (task === "signal") {
	process.kill(process.pid, "SIGTERM");
} else if (task === "error" || task === "model-error") {
	process.stderr.write("stderr evidence\n");
	const message = assistant("assistant evidence", { stopReason: "error", errorMessage: "provider evidence" });
	message.content.push({ type: "text", text: "more assistant evidence" });
	emitMessage(message);
	if (task === "error") process.exitCode = 1;
} else if (task.startsWith("large")) {
	emitMessage(assistant(`${"x".repeat(60 * 1024)}\n${"line\n".repeat(2100)}`));
} else if (task.startsWith("ignore-sigterm:")) {
	process.on("SIGTERM", () => {});
	// The pid file tells the test to abort, so write it only once SIGTERM is ignored and the partial
	// message has reached the pipe. Earlier, a signal could kill the child before it sent the message.
	emitMessage(assistant("partial", { stopReason: "toolUse" }), () => {
		fs.writeFileSync(task.slice("ignore-sigterm:".length), String(process.pid));
	});
	setInterval(() => {}, 1000);
} else if (task.startsWith("hold:")) {
	fs.appendFileSync(task.slice("hold:".length), `${process.pid}\n`);
	setInterval(() => {}, 1000);
} else {
	process.stderr.write(`Unknown fixture task: ${task}\n`);
	process.exitCode = 2;
}
