// Admit each child result once at a parent transcript boundary, then acknowledge its durable outbox item.
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { SessionBoundaryDraft } from "../extensions/types.ts";
import type { SessionManager } from "../session-manager.ts";
import type { DurableAgentManager } from "./manager.ts";

const reportDetails = Compile(Type.Object({ reportId: Type.String(), childId: Type.String() }));
export const AGENT_REPORT_TYPE = "agents-report";

/** Collects report drafts; only a later observed transcript append permits outbox acknowledgement. */
export class AgentReportBridge {
	private readonly parent: SessionManager;
	private readonly host: Pick<DurableAgentManager, "reports" | "acknowledge">;

	constructor(parent: SessionManager, host: Pick<DurableAgentManager, "reports" | "acknowledge">) {
		this.parent = parent;
		this.host = host;
	}

	/** Returns drafts only for the active origin branch; duplicate persisted reports are acknowledged, not repeated. */
	async collect(): Promise<SessionBoundaryDraft[]> {
		const branch = this.parent.getBranch();
		const drafts: SessionBoundaryDraft[] = [];
		for (const report of await this.host.reports()) {
			if (report.branchId && !branch.some((entry) => entry.id === report.branchId)) continue;
			const persisted = branch.some(
				(entry) =>
					entry.type === "custom_message" &&
					entry.customType === AGENT_REPORT_TYPE &&
					// Trust boundary: custom-entry details are user-editable JSONL, not a typed report receipt.
					reportDetails.Check(entry.details) &&
					entry.details.reportId === report.id,
			);
			if (persisted) {
				await this.host.acknowledge(report.id);
				continue;
			}
			const outcome = report.outcome;
			const text =
				outcome.status === "answered"
					? outcome.answer
					: outcome.status === "failed"
						? outcome.error
						: "Stopped without an answer";
			drafts.push({
				type: "custom_message",
				customType: AGENT_REPORT_TYPE,
				display: true,
				content: `[Agent ${report.name}: ${outcome.status}] ${text}`,
				details: { reportId: report.id, childId: report.childId },
			});
		}
		return drafts;
	}

	/** A persisted report without a later assistant response still needs a parent continuation after reopen. */
	needsContinuation(): boolean {
		const branch = this.parent.getBranch();
		const report = branch.findLastIndex(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === AGENT_REPORT_TYPE &&
				reportDetails.Check(entry.details),
		);
		return (
			report >= 0 &&
			!branch.slice(report + 1).some((entry) => entry.type === "message" && entry.message.role === "assistant")
		);
	}
}
