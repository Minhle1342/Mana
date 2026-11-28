/**
 * The `web_fetch` tool as an extension. The CLI loads it as a built-in extension; SDK users add
 * `createWebFetchExtension()` to their extension factories.
 *
 * It is registered active: it needs no credential and makes no request until the model calls it.
 * Disable it with `-builtin:web-fetch` or a `--tools` loadout.
 */

import type { ExtensionFactory } from "../../core/extensions/types.ts";
import { createWebFetchToolDefinition } from "./tool.ts";

export function createWebFetchExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool(createWebFetchToolDefinition());
	};
}

export default createWebFetchExtension();
