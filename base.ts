// The base image: unkernel's own data-disk template (a 4 GiB ext4 labelled kwdata, bundled in
// unkernel.wasm as the custom section `unkernel.datadisk`), laid out in R2 as pagedb parts.
// Built once, by whichever request first needs it; the id is the template's hash, so a new
// kernel with a new template gets a new base and old machines keep theirs.
import { readKwsparse } from "unkernel/web";
import { readBase, uploadBase, type BaseManifest, type Bucket } from "./paged-disk";

let cached: BaseManifest | undefined;

export async function ensureBase(bucket: Bucket, kernel: WebAssembly.Module): Promise<BaseManifest> {
	if (cached) return cached;
	const [section] = WebAssembly.Module.customSections(kernel, "unkernel.datadisk");
	if (!section) throw new Error("kernel has no unkernel.datadisk template");
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", section));
	const baseId = "kwdata-" + [...hash.subarray(0, 6)].map(b => b.toString(16).padStart(2, "0")).join("");
	const existing = await readBase(bucket, baseId);
	if (existing) return (cached = existing);
	const t = await readKwsparse(section);
	if (t.blockSize !== 4096) throw new Error(`template block size ${t.blockSize}`);
	const blocks = t.indices.map((index, i) => [index, t.block(i)] as [number, Uint8Array]);
	return (cached = await uploadBase(bucket, baseId, t.size, blocks));
}
