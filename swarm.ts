// A swarm of agents builds a website by evolution, one Linux machine per attempt.
//
// Generation 1: N forks of tpl-site (python3 + a tiny build) each get a design direction; a model
// writes content.md and theme.css, the machine runs `python3 build.py` and serves public/ on 8080.
// A judge scores them all. Generation 2: the best two are forked *live* (copy-on-write: each child
// starts with its parent's site) and each child improves on the judge's critique. The judge picks
// a winner. Every attempt stays a real machine with a public preview URL and a terminal.
//
// What makes it cheap: a fork copies a page map, not a disk; an idle machine costs nothing.
import { DurableObject } from "cloudflare:workers";
import { forkHead } from "./paged-disk";
import { spendAiTokens, takeAiCall } from "./limits";
import { MODEL } from "./agent";
import { parseSite } from "./site-parse";
import type { Env, Vm } from "./vm";

const DIRECTIONS = [
	"swiss editorial: strict grid, huge type, one accent colour",
	"retro 1970s: warm oranges and browns, rounded shapes, playful",
	"brutalist: raw borders, monospace, high contrast, no gradients",
	"soft pastel: gentle gradients, generous whitespace, friendly",
	"dark neon: near-black background, glowing accent, sleek",
	"zine: cut-and-paste feel, rotated blocks, loud headlines",
	"luxury minimal: serif display type, cream and black, lots of air",
	"terminal: green on black, ascii rules, hacker energy",
];
const KEEP = 2, CHILDREN = 2;

export interface SwarmNode {
	id: string; parent: string | null; gen: number; direction: string;
	status: "forking" | "writing" | "building" | "serving" | "live" | "failed";
	preview?: string; score?: number; critique?: string; error?: string;
	forkMs?: number; t0: number; t1?: number; md?: string; css?: string;
}
export interface SwarmState {
	run: string; brief: string; n: number; phase: string; started: number; finished?: number;
	nodes: SwarmNode[]; log: { t: number; msg: string }[]; winner?: string; aiCalls: number; error?: string;
	tokensIn?: number; tokensOut?: number;
}

const TOOL_SCORES = {
	type: "function",
	function: {
		name: "score_sites",
		description: "Score every candidate site against the brief.",
		parameters: {
			type: "object",
			properties: {
				scores: {
					type: "array",
					items: {
						type: "object",
						properties: { site: { type: "integer" }, score: { type: "number", description: "1 to 10" }, critique: { type: "string", description: "one or two sentences: what to improve" } },
						required: ["site", "score", "critique"],
					},
				},
			},
			required: ["scores"],
		},
	},
};

// Tested against the model (see the commit): fenced blocks often lost the CSS block, and XML-ish
// tags got their closing tag swallowed by the model's own tool-call syntax. Plain divider lines
// with no closing marker, CSS first, parsed loosely: 16/16 in testing.
const SITE_SYSTEM = `You design one-page websites as two small files: theme.css and content.md.

Reply as plain text in exactly this shape: a line "=== theme.css ===", the CSS, then a line "=== content.md ===", the markdown. Nothing before the first line, nothing after the markdown. No code fences, no XML tags, no tool calls. Both files are required, CSS first.

How the build works: content.md becomes HTML <body><main> with one <section class="s0">, <section class="s1">, ... per block, where a line containing only --- starts a new block. s0 is the hero. Inside sections: h1-h3, p, ul/li, blockquote, a, code, strong, em (markdown syntax, not HTML). No images and no JavaScript: make visuals with CSS (gradients, shapes, borders, pseudo-elements) and emoji in text.

Make it distinctive and polished for the design direction, with real, specific copy for the brief. Keep theme.css under 3500 characters and content.md under 1800 characters. Decide quickly and write.`;


const newId = (n = 20) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
const b64 = (s: string) => { const bytes = new TextEncoder().encode(s); let bin = ""; for (const b of bytes) bin += String.fromCharCode(b); return btoa(bin); };

export class Swarm extends DurableObject<Env> {
	#s?: SwarmState;

	#load(): SwarmState | undefined { return (this.#s ??= this.ctx.storage.kv.get<SwarmState>("state")); }
	#save() { if (this.#s) this.ctx.storage.kv.put("state", this.#s); }
	#log(msg: string) { const s = this.#s!; s.log.push({ t: Date.now() - s.started, msg }); if (s.log.length > 200) s.log.shift(); this.#save(); }

	state(): SwarmState | null { return this.#load() ?? null; }

	async start(run: string, brief: string, n: number) {
		if (this.#load()) return this.#s;
		this.#s = { run, brief, n, phase: "starting", started: Date.now(), nodes: [], log: [], aiCalls: 0 };
		this.#log(`brief: ${brief}`);
		await this.ctx.storage.setAlarm(Date.now() + 10);
		return this.#s;
	}

	async alarm() {
		const s = this.#load();
		if (!s || s.finished || this.ctx.storage.kv.get("running")) return;
		this.ctx.storage.kv.put("running", true);
		try {
			await this.#run(s);
		} catch (e) {
			s.error = String((e as Error)?.message ?? e);
			this.#log(`stopped: ${s.error}`);
		} finally {
			s.finished = Date.now();
			s.phase = s.error ? "failed" : "done";
			this.ctx.storage.kv.delete("running");
			this.#save();
		}
	}

	#vm(id: string) { return this.env.VM.getByName(id) as unknown as DurableObjectStub<Vm>; }

	async #ai(messages: unknown[], tool: unknown, toolName: string): Promise<Record<string, unknown>> {
		let last = "";
		for (let attempt = 1; attempt <= 3; attempt++) {
			const spent = await takeAiCall(this.env);
			if (spent) throw new Error(spent);
			this.#s!.aiCalls++;
			try {
				const r = await this.env.AI.run(MODEL as Parameters<Ai["run"]>[0], { messages: [...messages, ...(attempt > 1 ? [{ role: "user", content: `Use the ${toolName} tool.` }] : [])], tools: [tool], max_completion_tokens: 32000 } as never) as { usage?: { prompt_tokens?: number; completion_tokens?: number }; choices?: { message: { tool_calls?: { function: { name: string; arguments: string } }[]; content?: string } }[] };
				await spendAiTokens(this.env, r.usage);
				this.#s!.tokensIn = (this.#s!.tokensIn ?? 0) + (r.usage?.prompt_tokens ?? 0);
				this.#s!.tokensOut = (this.#s!.tokensOut ?? 0) + (r.usage?.completion_tokens ?? 0);
				const call = r.choices?.[0]?.message?.tool_calls?.find(c => c.function.name === toolName);
				if (call) return JSON.parse(call.function.arguments);
				last = `no ${toolName} call`;
			} catch (e) {
				last = String((e as Error)?.message ?? e);
				console.log(`[swarm] model call ${attempt} failed: ${last}`);
				await new Promise(r => setTimeout(r, 1500 * attempt));
			}
		}
		throw new Error(`model: ${last}`);
	}

	/** Ask for the two files as fenced blocks (more reliable than long strings in tool arguments). */
	async #files(messages: { role: string; content: string }[]): Promise<{ md: string; css: string }> {
		let last = "";
		for (let attempt = 1; attempt <= 4; attempt++) {
			const spent = await takeAiCall(this.env);
			if (spent) throw new Error(spent);
			this.#s!.aiCalls++;
			try {
				// It's a reasoning model: thinking counts against the budget. Low effort keeps most
				// replies to 2-5k tokens (high scored the same in a blind test, at twice the tokens);
				// 32k is headroom, and you pay only for tokens used.
				const r = await this.env.AI.run(MODEL as Parameters<Ai["run"]>[0], { messages, max_completion_tokens: 32000, reasoning_effort: "low" } as never) as { usage?: { prompt_tokens?: number; completion_tokens?: number }; choices?: { finish_reason?: string; message: { content?: string } }[] };
				await spendAiTokens(this.env, r.usage);
				this.#s!.tokensIn = (this.#s!.tokensIn ?? 0) + (r.usage?.prompt_tokens ?? 0);
				this.#s!.tokensOut = (this.#s!.tokensOut ?? 0) + (r.usage?.completion_tokens ?? 0);
				const choice = r.choices?.[0];
				const { md, css } = parseSite(choice?.message?.content ?? "");
				// A reply cut off at the limit can still parse, with half a file: don't build it.
				if (md && css && choice?.finish_reason !== "length") return { md, css };
				last = choice?.finish_reason === "length" ? "the reply ran out of tokens" : "the reply didn't contain both files";
			} catch (e) {
				last = String((e as Error)?.message ?? e);
				await new Promise(r => setTimeout(r, 1500 * attempt));
			}
		}
		throw new Error(`model: ${last}`);
	}

	/** Write, build and serve a site in machine `id`; returns its preview URL. */
	async #buildAndServe(node: SwarmNode, md: string, css: string) {
		const vm = this.#vm(node.id);
		node.status = "building"; node.md = md; node.css = css; this.#save();
		const cmd = `cd /root/site && printf %s '${b64(md)}' | base64 -d > content.md && printf %s '${b64(css)}' | base64 -d > theme.css && python3 build.py`;
		const r = await vm.exec(node.id, cmd, 120_000);
		if (r.code !== 0) throw new Error(`build failed: ${(r.stderr || r.stdout).slice(0, 200)}`);
		node.status = "serving"; this.#save();
		const pid = await vm.previewId(node.id);
		// Restart the server so it serves the new build (a fork inherits its parent's files, not its processes).
		await vm.exec(node.id, "pkill -f 'http.server 8080' 2>/dev/null; true", 30_000);
		const page = await vm.proxy(node.id, "/", "GET", [], null);
		if (page.status !== 200) throw new Error(`serving returned ${page.status}`);
		node.preview = `/p/${pid}/`;
		node.status = "live"; node.t1 = Date.now(); this.#save();
	}

	async #design(node: SwarmNode, brief: string) {
		node.status = "writing"; this.#save();
		const f = await this.#files([{ role: "system", content: SITE_SYSTEM }, { role: "user", content: `Brief: ${brief}\nDesign direction: ${node.direction}` }]);
		await this.#buildAndServe(node, f.md, f.css);
	}

	async #improve(node: SwarmNode, parent: SwarmNode, brief: string) {
		node.status = "writing"; this.#save();
		const f = await this.#files([
			{ role: "system", content: SITE_SYSTEM },
			{ role: "user", content: `Brief: ${brief}\nDesign direction: ${parent.direction}\nA judge said: ${parent.critique}\nMake a ${node.direction === "polish" ? "polished" : "bolder"} version of the site below, keeping what works.\n\ncontent.md:\n${parent.md}\n\ntheme.css:\n${parent.css}` },
		]);
		await this.#buildAndServe(node, f.md, f.css);
	}

	async #judge(nodes: SwarmNode[], brief: string) {
		const live = nodes.filter(n => n.status === "live");
		if (!live.length) return;
		const listing = live.map((n, i) => `### site ${i}\n(direction: ${n.direction})\ncontent.md:\n${(n.md ?? "").slice(0, 1500)}\ntheme.css:\n${(n.css ?? "").slice(0, 2000)}`).join("\n\n");
		const a = await this.#ai([
			{ role: "system", content: "You are a sharp design critic. Judge one-page websites from their markdown and CSS: how well they fit the brief, the copy, and how distinctive and polished the design would look. Use the whole 1-10 range." },
			{ role: "user", content: `Brief: ${brief}\n\n${listing}` },
		], TOOL_SCORES, "score_sites");
		for (const sc of (a.scores as { site: number; score: number; critique: string }[] ?? [])) {
			const n = live[sc.site];
			if (n) { n.score = Math.round(Number(sc.score) * 10) / 10; n.critique = String(sc.critique ?? ""); }
		}
		this.#save();
	}

	async #run(s: SwarmState) {
		const mint = async (id: string) => { await this.#vm(id).mint(id); };
		// ---- generation 1: N copies of the template, one design direction each ----
		s.phase = "generation 1: forking"; this.#save();
		const dirs = [...DIRECTIONS].sort(() => Math.random() - .5).slice(0, s.n);
		const gen1: SwarmNode[] = dirs.map(direction => ({ id: newId(), parent: null, gen: 1, direction, status: "forking", t0: Date.now() }));
		s.nodes.push(...gen1); this.#save();
		await Promise.all(gen1.map(async n => {
			const t = Date.now();
			await forkHead(this.env.BUCKET, "tpl-site", n.id);
			await mint(n.id);
			n.forkMs = Date.now() - t;
		}));
		this.#log(`forked ${gen1.length} machines from tpl-site (a page map each, no data copied)`);
		s.phase = "generation 1: designing"; this.#save();
		await Promise.all(gen1.map(n => this.#design(n, s.brief).catch(e => { n.status = "failed"; n.error = String(e?.message ?? e); this.#log(`${n.id.slice(0, 6)} failed: ${n.error}`); })));
		this.#log(`generation 1: ${gen1.filter(n => n.status === "live").length} sites live`);
		s.phase = "judging generation 1"; this.#save();
		await this.#judge(gen1, s.brief);
		const best = gen1.filter(n => n.status === "live").sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, KEEP);
		this.#log(`kept ${best.map(n => `${n.direction.split(":")[0]} (${n.score})`).join(", ")}`);
		if (!best.length) throw new Error("no site survived generation 1");

		// ---- generation 2: fork the best ones while they run; each child improves on the critique ----
		s.phase = "generation 2: forking the best"; this.#save();
		const gen2: SwarmNode[] = [];
		for (const p of best) for (let k = 0; k < CHILDREN; k++) gen2.push({ id: newId(), parent: p.id, gen: 2, direction: k ? "bolder take" : "polish", status: "forking", t0: Date.now() });
		s.nodes.push(...gen2); this.#save();
		await Promise.all(gen2.map(async n => {
			const t = Date.now();
			await mint(n.id);
			await this.#vm(n.parent!).fork(n.parent!, n.id); // copy-on-write: the child starts with the parent's site
			n.forkMs = Date.now() - t;
		}));
		this.#log(`forked the best ${best.length} live into ${gen2.length} children (copy-on-write)`);
		s.phase = "generation 2: improving"; this.#save();
		await Promise.all(gen2.map(n => this.#improve(n, s.nodes.find(p => p.id === n.parent)!, s.brief).catch(e => { n.status = "failed"; n.error = String(e?.message ?? e); this.#log(`${n.id.slice(0, 6)} failed: ${n.error}`); })));
		s.phase = "judging the finalists"; this.#save();
		await this.#judge([...best, ...gen2], s.brief);
		const winner = s.nodes.filter(n => n.status === "live").sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
		s.winner = winner?.id;
		this.#log(`winner: ${winner ? `${winner.direction} (${winner.score})` : "none"}`);
	}
}
