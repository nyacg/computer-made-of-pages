// Copied from computerplease (https://github.com/southpolesteve/computerplease, src/host/wait-async.ts), MIT, (c) Steve Faulkner.
// unkernel's poll_oneoff finishes very short sleeps (under 4 ms) with
// Atomics.waitAsync as well as a setTimeout (core.mjs shortWait). In workerd
// a waitAsync promise settles outside any request, where the wait's own
// clean-up (clearTimeout) throws "Disallowed operation called within global
// scope". That leaves the wait marked finished but never resolved: the
// kernel stops for good (stats frozen, idleWake null, kwtty on vsock 1022
// never answers) until the machine is restarted. Host commands hit this
// often, because their output and spawns wake the guest in quick bursts.
//
// Drop waitAsync results that arrive outside a request; the setTimeout that
// poll_oneoff always arms with the short wait finishes it instead. (Deleting
// Atomics.waitAsync would also stop shortWait, but watchIrqWord calls it
// unconditionally once the kernel runs secondary CPUs.)
const native = (Atomics as unknown as { waitAsync?: (...a: unknown[]) => { async: boolean; value: unknown } }).waitAsync;

// workerd refuses random values outside a request; unlike a timer call,
// asking for one byte has no side effects.
const probe = new Uint8Array(1);
function inRequest() {
	try { crypto.getRandomValues(probe); return true; }
	catch { return false; }
}

if (native && !(globalThis as Record<string, unknown>).__cpWaitAsyncGuard) {
	Object.defineProperty(globalThis, "__cpWaitAsyncGuard", { value: true });
	(Atomics as unknown as { waitAsync: typeof native }).waitAsync = (...args: unknown[]) => {
		const r = native.apply(Atomics, args);
		if (r.async) r.value = (r.value as Promise<unknown>).then(v => inRequest() ? v : new Promise(() => {}));
		return r;
	};
}
