import { type AutocompleteProvider, type Component, setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getChangelogPath, VERSION } from "../src/config.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { runManaUpdate } from "../src/core/mana-self-update.ts";
import { ReleaseDialog } from "../src/modes/interactive/components/release-dialog.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import * as changelog from "../src/utils/changelog.ts";

vi.mock("../src/core/mana-self-update.ts", () => ({ runManaUpdate: vi.fn() }));
vi.mock("../src/utils/changelog.ts", async (actual) => ({
	...(await actual<typeof changelog>()),
	parseChangelog: vi.fn(),
}));

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
beforeEach(() => vi.resetAllMocks());

function createContext() {
	let overlay: Component | undefined;
	const handle = {
		hide: vi.fn(() => {
			overlay = undefined;
		}),
	};
	const session = {
		isStreaming: false,
		isCompacting: false,
		isBashRunning: false,
		pendingMessageCount: 0,
		promptTemplates: [],
		extensionRunner: { getRegisteredCommands: () => [] },
	};
	const methods = Object.getOwnPropertyDescriptors(InteractiveMode.prototype);
	const context = {
		manaUpdateAvailable: false,
		showStartScreen: true,
		skillCommands: new Map(),
		setupAutocompleteProvider: vi.fn(),
		get setManaUpdateAvailable() {
			return methods.setManaUpdateAvailable.value as (available: boolean) => void;
		},
		get createBaseAutocompleteProvider() {
			return methods.createBaseAutocompleteProvider.value as () => AutocompleteProvider;
		},
		sessionManager: {
			getCwd: () => "workspace with spaces",
			isPersisted: () => false,
		},
		session,
		defaultEditor: { onSubmit: undefined as ((text: string) => Promise<void>) | undefined },
		editor: { setText: vi.fn(), addToHistory: vi.fn() },
		handleBtwCommand: () => false,
		tabManager: { getAllTabs: () => [{ session }] },
		isStartScreenVisible: vi.fn(() => true),
		settingsManager: {
			getEnableSkillCommands: () => false,
			getGlobalSettings: () => ({ npmCommand: ["npm"] }),
			getLastChangelogVersion: vi.fn((): string | undefined => undefined),
			setLastChangelogVersion: vi.fn(),
		},
		ui: {
			hasOverlay: () => overlay !== undefined,
			terminal: { rows: 30 },
			showOverlay: vi.fn((dialog: Component) => {
				overlay = dialog;
				return handle;
			}),
			requestRender: vi.fn(),
			renderNow: vi.fn(() => overlay?.render(60)),
		},
		getOverlay: () => overlay,
		get handleManaUpdate() {
			return methods.handleManaUpdate.value as () => Promise<void>;
		},
		get confirmManaRelease() {
			return methods.confirmManaRelease.value as (title: string, message: string) => Promise<boolean>;
		},
		get showManaReleaseNotes() {
			return methods.showManaReleaseNotes.value as (source: "startup" | "command") => void;
		},
		createChangelogMarkdown: (content: string): Component => ({ render: () => [content], invalidate() {} }),
		reportInstallTelemetry: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		shutdown: vi.fn(async () => {}),
	};
	return context;
}

function chooseYes(dialog: Component | undefined): void {
	if (!(dialog instanceof ReleaseDialog)) throw new Error("Expected a Mana release dialog");
	dialog.handleInput("\x1b[A");
	dialog.handleInput("\r");
}

describe("Mana interactive update", () => {
	it("suggests /update only on the start screen with a newer release", async () => {
		const context = createContext();
		const suggest = async () => {
			const result = await context.createBaseAutocompleteProvider().getSuggestions(["/up"], 0, 3, {
				signal: AbortSignal.timeout(1000),
			});
			return result?.items.some(({ label }) => label === "update") ?? false;
		};
		expect(await suggest()).toBe(false);
		context.setManaUpdateAvailable(true);
		expect(await suggest()).toBe(true);
		context.showStartScreen = false;
		expect(await suggest()).toBe(false);
		context.showStartScreen = true;
		context.setManaUpdateAvailable(false);
		expect(await suggest()).toBe(false);
	});
	it("does not install if the user chooses No and consumes slash commands locally", async () => {
		const context = createContext();
		const setup = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "setupEditorSubmitHandler")?.value;
		setup.call(context);
		const pending = context.defaultEditor.onSubmit?.("/update");
		expect(context.getOverlay()?.render(60).join("\n")).toContain("Update Mana?");
		context.getOverlay()?.handleInput?.("\r");
		await pending;
		expect(runManaUpdate).not.toHaveBeenCalled();
		expect(context.ui.hasOverlay()).toBe(false);
	});

	it("guards non-startup editors and running work", async () => {
		const context = createContext();
		context.isStartScreenVisible.mockReturnValueOnce(false);
		await context.handleManaUpdate();
		expect(context.showStatus).toHaveBeenCalledWith("Open a new tab to update Mana.");
		context.session.isStreaming = true;
		await context.handleManaUpdate();
		expect(context.ui.showOverlay).not.toHaveBeenCalled();
	});

	it.each([true, false])("renders verified progress, then respects restart choice (%s)", async (restart) => {
		const context = createContext();
		context.setManaUpdateAvailable(true);
		vi.mocked(runManaUpdate).mockImplementationOnce(async (_npm, progress) => {
			progress({ percent: 40, message: "Installing v1.6.4" });
			expect(context.getOverlay()?.render(50).join("\n")).toContain("40%");
			progress({ percent: 100, message: "Installed v1.6.4" });
			return { kind: "installed", version: "1.6.4", entrypoint: "installed/cli.js" };
		});
		const pending = context.handleManaUpdate();
		chooseYes(context.getOverlay());
		await vi.waitFor(() => expect(context.getOverlay()?.render(60).join("\n")).toContain("Restart Mana now?"));
		expect(context.ui.renderNow.mock.results[0]?.value?.join("\n")).toContain("100%");
		expect(context.manaUpdateAvailable).toBe(false);
		if (restart) chooseYes(context.getOverlay());
		else context.getOverlay()?.handleInput?.("\x1b");
		await pending;
		if (restart) {
			expect(context.shutdown).toHaveBeenCalledWith({
				restart: { entrypoint: "installed/cli.js", args: ["--no-session"], cwd: "workspace with spaces" },
			});
		} else {
			expect(context.shutdown).not.toHaveBeenCalled();
			expect(context.showStatus).toHaveBeenCalledWith("Restart Mana to use the new version.");
		}
	});

	it("reports up to date and install failures without prompting to restart", async () => {
		const context = createContext();
		vi.mocked(runManaUpdate).mockResolvedValueOnce({ kind: "up-to-date", version: VERSION });
		const current = context.handleManaUpdate();
		chooseYes(context.getOverlay());
		await current;
		expect(context.showStatus).toHaveBeenCalledWith("Mana is up to date.");
		vi.mocked(runManaUpdate).mockRejectedValueOnce(new Error("Could not verify the updated installation."));
		const failed = context.handleManaUpdate();
		chooseYes(context.getOverlay());
		await failed;
		expect(context.showError).toHaveBeenCalledWith("Could not verify the updated installation.");
		expect(context.shutdown).not.toHaveBeenCalled();
		expect(context.getOverlay()).toBeUndefined();
	});
});

describe("Mana release notes", () => {
	it("shows installed upgrade notes once and opens the latest local release without changing the watermark", () => {
		const context = createContext();
		const [major, minor, patch] = VERSION.split(".").map(Number);
		vi.mocked(changelog.parseChangelog).mockImplementation((file) =>
			file === getChangelogPath()
				? [{ major, minor, patch, content: "Installed notes" }]
				: [{ major, minor, patch: patch + 1, content: "Future notes" }],
		);
		context.settingsManager.getLastChangelogVersion.mockReturnValue("0.0.0");
		context.showManaReleaseNotes("startup");
		expect(context.getOverlay()?.render(60).join("\n")).toContain("Installed notes");
		expect(context.getOverlay()?.render(60).join("\n")).not.toContain("Future notes");
		expect(context.settingsManager.setLastChangelogVersion).toHaveBeenCalledOnce();
		context.getOverlay()?.handleInput?.("\r");
		context.settingsManager.getLastChangelogVersion.mockReturnValue(VERSION);
		context.showManaReleaseNotes("startup");
		expect(context.getOverlay()).toBeUndefined();
		context.showManaReleaseNotes("command");
		const notes = context.getOverlay()?.render(60).join("\n");
		expect(notes).toContain(`Mana v${major}.${minor}.${patch + 1}`);
		expect(notes).toContain("Future notes");
		expect(context.settingsManager.setLastChangelogVersion).toHaveBeenCalledOnce();
	});
});
