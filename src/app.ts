import express from "express";
import router from "./routes/index.js";

const app = express();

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
