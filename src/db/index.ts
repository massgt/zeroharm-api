import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
	console.error("[startup] DATABASE_URL configured: false");
	throw new Error(
		"DATABASE_URL must be set. Did you forget to provision a database?",
	);
}

let databaseUrlValid = false;
try {
	const parsed = new URL(databaseUrl);
	databaseUrlValid =
		(parsed.protocol === "postgres:" || parsed.protocol === "postgresql:") &&
		Boolean(parsed.hostname) &&
		Boolean(parsed.pathname && parsed.pathname !== "/");
} catch {
	databaseUrlValid = false;
}

console.info(
	"[startup] DATABASE_URL configured:",
	true,
	"format valid:",
	databaseUrlValid,
);

if (!databaseUrlValid) {
	throw new Error(
		"DATABASE_URL is present but is not a valid PostgreSQL connection URL.",
	);
}

export const pool = new Pool({
	connectionString: databaseUrl,
});

export const db = drizzle(pool, { schema });

export * from "./schema/index.js";
