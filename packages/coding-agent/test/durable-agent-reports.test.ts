import { describe, expect, it, vi } from "vitest";
import type { ChildReport } from "../src/core/durable/registry.ts";
import { AGENT_REPORT_TYPE, AgentReportBridge } from "../src/core/durable/report-bridge.ts";
import { SessionManager } from "../src/core/session-manager.ts";

describe("child report transcript admission", () => {
	it("does not acknowledge a draft before it is appended, and deduplicates after append before acknowledgement", async () => {
		const parent = SessionManager.inMemory();
		const origin = parent.appendMessage({ role: "user", content: "task", timestamp: 0 });
		const report: ChildReport = {
			id: "report-1",
			childId: "child-1",
			name: "reader",
			branchId: origin,
			outcome: { status: "answered", answer: "done" },
		};
		const acknowledge = vi.fn(async (_id: string) => {});
		const host = { reports: async () => [report], acknowledge };
		const bridge = new AgentReportBridge(parent, host);
		const [draft] = await bridge.collect();
		expect(acknowledge).not.toHaveBeenCalled();
		if (draft.type !== "custom_message") throw new Error("Expected report message");
		parent.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
		const reopened = new AgentReportBridge(parent, host);
		expect(await reopened.collect()).toEqual([]);
		expect(acknowledge).toHaveBeenCalledExactlyOnceWith("report-1");
		expect(reopened.needsContinuation()).toBe(true);
	});

	it("does not deliver or acknowledge another branch's result", async () => {
		const parent = SessionManager.inMemory();
		const acknowledge = vi.fn(async (_id: string) => {});
		const bridge = new AgentReportBridge(parent, {
			reports: async () => [
				{
					id: "report-1",
					childId: "child-1",
					name: "reader",
					branchId: "elsewhere",
					outcome: { status: "answered", answer: "done" },
				},
			],
			acknowledge,
		});
		expect(await bridge.collect()).toEqual([]);
		expect(acknowledge).not.toHaveBeenCalled();
	});

	it("keeps different logical results even when they contain identical text", async () => {
		const parent = SessionManager.inMemory();
		parent.appendCustomMessageEntry(AGENT_REPORT_TYPE, "same", true, { reportId: "old", childId: "child" });
		const bridge = new AgentReportBridge(parent, {
			reports: async () => [
				{
					id: "new",
					childId: "child",
					name: "reader",
					branchId: "",
					outcome: { status: "answered", answer: "same" },
				},
			],
			acknowledge: async () => {},
		});
		expect(await bridge.collect()).toHaveLength(1);
	});
});
