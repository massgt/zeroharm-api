import "dotenv/config";
import app from "./app.js";
import { logger } from "./lib/logger.js";

if (!process.env.VERCEL) {
	const rawPort = process.env.PORT;

	if (!rawPort) {
		throw new Error("PORT environment variable is required but was not provided.");
	}

	const port = Number(rawPort);

	if (!Number.isInteger(port) || port <= 0) {
		throw new Error(`Invalid PORT value: "${rawPort}"`);
	}

	app.listen(port, (err) => {
		if (err) {
			logger.error({ err }, "Error listening on port");
			process.exit(1);
		}

		logger.info({ port }, "Server listening");
	});
}

export default app;
