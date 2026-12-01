// The guest's network: unkernel's NetStack (a TCP/IP stack in the host) over Workers' outbound
// TCP sockets, with DNS over HTTPS. Machines are public (their URL is their only key), so egress
// is limited the way computerplease limits its demo: TCP to ports 80 and 443 only, at most 16
// connections per machine, and no private or reserved addresses.
import { connect } from "cloudflare:sockets";
import { NetStack, type NetBackend, type NetConnection, type NetConnectionEvents } from "unkernel/web";

const PORTS = new Set([80, 443]);
const MAX_CONNECTIONS = 16;

// IPv4 ranges the guest may not reach: private, loopback, link-local, CGNAT, documentation, multicast...
const RESERVED: [number, number][] = [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
	["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
	["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([ip, bits]) => [toInt(ip as string), bits as number]);

function toInt(ip: string): number {
	return ip.split(".").reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
}
function reserved(ip: string): boolean {
	if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return true; // only IPv4 literals reach here
	const n = toInt(ip);
	return RESERVED.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

const refused = (events: NetConnectionEvents, why: string): NetConnection => {
	console.log(`[net] refused: ${why}`);
	queueMicrotask(() => events.onClose(new Error(why)));
	return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
};

function socketsBackend(): NetBackend {
	const active = new Set<Socket>();
	return {
		connect({ host, port }, ev) {
			if (!PORTS.has(port)) return refused(ev, `${host}:${port}: only ports 80 and 443`);
			if (reserved(host)) return refused(ev, `${host}: reserved address`);
			if (active.size >= MAX_CONNECTIONS) return refused(ev, `${host}:${port}: ${MAX_CONNECTIONS} connections open`);
			let socket: Socket;
			try {
				socket = connect({ hostname: host, port }, { allowHalfOpen: true });
			} catch (e) {
				return refused(ev, `${host}:${port}: ${(e as Error).message}`);
			}
			active.add(socket);
			const writer = socket.writable.getWriter();
			let buffered = 0, closed = false, paused = false;
			let resume: (() => void) | null = null;
			const close = (error: Error | null) => {
				if (closed) return;
				closed = true;
				active.delete(socket);
				ev.onClose(error);
			};
			socket.opened.then(() => {
				ev.onConnect();
				void (async () => {
					const reader = socket.readable.getReader();
					try {
						for (;;) {
							if (paused) await new Promise<void>(r => (resume = r));
							const { done, value } = await reader.read();
							if (done) break;
							ev.onData(value);
						}
						ev.onEnd();
					} catch (e) {
						return close(e as Error);
					}
				})();
			}, e => close(e as Error));
			socket.closed.then(() => close(null), e => close(e as Error));
			return {
				write(data) {
					if (closed) return;
					const copy = data.slice(); // a view into guest memory: copy before it changes
					buffered += copy.length;
					writer.write(copy).then(() => {
						buffered -= copy.length;
						if (buffered === 0) ev.onDrain();
					}, e => close(e as Error));
				},
				end() { writer.close().catch(() => {}); },
				destroy() {
					closed = true;
					active.delete(socket);
					socket.close().catch(() => {});
				},
				pause() { paused = true; },
				resume() { paused = false; resume?.(); resume = null; },
				get buffered() { return buffered; },
			};
		},
		async lookup(name) {
			const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=A`, { headers: { accept: "application/dns-json" } });
			if (!r.ok) throw new Error(`DNS ${r.status}`);
			const j = await r.json() as { Answer?: { type: number; data: string }[] };
			const ips = (j.Answer ?? []).filter(a => a.type === 1).map(a => a.data).filter(ip => !reserved(ip));
			if (!ips.length) throw new Error(`${name}: no address`);
			return ips;
		},
		close() {
			for (const s of active) s.close().catch(() => {});
			active.clear();
		},
	};
}

export class GuestNet extends NetStack {
	constructor() {
		super({ backend: socketsBackend() });
	}
	// The stack maps guest destinations to host addresses; drop reserved ones before connecting.
	override backendHost(ip: number) {
		const host = super.backendHost(ip);
		return host && reserved(host) ? null : host;
	}
}
