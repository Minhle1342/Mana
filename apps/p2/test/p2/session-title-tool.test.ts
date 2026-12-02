// Session naming is offered only while answering the first user input, including after recovery or compaction.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getCurrentTools, type Message } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type EntryId,
	type EntryRecord,
	type GenerationHooks,
	type HookApi,
	ROOT_CONVERSATION_ID,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { renameSession } from "../../plugins/sessions/worker.ts";

const extension = renameSession(() => {
	throw new Error("A refused call must not reach the session");
});
const tool = extension.tools![0]!;
// hook() stores the task-specific handlers as object; this extension registers GenerationHooks.
const hooks = extension.hooks![0]!.handlers as Partial<GenerationHooks>;
const messages: readonly Message[] = [
	{ role: "system", content: "", toolsAdded: [tool], timestamp: 1 },
	{ role: "user", content: "Sửa lỗi đăng nhập", timestamp: 2 },
];

function api(kinds: string[], conversationId = ROOT_CONVERSATION_ID): HookApi & ToolExecutionApi {
	const entries: EntryRecord[] = kinds.map((kind, index) => ({
		id: (index + 1) as EntryId,
		conversationId,
		kind,
	}));
	// Only the committed history and clock are used by this hook; pages deliberately contain one entry.
	return {
		conversationId,
		now: () => 3,
		entries: async (query: Parameters<HookApi["entries"]>[0]) => {
			const items = entries.filter((entry) => entry.id >= (query.minEntryId ?? 0)).slice(0, 1);
			return { items };
		},
		commit: async (change: (tx: Tx) => unknown) =>
			change({
				scanEntries: async (query: Parameters<Tx["scanEntries"]>[0]) => ({
					items: entries.filter((entry) => entry.id >= (query.minEntryId ?? 0)).slice(0, 1),
				}),
			} as unknown as Tx),
	} as unknown as HookApi & ToolExecutionApi;
}

describe("session title tool", () => {
	it("keeps the tool throughout the first input's tool rounds", async () => {
		for (const kinds of [["p2.input"], ["p2.input", "pi.system", "pi.assistant", "pi.tool"]]) {
			assert.equal(await hooks.beforeRequest!({ messages }, api(kinds), BACKGROUND_CONTEXT), undefined);
		}
	});

	it("removes the tool after a second input, using raw history rather than compacted context", async () => {
		const read = api(["p2.input", "pi.assistant", "pi.system", "p2.input"]);
		const result = await hooks.beforeRequest!({ messages }, read, BACKGROUND_CONTEXT);
		assert.ok(result);
		assert.ok(!getCurrentTools(result.messages).some((each) => each.name === "rename_session"));
	});

	it("handles chat mentions and plain Durable inputs", async () => {
		for (const kind of ["chat.mention", "pi.user"]) {
			assert.equal(await hooks.beforeRequest!({ messages }, api([kind]), BACKGROUND_CONTEXT), undefined);
			assert.ok(await hooks.beforeRequest!({ messages }, api([kind, kind]), BACKGROUND_CONTEXT));
		}
	});

	it("does not offer naming before input or in another conversation", async () => {
		assert.ok(await hooks.beforeRequest!({ messages }, api([]), BACKGROUND_CONTEXT));
		assert.ok(await hooks.beforeRequest!({ messages }, api(["p2.input"], 2 as ConversationId), BACKGROUND_CONTEXT));
	});

	it("refuses later calls even if the model remembers the tool", async () => {
		const result = await tool.execute(
			{ title: "Tên mới" },
			api(["p2.input", "p2.input"]) as ToolExecutionApi,
			BACKGROUND_CONTEXT,
		);
		assert.equal(result.isError, true);
	});

	it("requires the first user's language instead of the instructions' English", () => {
		assert.match(tool.description, /MUST.*language.*first user message/);
		assert.match(tool.description, /Do not.*English.*instructions/);
	});
});
