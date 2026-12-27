import logger from "./logger";
import {createServer} from "./server";

const port = process.env.PORT || 3002; // default port to listen

logger.info(`Trying to use port ${port}`);

try {
    const io = createServer(process.env.CORS_ORIGIN || "*");

    logger.info("Starting server...");
    io.listen(Number(port));
    logger.info("... started!");
} catch (error) {
    logger.error(`Server-error: ${error instanceof Error ? error.stack : error}`);
}
