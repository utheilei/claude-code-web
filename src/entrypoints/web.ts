// Minimal web entrypoint (方案 B): do not touch existing CLI logic.
// Starts a local web server that spawns the existing CLI and bridges I/O over WebSocket.

import { startWebServer } from '../web/server.js';

const port = Number(process.env.CLAUDE_HAHA_WEB_PORT || process.env.PORT || 8787);
const hostname = process.env.CLAUDE_HAHA_WEB_HOST || '127.0.0.1';

await startWebServer({ hostname, port });

