// Hooks: what a machine's public URL (/p/<pid>/...) does, written by its owner in /root/hooks.
//
//   # METHOD  PATH      ACTION                        first matching line wins
//   GET       /hello    run echo "hello from $(hostname)"
//   POST      /deploy   run cd ~/site && git pull && python3 build.py
//   *         /api/*    port 3000 node /root/api.js
//   *         /*        port 8080 sh /root/serve.sh
//
// METHOD is one method, several joined by commas (GET,HEAD), or *. PATH is exact, or a prefix
// ending in * (/api/* also matches /api). ACTION is
//   run CMD            run CMD (sh -c, as root, in /root) for each request: the body on stdin, the
//                      request in the environment (REQUEST_METHOD, PATH_INFO, QUERY_STRING, HTTP_*);
//                      stdout is the response, after an optional CGI header block (Status:, Content-Type:).
//   port N [CMD]       forward to the server on 127.0.0.1:N; if nothing listens there, start CMD
//                      (in the background) and wait for it.
// The machine boots for a request if it was asleep, so a hook is an endpoint on a computer that
// costs nothing between requests. With no /root/hooks, everything goes to port 8080, started by
// /root/serve.sh if that exists.
// No unkernel imports: tested in node (hooks.test.ts).

export const HOOKS_FILE = "/root/hooks";

export type HookAction = { kind: "run"; cmd: string } | { kind: "port"; port: number; start?: string };
export interface Hook { methods: string[] | "*"; path: string; prefix: boolean; action: HookAction; line: number }

/** Without a hooks file: port 8080, started by /root/serve.sh when there is one. */
export const DEFAULT_HOOKS: Hook[] = [
	{ methods: "*", path: "/", prefix: true, action: { kind: "port", port: 8080, start: "exec sh /root/serve.sh" }, line: 0 },
];

export function parseHooks(text: string): { hooks: Hook[]; errors: string[] } {
	const hooks: Hook[] = [], errors: string[] = [];
	text.split("\n").forEach((raw, i) => {
		const line = raw.trim();
		if (!line || line.startsWith("#")) return;
		const m = line.match(/^(\S+)\s+(\S+)\s+(run|port)\b\s*(.*)$/);
		if (!m) { errors.push(`line ${i + 1}: expected METHOD PATH run CMD, or METHOD PATH port N [CMD]`); return; }
		const [, method, path, kind, rest] = m;
		if (!path.startsWith("/")) { errors.push(`line ${i + 1}: the path must start with /`); return; }
		const methods = method === "*" ? "*" as const : method.toUpperCase().split(",").filter(Boolean);
		const prefix = path.endsWith("*");
		const base = prefix ? path.slice(0, -1).replace(/\/$/, "") || "/" : path;
		let action: HookAction;
		if (kind === "run") {
			if (!rest.trim()) { errors.push(`line ${i + 1}: run needs a command`); return; }
			action = { kind: "run", cmd: rest.trim() };
		} else {
			const p = rest.match(/^(\d+)\s*(.*)$/);
			const port = p ? Number(p[1]) : NaN;
			if (!p || !(port >= 1 && port <= 65535)) { errors.push(`line ${i + 1}: port needs a number from 1 to 65535`); return; }
			action = { kind: "port", port, ...(p[2].trim() ? { start: p[2].trim() } : {}) };
		}
		hooks.push({ methods, path: base, prefix, action, line: i + 1 });
	});
	return { hooks, errors };
}

export function matchHook(hooks: Hook[], method: string, path: string): Hook | null {
	for (const h of hooks) {
		if (h.methods !== "*" && !h.methods.includes(method.toUpperCase())) continue;
		if (h.prefix ? h.path === "/" || path === h.path || path.startsWith(h.path + "/") : path === h.path) return h;
	}
	return null;
}

/** A run hook's stdout: a CGI header block (Status:, Content-Type:, other headers, then a blank line) is optional. */
export function cgiResponse(out: Uint8Array): { status: number; headers: [string, string][]; body: Uint8Array } {
	const head = new TextDecoder().decode(out.subarray(0, 4096));
	const end = head.search(/\r?\n\r?\n/);
	if (end > 0) {
		const lines = head.slice(0, end).split(/\r?\n/);
		if (lines.every(l => /^[A-Za-z][A-Za-z0-9-]*:\s?/.test(l)) && lines.some(l => /^(status|content-type|location):/i.test(l))) {
			let status = 200;
			const headers: [string, string][] = [];
			for (const l of lines) {
				const i = l.indexOf(":"), k = l.slice(0, i).trim(), v = l.slice(i + 1).trim();
				if (/^status$/i.test(k)) status = parseInt(v, 10) || 200;
				else headers.push([k, v]);
			}
			if (headers.some(([k]) => /^location$/i.test(k)) && status === 200) status = 302;
			const skip = new TextEncoder().encode(head.slice(0, end) + head.slice(end).match(/^\r?\n\r?\n/)![0]).length;
			return { status, headers, body: out.subarray(skip) };
		}
	}
	return { status: 200, headers: [["content-type", "text/plain; charset=utf-8"]], body: out };
}

/** A request's environment for a run hook, CGI names. */
export function cgiEnv(method: string, path: string, query: string, headers: [string, string][]): Record<string, string> {
	const env: Record<string, string> = { REQUEST_METHOD: method, PATH_INFO: path, QUERY_STRING: query.replace(/^\?/, ""), TERM: "dumb", HOME: "/root", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };
	for (const [k, v] of headers) {
		const name = k.toLowerCase();
		if (name === "content-type") env.CONTENT_TYPE = v;
		else if (name === "content-length") env.CONTENT_LENGTH = v;
		else env["HTTP_" + name.toUpperCase().replace(/[^A-Z0-9]/g, "_")] = v;
	}
	return env;
}
