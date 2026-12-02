/**
 * Durable agents
 *
 * `createAgentSession()` returns an `agents` host next to `session`. It runs independent Durable
 * conversations on the parent's model, thinking level and working directory, and a group run waits
 * for every child answer.
 *
 * The `agents` tool is opt-in. A host enables it through `defaultTools` (`tools` would replace the
 * whole selection), so the model can call it. This example keeps the tool available and drives the
 * same host from the SDK with `agents.run()`.
 *
 * Children run Durable's own `read`, `write`, `edit` and `bash`; coding-agent extensions and MCP
 * tools are not installed in them. Await `agents.close()` before `session.dispose()`: closing
 * suspends unfinished child work instead of finishing it.
 */

import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

const cwd = process.cwd();
const agentDir = getAgentDir();
const settingsManager = SettingsManager.create(cwd, agentDir);

// Pass the loader in so the session does not reload it, which would re-read the settings files.
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
await resourceLoader.reload();

// `+name` adds to the configured defaults instead of replacing them.
settingsManager.applyOverrides({ defaultTools: ["+agents"] });

// An in-memory parent keeps this example out of the session directory. Children still need a
// store, which lives under the agent directory when the parent has no session file.
const { session, agents } = await createAgentSession({
	cwd,
	agentDir,
	resourceLoader,
	settingsManager,
	sessionManager: SessionManager.inMemory(cwd),
});

try {
	console.log("Active tools:", session.getActiveToolNames().join(", "));

	// The first argument is the group id: rerunning it reuses the committed children.
	// Progress arrives in completion order; `results` keeps request order.
	const { results } = await agents.run(
		"example-group",
		[
			{ name: "reader", task: "Read README.md and list its section headings." },
			{
				name: "summariser",
				task: "Read src/core/durable/manager.ts and summarise its public operations.",
				tools: ["read"],
			},
		],
		undefined, // no cancellation signal
		(result) => console.log(`settled: ${result.name} (${result.status})`),
	);

	for (const result of results) {
		console.log(`${result.name}: ${result.status}\n${result.answer ?? result.error ?? ""}`);
	}
} finally {
	// Suspend and release the child host before disposing the parent session.
	await agents.close();
	session.dispose();
}
