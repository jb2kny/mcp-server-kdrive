import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
    CallToolRequestSchema,
    CompleteRequestSchema,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

function requiredEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing required environment variable: ${name}`);
    }
    return value;
}

const token = requiredEnv("KDRIVE_TOKEN");
const driveId = requiredEnv("KDRIVE_ID");
const authToken = requiredEnv("MCP_AUTH_TOKEN");

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
}

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const PUBLIC_METHODS = new Set([
    "initialize",
    "notifications/initialized",
    "notifications/cancelled",
    "ping",
    "tools/list",
    "prompts/list",
    "resources/templates/list",
]);

class HttpError extends Error {
    constructor(public readonly statusCode: number, message: string) {
        super(message);
    }
}

function methodOf(body: unknown): string | undefined {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return undefined;
    }
    const method = (body as { method?: unknown }).method;
    return typeof method === "string" ? method : undefined;
}

function isPublicBody(body: unknown): boolean {
    if (Array.isArray(body)) {
        return body.length > 0 && body.every((item) => {
            const method = methodOf(item);
            return method !== undefined && PUBLIC_METHODS.has(method);
        });
    }
    const method = methodOf(body);
    return method !== undefined && PUBLIC_METHODS.has(method);
}

function isAuthorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") {
        return false;
    }
    const match = /^Bearer\s+(.+)$/i.exec(header);
    const receivedToken = match?.[1];
    if (!receivedToken) {
        return false;
    }
    const received = Buffer.from(receivedToken);
    const expected = Buffer.from(authToken);
    return received.length === expected.length && timingSafeEqual(received, expected);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    if (res.headersSent) {
        res.end();
        return;
    }
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > MAX_BODY_BYTES) {
            throw new HttpError(413, "Request body too large");
        }
        chunks.push(buffer);
    }
    if (size === 0) {
        return undefined;
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new HttpError(400, "Invalid JSON body");
    }
}

function createProxyServer(client: Client): Server {
    const server = new Server(
        { name: "kDrive MCP Server", version },
        {
            capabilities: {
                completions: {},
                prompts: {},
                resources: {},
                tools: {},
            },
        },
    );

    server.setRequestHandler(ListToolsRequestSchema, (request) => client.listTools(request.params));
    server.setRequestHandler(CallToolRequestSchema, (request) => client.callTool(request.params));
    server.setRequestHandler(ListPromptsRequestSchema, (request) => client.listPrompts(request.params));
    server.setRequestHandler(GetPromptRequestSchema, (request) => client.getPrompt(request.params));
    server.setRequestHandler(ListResourcesRequestSchema, (request) => client.listResources(request.params));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => client.listResourceTemplates(request.params));
    server.setRequestHandler(ReadResourceRequestSchema, (request) => client.readResource(request.params));
    server.setRequestHandler(CompleteRequestSchema, (request) => client.complete(request.params));

    return server;
}

async function handleMcpPost(req: IncomingMessage, res: ServerResponse, client: Client): Promise<void> {
    const body = await readJsonBody(req);

    // Discovery and health checks stay public. Actions and file contents always require a bearer token.
    if (!isPublicBody(body) && !isAuthorized(req)) {
        res.setHeader("WWW-Authenticate", "Bearer realm=\"mcp\"");
        sendJson(res, 401, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Unauthorized" },
            id: null,
        });
        return;
    }

    // A fresh server and transport per request avoid sharing protocol state between clients.
    const server = createProxyServer(client);
    const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
    });

    res.on("close", () => {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}

function createHttpServer(client: Client) {
    return createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? "/", "http://localhost");

            if (url.pathname === "/health") {
                if (req.method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed" });
                    return;
                }
                try {
                    await client.ping();
                    sendJson(res, 200, { status: "ok" });
                } catch {
                    sendJson(res, 503, { status: "unavailable" });
                }
                return;
            }

            if (url.pathname !== "/mcp") {
                sendJson(res, 404, { error: "Not found" });
                return;
            }

            if (req.method !== "POST") {
                res.setHeader("Allow", "POST");
                sendJson(res, 405, {
                    jsonrpc: "2.0",
                    error: { code: -32000, message: "Method not allowed" },
                    id: null,
                });
                return;
            }

            await handleMcpPost(req, res, client);
        } catch (error) {
            const statusCode = error instanceof HttpError ? error.statusCode : 500;
            const message = error instanceof Error ? error.message : "Internal server error";
            console.error("Error handling HTTP request:", message);
            if (!res.headersSent) {
                sendJson(res, statusCode, {
                    jsonrpc: "2.0",
                    error: { code: -32603, message },
                    id: null,
                });
            } else {
                res.end();
            }
        }
    });
}

async function main(): Promise<void> {
    const client = new Client(
        { name: "kDrive HTTP adapter", version },
        { capabilities: {} },
    );

    const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("./index.js", import.meta.url))],
        env: {
            KDRIVE_TOKEN: token,
            KDRIVE_ID: driveId,
        },
        stderr: "inherit",
        maxBufferSize: 100 * 1024 * 1024,
    });

    await client.connect(stdioTransport);

    const httpServer = createHttpServer(client);
    await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, "0.0.0.0", () => {
            httpServer.off("error", reject);
            resolve();
        });
    });

    console.error(`kDrive MCP Streamable HTTP adapter listening on 0.0.0.0:${port}/mcp`);

    let shuttingDown = false;
    const shutdown = async (): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await client.close();
        process.exit(0);
    };

    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
    console.error("Fatal error in HTTP adapter:", error);
    process.exit(1);
});
