// Spend limits for a public experiment: fixed-window counters in a Durable Object.
// One object per IP (`ip:<addr>`) for machine creation, and one global object for totals
// (machines per day, AI model calls per day and in all). Counters are cheap rows in SQLite:
// `<name>:<window>` -> count. A window of 0 means all time.
import { DurableObject } from "cloudflare:workers";

export interface Limit { name: string; max: number; windowMs?: number }
export interface TakeResult { ok: boolean; limit?: string; count?: number; max?: number; resetMs?: number }

export class Limits extends DurableObject {
	/** Take one from every limit, or from none if any is spent. */
	take(limits: Limit[], n = 1): TakeResult {
		const kv = this.ctx.storage.kv, now = Date.now();
		const keyed = limits.map(l => {
			const w = l.windowMs ? Math.floor(now / l.windowMs) : 0;
			const key = `${l.name}:${w}`;
			return { l, key, count: kv.get<number>(key) ?? 0, resetMs: l.windowMs ? (w + 1) * l.windowMs - now : undefined };
		});
		const spent = keyed.find(k => k.count + n > k.l.max);
		if (spent) return { ok: false, limit: spent.l.name, count: spent.count, max: spent.l.max, resetMs: spent.resetMs };
		for (const k of keyed) kv.put(k.key, k.count + n);
		return { ok: true };
	}

	/** Current counts, for /admin/limits. */
	peek(limits: Limit[]): Record<string, { count: number; max: number }> {
		const kv = this.ctx.storage.kv, now = Date.now();
		return Object.fromEntries(limits.map(l => {
			const w = l.windowMs ? Math.floor(now / l.windowMs) : 0;
			return [l.name, { count: kv.get<number>(`${l.name}:${w}`) ?? 0, max: l.max }];
		}));
	}
}

const HOUR = 3_600_000, DAY = 86_400_000;

export interface LimitEnv {
	LIMITS: DurableObjectNamespace<Limits>;
	MACHINES_PER_IP_HOUR?: string;
	MACHINES_PER_IP_DAY?: string;
	MACHINES_PER_DAY?: string;
	AI_CALLS_PER_DAY?: string;
	AI_CALLS_TOTAL?: string;
	SWARMS_PER_IP_HOUR?: string;
	SWARMS_PER_IP_DAY?: string;
	SWARMS_PER_DAY?: string;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : d);

export function machineLimits(env: LimitEnv) {
	return {
		perIp: [
			{ name: "machines-hour", max: num(env.MACHINES_PER_IP_HOUR, 5), windowMs: HOUR },
			{ name: "machines-day", max: num(env.MACHINES_PER_IP_DAY, 20), windowMs: DAY },
		],
		global: [{ name: "machines-day", max: num(env.MACHINES_PER_DAY, 1000), windowMs: DAY }],
	};
}

export function aiLimits(env: LimitEnv): Limit[] {
	return [
		{ name: "ai-calls-day", max: num(env.AI_CALLS_PER_DAY, 3000), windowMs: DAY },
		{ name: "ai-calls-total", max: num(env.AI_CALLS_TOTAL, 20000) },
	];
}

const stub = (env: LimitEnv, name: string) => env.LIMITS.getByName(name) as unknown as DurableObjectStub<Limits>;

/** One new machine for this IP: null if allowed, else a reason to show. */
export async function takeMachine(env: LimitEnv, ip: string): Promise<string | null> {
	const l = machineLimits(env);
	const mine = await stub(env, `ip:${ip}`).take(l.perIp);
	if (!mine.ok) {
		const mins = Math.ceil((mine.resetMs ?? 0) / 60_000);
		return mine.limit === "machines-hour"
			? `You've made ${mine.max} computers this hour. Try again in ${mins} min, or go back to one you have (your links are their keys).`
			: `You've made ${mine.max} computers today. Try again tomorrow, or go back to one you have.`;
	}
	const all = await stub(env, "global").take(l.global);
	if (!all.ok) return `This experiment has handed out its ${all.max} computers for today. Try again tomorrow.`;
	return null;
}

/** One swarm run for this IP (each run makes ~10 machines and ~12 model calls). */
export async function takeSwarm(env: LimitEnv, ip: string): Promise<string | null> {
	const mine = await stub(env, `ip:${ip}`).take([
		{ name: "swarms-hour", max: num(env.SWARMS_PER_IP_HOUR, 3), windowMs: HOUR },
		{ name: "swarms-day", max: num(env.SWARMS_PER_IP_DAY, 10), windowMs: DAY },
	]);
	if (!mine.ok) return `You've started ${mine.max} swarms ${mine.limit === "swarms-hour" ? "this hour" : "today"}. Watch the ones you have, or come back later.`;
	const all = await stub(env, "global").take([{ name: "swarms-day", max: num(env.SWARMS_PER_DAY, 300), windowMs: DAY }]);
	if (!all.ok) return `This experiment has run its ${all.max} swarms for today. Try again tomorrow.`;
	return null;
}

/** One AI model call from the experiment's budget: null if allowed, else a reason. */
export async function takeAiCall(env: LimitEnv): Promise<string | null> {
	const r = await stub(env, "global").take(aiLimits(env));
	if (r.ok) return null;
	return r.limit === "ai-calls-day"
		? "the experiment's AI budget for today is spent (it resets at 00:00 UTC). The computer still works; only the agent is resting."
		: "the experiment's AI budget is spent. The computer still works; only the agent has retired.";
}

export async function peekLimits(env: LimitEnv) {
	const g = stub(env, "global");
	return { machines: await g.peek(machineLimits(env).global), ai: await g.peek(aiLimits(env)) };
}
