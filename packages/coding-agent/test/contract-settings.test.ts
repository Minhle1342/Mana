import { setKeybindings } from "@earendil-works/pi-tui";
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { SettingsSchema } from "../src/core/settings-schema.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../src/modes/interactive/components/settings-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

describe("contract tools settings", () => {
	it("defaults to true and preserves false across reload and a new manager", async () => {
		const storage = new InMemorySettingsStorage();
		const manager = SettingsManager.fromStorage(storage);
		expect(manager.getContractTools()).toBe(true);
		manager.setContractTools(false);
		await manager.flush();
		await manager.reload();
		expect(manager.getContractTools()).toBe(false);
		expect(SettingsManager.fromStorage(storage).getContractTools()).toBe(false);
		manager.setContractTools(true);
		await manager.flush();
		expect(SettingsManager.fromStorage(storage).getContractTools()).toBe(true);
	});

	it("honors project overrides only when trusted", () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ contractTools: true }));
		storage.withLock("project", () => JSON.stringify({ contractTools: false }));
		expect(SettingsManager.fromStorage(storage).getContractTools()).toBe(false);
		expect(SettingsManager.fromStorage(storage, { projectTrusted: false }).getContractTools()).toBe(true);
	});

	it("accepts booleans and rejects non-boolean configuration", () => {
		const validator = Compile(SettingsSchema);
		expect(validator.Check({ contractTools: false })).toBe(true);
		expect(validator.Check({ contractTools: "false" })).toBe(false);
	});

	it("cycles the settings row through true and false", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
		const values: boolean[] = [];
		const config = {
			contractTools: true,
			warnings: {},
			defaultModel: "not set",
			availableDefaultModels: [],
			modelThinkingLevels: {},
			availableThemes: [],
		} as unknown as SettingsConfig;
		const callbacks = {
			onContractToolsChange: (contract: boolean) => values.push(contract),
		} as unknown as SettingsCallbacks;
		const list = new SettingsSelectorComponent(config, callbacks).getSettingsList();
		list.selectItem("contract-tools");
		list.handleInput("\r");
		list.handleInput("\r");
		expect(values).toEqual([false, true]);
	});
});
