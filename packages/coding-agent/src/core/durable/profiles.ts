// Explicit Durable profiles use the user agent Markdown format, without project discovery.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "../../utils/frontmatter.ts";

export function loadAgentProfile(agentDir: string, name: string) {
	const dir = join(agentDir, "agents");
	const entries = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [];
	let match: (ReturnType<typeof parseFrontmatter> & { path: string }) | undefined;
	let fileError: Error | undefined;
	for (const entry of entries) {
		if (!entry.name.endsWith(".md") || (!entry.isFile() && !entry.isSymbolicLink())) continue;
		const path = join(dir, entry.name);
		let parsed: ReturnType<typeof parseFrontmatter>;
		try {
			parsed = parseFrontmatter(readFileSync(path, "utf8"));
		} catch (cause) {
			if (entry.name === `${name}.md`) fileError = new Error(`Invalid agent profile ${name} (${path}): ${cause}`);
			continue;
		}
		if (parsed.frontmatter.name === name) {
			if (match) throw new Error(`Duplicate agent profile ${name} in ${dir}`);
			match = { ...parsed, path };
		} else if (entry.name === `${name}.md` && typeof parsed.frontmatter.name !== "string") {
			fileError = new Error(`Invalid agent profile ${name} (${path}): expected a frontmatter name`);
		}
	}
	// A filename is only a hint for diagnostics when a malformed file has no readable profile name.
	if (!match) throw fileError ?? new Error(`Agent profile ${name} not found in ${dir}`);
	const {
		frontmatter: { description, model, tools },
		body,
		path,
	} = match;
	const invalid = `Invalid agent profile ${name} (${path})`;
	if (typeof description !== "string" || !description.trim() || !body.trim()) {
		throw new Error(`${invalid}: expected a description and Markdown instructions`);
	}
	if (model !== undefined && (typeof model !== "string" || !model.trim())) {
		throw new Error(`${invalid}: model must be a nonempty string`);
	}
	const names = typeof tools === "string" ? tools.split(",") : tools;
	if (
		names !== undefined &&
		(!Array.isArray(names) || !names.every((tool) => typeof tool === "string" && tool.trim()))
	) {
		throw new Error(`${invalid}: tools must be a list of nonempty names`);
	}
	return { instructions: body, model, tools: names?.map((tool: string) => tool.trim()) };
}
