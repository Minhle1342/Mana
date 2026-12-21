import { extname } from "node:path";
import { type ParserPlugin, parse } from "@babel/parser";

/** Extract declarations from the supplied source, never by loading the user's module. */
export function readSymbols(path: string, source: string, names: string[]): string {
	const ext = extname(path).toLowerCase();
	if (!/^\.(?:[cm]?[jt]s|[jt]sx)$/.test(ext))
		throw new Error("Symbol reads support JavaScript and TypeScript files only");
	if (!names.length || names.some((name) => !name.trim())) throw new Error("Provide at least one non-empty symbol");
	const plugins: ParserPlugin[] = ["decorators-legacy"];
	if (ext.includes("ts")) plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/i.test(path) }]);
	if (ext.endsWith("x") || ext === ".js") plugins.push("jsx");
	const { body } = parse(source, { sourceType: "unambiguous", plugins, attachComment: false }).program;
	const wanted = new Set(names);
	const missing = new Set(wanted);
	const parts: string[] = [];
	const select = (node: Pick<(typeof body)[number], "start" | "end" | "loc">, name: string, owner?: string) => {
		const qualified = owner ? `${owner}.${name}` : name;
		if (!wanted.has(name) && !wanted.has(qualified)) return;
		missing.delete(name);
		missing.delete(qualified);
		const { start, end } = node.loc!;
		parts.push(`[${qualified}, lines ${start.line}-${end.line}]\n${source.slice(node.start!, node.end!)}`);
	};
	for (const statement of body) {
		const decl =
			statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
				? statement.declaration
				: statement;
		if (!decl) continue;
		if (decl.type === "VariableDeclaration") {
			for (const { id } of decl.declarations) {
				if (id.type === "Identifier") select(statement, id.name);
			}
		} else if ("id" in decl && decl.id?.type === "Identifier") {
			select(statement, decl.id.name);
			if (decl.type !== "ClassDeclaration" && decl.type !== "TSInterfaceDeclaration") continue;
			for (const member of decl.body.body) {
				if (!("key" in member) || ("computed" in member && member.computed)) continue;
				const key = member.key;
				if (key.type === "Identifier") select(member, key.name, decl.id.name);
				else if (key.type === "PrivateName") select(member, `#${key.id.name}`, decl.id.name);
			}
		}
	}
	if (missing.size) throw new Error(`Symbols not found in ${path}: ${[...missing].join(", ")}`);
	return parts.join("\n\n");
}
