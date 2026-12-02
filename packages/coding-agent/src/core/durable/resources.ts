// Preserve the mandatory host lifecycle extension when resources reload, including with SDK-provided loaders.
import { createEventBus } from "../event-bus.ts";
import { loadExtensionFromFactory } from "../extensions/loader.ts";
import type { ExtensionFactory, LoadExtensionsResult } from "../extensions/types.ts";
import type { ResourceLoader } from "../resource-loader.ts";

/** Appends the host boundary handler after user handlers so continuation decisions have already been collected. */
export async function withAgentLifecycle(
	loader: ResourceLoader,
	cwd: string,
	factory: ExtensionFactory,
): Promise<ResourceLoader> {
	const events = createEventBus();
	let extensions: LoadExtensionsResult;
	const attach = async () => {
		const base = loader.getExtensions();
		const extension = await loadExtensionFromFactory(factory, cwd, events, base.runtime, "builtin:agents-lifecycle");
		extension.hidden = true;
		extensions = { ...base, extensions: [...base.extensions, extension] };
	};
	await attach();
	return {
		getExtensions: () => extensions,
		getSkills: () => loader.getSkills(),
		getPrompts: () => loader.getPrompts(),
		getThemes: () => loader.getThemes(),
		getAgentsFiles: () => loader.getAgentsFiles(),
		getSystemPrompt: () => loader.getSystemPrompt(),
		getSystemPromptSource: () => loader.getSystemPromptSource(),
		getAppendSystemPrompt: () => loader.getAppendSystemPrompt(),
		getAppendSystemPromptSources: () => loader.getAppendSystemPromptSources(),
		extendResources: (paths) => loader.extendResources(paths),
		reload: async (options) => {
			await loader.reload(options);
			await attach();
		},
	};
}
