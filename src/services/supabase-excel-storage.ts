import { createClient } from "@supabase/supabase-js";
import { lookup, resolve4 } from "node:dns/promises";
import fs from "node:fs/promises";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.DEBUG_SUPABASE_SERVICE_ROLE_KEY;
const BUCKET_NAME = "excel-uploads";

if (!supabaseUrl) throw new Error("SUPABASE_URL is not configured");
if (!supabaseServiceRoleKey) throw new Error("DEBUG_SUPABASE_SERVICE_ROLE_KEY is not configured");

const supabaseHost = new URL(supabaseUrl).host;

const safeDnsResult = async (operation: () => Promise<unknown>) => {
	try {
		const result = await Promise.race([
			operation(),
			new Promise((_, reject) => setTimeout(() => reject(new Error("DNS diagnostic timeout")), 4000)),
		]);
		return { ok: true, result };
	} catch (cause) {
		const error = cause instanceof Error ? cause : undefined;
		const nested = error?.cause && typeof error.cause === "object" ? error.cause as Record<string, unknown> : {};
		return {
			ok: false,
			name: error?.name,
			message: error?.message,
			code: nested.code ?? (error as unknown as Record<string, unknown> | undefined)?.code,
			hostname: nested.hostname ?? (error as unknown as Record<string, unknown> | undefined)?.hostname,
			syscall: nested.syscall ?? (error as unknown as Record<string, unknown> | undefined)?.syscall,
		};
	}
};

const fetchWithDnsRetry: typeof fetch = async (input, init) => {
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			return await fetch(input, init);
		} catch (cause) {
			const error = cause instanceof Error ? cause : undefined;
			const nested = error?.cause && typeof error.cause === "object" ? error.cause as Record<string, unknown> : {};
			const code = nested.code;
			if (!(code === "EBUSY" || code === "EAI_AGAIN") || attempt === 3) throw cause;
			await new Promise((resolve) => setTimeout(resolve, attempt * 300));
		}
	}
	throw new Error("Supabase request failed after DNS retries");
};

const supabase = createClient(supabaseUrl, supabaseServiceRoleKey, {
	global: { fetch: fetchWithDnsRetry },
	auth: { autoRefreshToken: false, persistSession: false },
});

export async function uploadExcelChunk(params: { path: string; buffer: Buffer; contentType?: string }) {
	const { path, buffer, contentType } = params;
	const { error } = await supabase.storage.from(BUCKET_NAME).upload(path, buffer, {
		contentType: contentType ?? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		upsert: false,
	});
	if (error) throw new Error(`Failed to upload Excel chunk to Supabase Storage: ${error.message}`);
	return { path };
}

export async function createExcelChunkUploadUrl(path: string) {
	let probeStatus: number | undefined;
	let probeError: Record<string, unknown> | undefined;

	const [supabaseLookup, supabaseResolve4, controlLookup] = await Promise.all([
		safeDnsResult(() => lookup(supabaseHost)),
		safeDnsResult(() => resolve4(supabaseHost)),
		safeDnsResult(() => lookup("example.com")),
	]);
	console.info(JSON.stringify({
		scope: "supabase_dns_diagnostic",
		host: supabaseHost,
		systemLookup: supabaseLookup,
		dnsResolve4: supabaseResolve4,
		controlLookup,
	}));

	try {
		const response = await fetch(`${supabaseUrl}/storage/v1/`, { method: "GET", signal: AbortSignal.timeout(5000) });
		probeStatus = response.status;
		await response.body?.cancel();
	} catch (cause) {
		const probe = cause instanceof Error ? cause : undefined;
		const nested = probe?.cause && typeof probe.cause === "object" ? probe.cause as Record<string, unknown> : {};
		probeError = {
			name: probe?.name, message: probe?.message, causeCode: nested.code,
			causeMessage: nested.message, causeHostname: nested.hostname, causeSyscall: nested.syscall,
		};
	}

	try {
		const { data, error } = await supabase.storage.from(BUCKET_NAME).createSignedUploadUrl(path, { upsert: false });
		if (error) {
			const storageError = error as unknown as Record<string, unknown>;
			const nested = storageError.cause && typeof storageError.cause === "object" ? storageError.cause as Record<string, unknown> : {};
			console.error(JSON.stringify({
				scope: "supabase_storage", operation: "sdk_signed_upload_error", host: supabaseHost,
				probeStatus, probeError, storageErrorName: storageError.name,
				storageErrorMessage: storageError.message, causeCode: nested.code,
				causeMessage: nested.message, causeHostname: nested.hostname, causeSyscall: nested.syscall,
			}));
			throw new Error(`Failed to create signed Excel upload URL: ${error.message}`);
		}
		return data;
	} catch (cause) {
		const error = cause instanceof Error ? cause : undefined;
		const nested = error?.cause && typeof error.cause === "object" ? error.cause as Record<string, unknown> : {};
		console.error(JSON.stringify({
			scope: "supabase_storage", operation: "create_signed_upload_url", host: supabaseHost,
			probeStatus, probeError, errorName: error?.name ?? "UnknownError",
			errorMessage: error?.message ?? String(cause), causeName: nested.name,
			causeCode: nested.code, causeMessage: nested.message,
			causeHostname: nested.hostname, causeSyscall: nested.syscall,
		}));
		throw cause;
	}
}

export async function downloadExcelChunk(path: string): Promise<Buffer> {
	const { data, error } = await supabase.storage.from(BUCKET_NAME).download(path);
	if (error) throw new Error(`Failed to download Excel chunk from Supabase Storage: ${error.message}`);
	return Buffer.from(await data.arrayBuffer());
}

export async function appendExcelChunkToFile(params: { path: string; outputPath: string; truncate?: boolean }) {
	const { path, outputPath, truncate = false } = params;
	const buffer = await downloadExcelChunk(path);
	if (truncate) { await fs.writeFile(outputPath, buffer); return; }
	await fs.appendFile(outputPath, buffer);
}

export async function deleteExcelChunks(paths: string[]) {
	if (paths.length === 0) return;
	const storage = supabase.storage.from(BUCKET_NAME);
	for (let attempt = 1; attempt <= 3; attempt++) {
		const { error } = await storage.remove(paths);
		if (error) {
			if (attempt === 3) throw new Error(`Failed to delete Excel chunks from Supabase Storage: ${error.message}`);
			await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
			continue;
		}
		const remainingPaths: string[] = [];
		for (const path of paths) {
			const lastSlash = path.lastIndexOf("/");
			const folder = path.slice(0, lastSlash);
			const filename = path.slice(lastSlash + 1);
			const { data, error: listError } = await storage.list(folder, { limit: 100 });
			if (listError) {
				if (attempt === 3) throw new Error(`Failed to verify deleted Excel chunk: ${listError.message}`);
				remainingPaths.push(path);
				continue;
			}
			if (data.some((file) => file.name === filename)) remainingPaths.push(path);
		}
		if (remainingPaths.length === 0) return;
		paths = remainingPaths;
		if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
	}
	throw new Error(`Failed to cleanup Excel chunks after 3 attempts: ${paths.join(", ")}`);
}
