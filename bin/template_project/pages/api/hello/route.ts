import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * This is an API route. It is available at: `http://localhost:3000/api/hello`.
 * You can export any standard HTTP method, like GET, POST, DELETE, etc.
 *
 * `req` and `res` are the standard Node request and response objects.
 */
export async function GET(req: IncomingMessage, res: ServerResponse) {
    res.statusCode = 200;
    res.end("Hello, World!");
}
