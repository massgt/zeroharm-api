import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const BUCKET_NAME = "safety-campaigns";
let supabase: SupabaseClient | undefined;

function getSupabaseClient(): SupabaseClient {
	if (supabase) return supabase;

	const supabaseUrl = process.env.SUPABASE_URL;
	const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

	if (!supabaseUrl) {
		throw new Error("Supabase Storage is not configured: SUPABASE_URL is missing.");
	}

	if (!supabaseServiceRoleKey) {
		throw new Error("Supabase Storage is not configured: SUPABASE_SERVICE_ROLE_KEY is missing.");
	}

	supabase = createClient(supabaseUrl, supabaseServiceRoleKey, {
		auth: {
			autoRefreshToken: false,
			persistSession: false,
		},
	});

	return supabase;
}

export async function uploadSafetyCampaignImage(params: {
	path: string;
	buffer: Buffer;
	contentType: string;
}) {
	const { path, buffer, contentType } = params;
	const client = getSupabaseClient();

	const { error } = await client.storage
		.from(BUCKET_NAME)
		.upload(path, buffer, {
			contentType,
			upsert: false,
		});

	if (error) {
		throw new Error(
			`Failed to upload image to Supabase Storage: ${error.message}`,
		);
	}

	const { data } = client.storage.from(BUCKET_NAME).getPublicUrl(path);

	return {
		path,
		publicUrl: data.publicUrl,
	};
}

export async function deleteSafetyCampaignImage(path: string) {
	const client = getSupabaseClient();
	const { error } = await client.storage.from(BUCKET_NAME).remove([path]);

	if (error) {
		throw new Error(
			`Failed to delete image from Supabase Storage: ${error.message}`,
		);
	}
}
