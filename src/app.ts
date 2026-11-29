import express from "express";

const app = express();

app.get("/api/healthz", (_req, res) => {
	res.status(200).json({
		status: "ok",
		diagnostic: "minimal-selected-app-entrypoint",
		vercel: Boolean(process.env.VERCEL),
		databaseConfigured: Boolean(process.env.DATABASE_URL),
	});
});

app.get("/", (_req, res) => {
	res.status(200).json({ status: "ok", service: "zeroharm-api-diagnostic" });
});

export default app;
