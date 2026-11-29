import express from "express";
import pinoHttp from "pino-http";
import { logger } from "./lib/logger.js";
import router from "./routes/index.js";

const app = express();

// Keep the request logger enabled: it also provides the req.log typing
// expected by route handlers.
app.use(pinoHttp({ logger }));

app.get("/api/healthz", (_req, res) => {
	res.status(200).json({
		status: "ok",
		diagnostic: "router-import-isolation",
	});
});

app.use("/api", router);

app.get("/", (_req, res) => {
	res.status(200).json({ status: "ok", service: "zeroharm-api-diagnostic" });
});

export default app;
