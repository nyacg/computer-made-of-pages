// Parsing a swarm agent's reply into its two files (no Workers imports, so node tests can load it).

/** The two files from a reply: "=== theme.css ===" / "=== content.md ===" dividers, either order; stray fences and tags dropped. */
export function parseSite(t: string): { css?: string; md?: string } {
	const clean = (x?: string) => x?.replace(/^\s*```[a-z]*\s*$/gim, "").replace(/^\s*<\/?[^\n>]*(DSML|theme\.css|content\.md)[^\n>]*>\s*$/gim, "").trim() || undefined;
	const c = t.search(/^=+\s*theme\.css\s*=+\s*$/im), m = t.search(/^=+\s*content\.md\s*=+\s*$/im);
	if (c < 0 || m < 0) return {};
	const body = (from: number, to: number) => t.slice(t.indexOf("\n", from) + 1, to < 0 ? undefined : to);
	return c < m ? { css: clean(body(c, m)), md: clean(body(m, -1)) } : { md: clean(body(m, c)), css: clean(body(c, -1)) };
}
