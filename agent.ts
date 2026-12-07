// `agent`: a coding agent the guest runs as a command. The model (Workers AI) runs here, in the
// machine's Durable Object, outside the VM; its tools run back inside the VM as processes, as the
// user who typed `agent`, in their directory. No API key ever enters the VM.
// After computerplease.dev's agent (src/host/agent.ts, MIT), without its agent framework.
import type { HostCommandContext } from "unkernel/web";

export const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const PROMPTS_PER_HOUR = 30;
const PROMPTS_PER_DAY = 150;
const MAX_TURNS = 16;
const TOOL_OUTPUT = 12_000; // characters of one tool result the model sees
const SHOWN_LINES = 10; // lines of tool output echoed to the terminal
const KEEP_MESSAGES = 60; // conversation kept for `agent -c`

const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[39m`;
const amber = (s: string) => `\x1b[38;5;215m${s}\x1b[39m`;

export interface GuestExec {
	(argv: string[], opts: { uid: number; cwd: string; timeoutS: number; signal: AbortSignal }): Promise<{ code: number | null; out: string; timedOut: boolean }>;
}

type Msg =
	| { role: "system" | "user"; content: string }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };
interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }

const TOOLS = [
	{
		type: "function",
		function: {
			name: "sh",
			description: "Run a shell command (BusyBox ash) on the user's Linux VM. Returns stdout+stderr and the exit code. Runs in the user's current directory.",
			parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "integer", description: "seconds, default 60, max 300" } }, required: ["command"] },
		},
	},
	{
		type: "function",
		function: {
			name: "read_file",
			description: "Read a text file on the VM (first 400 lines unless offset/limit are given).",
			parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, required: ["path"] },
		},
	},
	{
		type: "function",
		function: {
			name: "write_file",
			description: "Create or overwrite a file on the VM with the given content (parent directories are created).",
			parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
		},
	},
];

const SYSTEM = (cwd: string, about = "") => [
	"You are `agent`, a concise coding agent inside the user's own small Linux computer.",
	"The computer is Alpine Linux (aarch64, musl, BusyBox) running in a Cloudflare Durable Object via unkernel. It has 64 MiB of RAM and an interpreted CPU, so commands are slow: keep them small and avoid big builds.",
	"Its 100 GB disk is stored as pages in R2 (only written pages exist). Outbound HTTP and HTTPS work (ports 80 and 443 only). `apk add` installs packages (python3, nodejs, git, curl...).",
	"Use the tools to act on the machine: sh, read_file, write_file. They run as the user who launched you, in their current directory.",
	"Do the task, check it works by running it, then reply in a few short plain-text lines (no Markdown headings). Your reply is printed in a terminal.",
	...(about ? [about] : []),
	`Current directory: ${cwd}`,
].join("\n");

const USAGE = `usage: agent "what to do"     start a new task
       agent -c "follow-up"    continue the last conversation
       agent --reset           forget the conversation
The model runs on Workers AI in this machine's Durable Object, outside the VM.
`;

function clip(text: string, limit = TOOL_OUTPUT) {
	if (text.length <= limit) return text;
	return text.slice(0, limit * 0.4) + `\n…[${text.length - limit} characters cut]…\n` + text.slice(-limit * 0.6);
}

export class Agent {
	/** `budget` takes one model call from the whole experiment's budget: null, or why not. */
	/** More for the system prompt: what this machine is reachable as (vm.ts sets it). */
	about?: () => Promise<string>;

	constructor(private kv: SyncKvStorage, private ai: Ai, private exec: GuestExec, private budget: () => Promise<string | null> = async () => null, private spent: (usage?: { completion_tokens?: number }) => Promise<void> = async () => {}, private model = MODEL) {}

	async run(c: HostCommandContext): Promise<number> {
		const writer = c.stdout.getWriter();
		const say = (s: string) => writer.write(s).catch(() => {});
		try {
			const args = [...c.args];
			if (!args.length || args[0] === "-h" || args[0] === "--help") { await say(USAGE); return args.length ? 0 : 2; }
			if (args[0] === "--reset") { this.kv.delete("agent:messages"); await say("agent: conversation forgotten\n"); return 0; }
			const follow = args[0] === "-c";
			const prompt = (follow ? args.slice(1) : args).join(" ").trim();
			if (!prompt) { await say(USAGE); return 2; }
			const limited = this.#rateLimit();
			if (limited) { await say(`agent: ${limited}\n`); return 1; }

			const history = follow ? (this.kv.get<Msg[]>("agent:messages") ?? []) : [];
			const messages: Msg[] = [{ role: "system", content: SYSTEM(c.cwd, this.about ? await this.about().catch(() => "") : "") }, ...history.filter(m => m.role !== "system"), { role: "user", content: prompt }];
			const t0 = Date.now();
			let answer = "";
			for (let turn = 0; turn < MAX_TURNS && !c.signal.aborted; turn++) {
				const spent = await this.budget();
				if (spent) { await say(`agent: ${spent}\n`); return 1; }
				const r = await this.ai.run(this.model as Parameters<Ai["run"]>[0], { messages, tools: TOOLS, max_completion_tokens: 32000, reasoning_effort: "low" } as never) as { usage?: { completion_tokens?: number }; choices?: { finish_reason?: string; message: { content?: string | null; tool_calls?: ToolCall[]; reasoning_content?: string } }[] };
				await this.spent(r.usage);
				const msg = r.choices?.[0]?.message;
				if (!msg) throw new Error("the model returned nothing");
				const calls = msg.tool_calls ?? [];
				messages.push({ role: "assistant", content: msg.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
				if (!calls.length) { answer = (msg.content ?? "").trim(); break; }
				if (msg.content?.trim()) await say(dim(msg.content.trim()) + "\n");
				for (const call of calls) {
					const result = await this.#tool(call, c, say);
					messages.push({ role: "tool", tool_call_id: call.id, content: clip(result) });
				}
			}
			if (c.signal.aborted) return 130;
			await say(`${answer || "(no reply: ran out of turns)"}\n${dim(`[${this.model.replace(/^@cf\//, "")} · ${((Date.now() - t0) / 1000).toFixed(1)}s · agent -c to follow up]`)}\n`);
			this.kv.put("agent:messages", messages.filter(m => m.role !== "system").slice(-KEEP_MESSAGES));
			return 0;
		} catch (e) {
			await say(`agent: ${(e as Error)?.message ?? e}\n`);
			return 1;
		} finally {
			await writer.close().catch(() => {});
		}
	}

	#rateLimit(): string | null {
		const now = Date.now();
		const times = (this.kv.get<number[]>("agent:times") ?? []).filter(t => t > now - 86_400_000);
		if (times.filter(t => t > now - 3_600_000).length >= PROMPTS_PER_HOUR) return `rate limit: ${PROMPTS_PER_HOUR} prompts per hour per machine`;
		if (times.length >= PROMPTS_PER_DAY) return `rate limit: ${PROMPTS_PER_DAY} prompts per day per machine`;
		times.push(now);
		this.kv.put("agent:times", times);
		return null;
	}

	async #tool(call: ToolCall, c: HostCommandContext, say: (s: string) => Promise<void>): Promise<string> {
		let a: Record<string, unknown>;
		try { a = JSON.parse(call.function.arguments || "{}"); } catch { return `bad arguments: ${call.function.arguments}`; }
		const run = (argv: string[], timeoutS = 60) => this.exec(argv, { uid: c.uid, cwd: c.cwd, timeoutS: Math.min(Math.max(timeoutS, 1), 300), signal: c.signal });
		switch (call.function.name) {
			case "sh": {
				const cmd = String(a.command ?? "");
				await say(`${amber("●")} ${dim("$")} ${cmd.length > 200 ? cmd.slice(0, 200) + "…" : cmd}\n`);
				const r = await run(["/bin/sh", "-lc", cmd], Number(a.timeout ?? 60));
				const lines = r.out.split("\n").filter((l, i, all) => i < all.length - 1 || l);
				for (const l of lines.slice(0, SHOWN_LINES)) await say(dim(`  │ ${l}`) + "\n");
				if (lines.length > SHOWN_LINES) await say(dim(`  │ … ${lines.length - SHOWN_LINES} more lines`) + "\n");
				return r.out + (r.timedOut ? "\n[timed out]" : `\n[exit code ${r.code}]`);
			}
			case "read_file": {
				const path = String(a.path ?? ""), from = Math.max(1, Number(a.offset ?? 1)), n = Math.max(1, Number(a.limit ?? 400));
				await say(`${cyan("●")} read ${path}\n`);
				const r = await run(["/bin/sh", "-c", `sed -n "$2,$3p" -- "$1"`, "sh", path, String(from), String(from + n - 1)]);
				return r.code === 0 ? r.out || "(empty)" : `error: ${r.out}`;
			}
			case "write_file": {
				const path = String(a.path ?? ""), content = String(a.content ?? "");
				await say(`${cyan("●")} write ${path} ${dim(`(${content.length} bytes)`)}\n`);
				// Content goes in argv, in pieces (stdin EOF over kwtty pipes is unreliable, says computerplease).
				for (let at = 0, first = true; first || at < content.length; at += 60_000, first = false) {
					const script = first ? `mkdir -p -- "$(dirname -- "$1")" && printf '%s' "$2" > "$1"` : `printf '%s' "$2" >> "$1"`;
					const r = await run(["/bin/sh", "-c", script, "sh", path, content.slice(at, at + 60_000)]);
					if (r.code !== 0) return `error: ${r.out}`;
				}
				return `wrote ${content.length} bytes to ${path}`;
			}
		}
		return `unknown tool ${call.function.name}`;
	}
}
