// Cron for machines that sleep: the guest's crontab is read by the host, and a Durable Object
// alarm wakes the machine at the next due time. This file is the scheduling (pure, tested in node):
// parse a crontab, and find the next minute any entry is due. Times are UTC (the guest's TZ).

export interface CronEntry { line: string; cmd: string; min: Set<number>; hour: Set<number>; dom: Set<number>; mon: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }

const NAMES: Record<string, number> = {
	jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
	sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};
const MACROS: Record<string, string> = {
	"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
	"@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *",
};

function field(spec: string, lo: number, hi: number): Set<number> | null {
	const out = new Set<number>();
	for (const part of spec.toLowerCase().split(",")) {
		const m = part.match(/^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/);
		if (!m) return null;
		const step = m[2] ? Number(m[2]) : 1;
		if (!step) return null;
		let a = lo, b = hi;
		if (m[1] !== "*") {
			const [x, y] = m[1].split("-").map(v => (v in NAMES ? NAMES[v] : Number(v)));
			if (!Number.isInteger(x) || (y !== undefined && !Number.isInteger(y))) return null;
			a = x; b = y ?? (m[2] ? hi : x);
		}
		if (a < lo || b > hi || a > b) return null;
		for (let v = a; v <= b; v += step) out.add(v);
	}
	return out;
}

/**
 * Entries from a crontab. `periodic` lists the /etc/periodic folders that hold scripts: Alpine's
 * stock "run-parts /etc/periodic/X" lines are skipped for empty folders, or every machine would
 * wake every 15 minutes to do nothing.
 */
export function parseCrontab(text: string, periodic: string[] = []): { entries: CronEntry[]; errors: string[] } {
	const entries: CronEntry[] = [], errors: string[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) continue;
		if (line.startsWith("@reboot")) continue;
		let spec: string[], cmd: string;
		const macro = line.match(/^(@\w+)\s+(.+)$/);
		if (macro) {
			if (!MACROS[macro[1]]) { errors.push(`unknown ${macro[1]}: ${line}`); continue; }
			spec = MACROS[macro[1]].split(" "); cmd = macro[2];
		} else {
			const parts = line.split(/\s+/);
			if (parts.length < 6) { errors.push(`not a cron line: ${line}`); continue; }
			spec = parts.slice(0, 5); cmd = line.replace(/^(\S+\s+){5}/, "");
		}
		const stock = cmd.match(/^run-parts\s+\/etc\/periodic\/(\w+)\s*$/);
		if (stock && !periodic.includes(stock[1])) continue;
		const [min, hour, dom, mon, dowRaw] = [field(spec[0], 0, 59), field(spec[1], 0, 23), field(spec[2], 1, 31), field(spec[3], 1, 12), field(spec[4], 0, 7)];
		if (!min || !hour || !dom || !mon || !dowRaw) { errors.push(`bad schedule: ${line}`); continue; }
		const dow = new Set([...dowRaw].map(d => d % 7)); // 7 is Sunday too
		entries.push({ line, cmd, min, hour, dom, mon, dow, domStar: spec[2] === "*", dowStar: spec[4] === "*" });
	}
	return { entries, errors };
}

function dayMatches(e: CronEntry, d: Date): boolean {
	const dom = e.dom.has(d.getUTCDate()), dow = e.dow.has(d.getUTCDay());
	// Vixie cron: when both day fields are restricted, either may match.
	if (!e.domStar && !e.dowStar) return dom || dow;
	return dom && dow;
}

/** The first whole minute strictly after `afterMs` when `e` is due, or null within ~4 years. */
export function nextFor(e: CronEntry, afterMs: number): number | null {
	const d = new Date(Math.floor(afterMs / 60_000) * 60_000 + 60_000);
	const limit = afterMs + 4 * 366 * 86_400_000;
	while (d.getTime() < limit) {
		if (!e.mon.has(d.getUTCMonth() + 1)) { d.setUTCMonth(d.getUTCMonth() + 1, 1); d.setUTCHours(0, 0, 0, 0); continue; }
		if (!dayMatches(e, d)) { d.setUTCDate(d.getUTCDate() + 1); d.setUTCHours(0, 0, 0, 0); continue; }
		if (!e.hour.has(d.getUTCHours())) { d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0); continue; }
		if (!e.min.has(d.getUTCMinutes())) { d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0); continue; }
		return d.getTime();
	}
	return null;
}

/** The next time anything is due (no earlier than `notBeforeMs`), and which commands. */
export function nextRun(entries: CronEntry[], afterMs: number, notBeforeMs = 0): { at: number; cmds: string[] } | null {
	let at = Infinity;
	const from = Math.max(afterMs, notBeforeMs - 60_000);
	const times = entries.map(e => nextFor(e, from));
	for (const t of times) if (t !== null && t < at) at = t;
	if (at === Infinity) return null;
	return { at, cmds: entries.filter((_, i) => times[i] === at).map(e => e.cmd) };
}
