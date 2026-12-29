import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
    CallToolRequestSchema,
    CompleteRequestSchema,
    ErrorCode,
    GetPromptRequestSchema,
    ListPromptsRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ListToolsRequestSchema,
    McpError,
    ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { KdriveClient } from "./kdrive-client.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const port = Number.parseInt(process.env.PORT ?? "3000", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port");
}

const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_STDIO_BUFFER_BYTES = 100 * 1024 * 1024;

const DISABLED_HTTP_TOOLS: ReadonlySet<string> = new Set([
    "kdrive_delete",
    "kdrive_share_link",
    "kdrive_share_access",
]);

interface KDriveCredentials {
    driveId: string;
    token: string;
}

type AuthenticationResult =
    | { status: "authenticated"; credentials: KDriveCredentials }
    | { status: "unauthorized" }
    | { status: "unavailable" };

class HttpError extends Error {
    constructor(public readonly statusCode: number, message: string) {
        super(message);
    }
}

// Basic Auth keeps each kDrive account in its own Vibe connector:
// username = kDrive ID, password = kDrive token. Nothing is cached or persisted here.
function readBasicCredentials(req: IncomingMessage): KDriveCredentials | null {
    const header = req.headers.authorization;
    if (typeof header !== "string") {
        return null;
    }

    const match = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(header.trim());
    const encoded = match?.[1];
    if (!encoded) {
        return null;
    }

    let decoded: string;
    try {
        const buffer = Buffer.from(encoded, "base64");
        if (buffer.length === 0 || buffer.length > 8192) {
            return null;
        }
        decoded = buffer.toString("utf8");
    } catch {
        return null;
    }

    const separator = decoded.indexOf(":");
    if (separator <= 0 || /[\r\n\0]/.test(decoded)) {
        return null;
    }

    const driveId = decoded.slice(0, separator);
    const token = decoded.slice(separator + 1);
    if (!/^\d+$/.test(driveId) || driveId.length > 128 || !token || token.length > 4096) {
        return null;
    }

    return { driveId, token };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    if (res.headersSent) {
        res.end();
        return;
    }
    res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
}

function sendUnauthorized(res: ServerResponse): void {
    res.setHeader("WWW-Authenticate", "Basic realm=\"kdrive\", charset=\"UTF-8\"");
    sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null,
    });
}

function sendAuthenticationUnavailable(res: ServerResponse): void {
    sendJson(res, 503, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Authentication service unavailable" },
        id: null,
    });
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

async function authenticateRequest(req: IncomingMessage): Promise<AuthenticationResult> {
    const credentials = readBasicCredentials(req);
    if (!credentials) {
        return { status: "unauthorized" };
    }

    const validation = await new KdriveClient(
        credentials.token,
        credentials.driveId,
    ).validateCredentials();

    if (validation === "valid") {
        return { status: "authenticated", credentials };
    }
    return { status: validation === "invalid" ? "unauthorized" : "unavailable" };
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

    server.setRequestHandler(ListToolsRequestSchema, async (request) => {
        const result = await client.listTools(request.params);
        return {
            ...result,
            tools: result.tools.filter((tool) => !DISABLED_HTTP_TOOLS.has(tool.name)),
        };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        if (DISABLED_HTTP_TOOLS.has(request.params.name)) {
            throw new McpError(ErrorCode.MethodNotFound, "Tool disabled by security policy");
        }
        return client.callTool(request.params);
    });
    server.setRequestHandler(ListPromptsRequestSchema, (request) => client.listPrompts(request.params));
    server.setRequestHandler(GetPromptRequestSchema, (request) => client.getPrompt(request.params));
    server.setRequestHandler(ListResourcesRequestSchema, (request) => client.listResources(request.params));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (request) => client.listResourceTemplates(request.params));
    server.setRequestHandler(ReadResourceRequestSchema, (request) => client.readResource(request.params));
    server.setRequestHandler(CompleteRequestSchema, (request) => client.complete(request.params));

    return server;
}

async function connectKdriveClient(credentials: KDriveCredentials): Promise<Client> {
    const client = new Client(
        { name: "kDrive HTTP adapter", version },
        { capabilities: {} },
    );
    const stdioTransport = new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("./index.js", import.meta.url))],
        env: {
            KDRIVE_TOKEN: credentials.token,
            KDRIVE_ID: credentials.driveId,
        },
        stderr: "inherit",
        maxBufferSize: MAX_STDIO_BUFFER_BYTES,
    });

    try {
        await client.connect(stdioTransport);
        return client;
    } catch (error) {
        await client.close().catch(() => {});
        throw error;
    }
}

async function handleMcpPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const authentication = await authenticateRequest(req);
    if (authentication.status === "unauthorized") {
        sendUnauthorized(res);
        return;
    }
    if (authentication.status === "unavailable") {
        sendAuthenticationUnavailable(res);
        return;
    }

    const body = await readJsonBody(req);
    const client = await connectKdriveClient(authentication.credentials);
    let server: Server | null = null;
    let transport: StreamableHTTPServerTransport | null = null;
    let closed = false;

    // Each request gets an isolated stdio process. Closing the response closes that
    // process, so credentials from different kDrive accounts are never shared.
    const closeRequest = (): void => {
        if (closed) return;
        closed = true;
        if (transport) void transport.close().catch(() => {});
        if (server) void server.close().catch(() => {});
        void client.close().catch(() => {});
    };
    res.on("close", closeRequest);

    try {
        server = createProxyServer(client);
        transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
        if (res.writableFinished) {
            closeRequest();
        }
    } catch (error) {
        closeRequest();
        throw error;
    }
}

function createHttpServer() {
    return createServer(async (req, res) => {
        try {
            const url = new URL(req.url ?? "/", "http://localhost");

            if (url.pathname === "/health") {
                if (req.method !== "GET") {
                    res.setHeader("Allow", "GET");
                    sendJson(res, 405, { error: "Method not allowed" });
                    return;
                }
                sendJson(res, 200, { status: "ok" });
                return;
            }

            if (url.pathname !== "/mcp") {
                sendJson(res, 404, { error: "Not found" });
                return;
            }

            // A Basic challenge on discovery requests lets MCP clients detect auth.
            if (req.method !== "POST") {
                const authentication = await authenticateRequest(req);
                if (authentication.status === "unauthorized") {
                    sendUnauthorized(res);
                    return;
                }
                if (authentication.status === "unavailable") {
                    sendAuthenticationUnavailable(res);
                    return;
                }
                res.setHeader("Allow", "POST");
                sendJson(res, 405, {
                    jsonrpc: "2.0",
                    error: { code: -32000, message: "Method not allowed" },
                    id: null,
                });
                return;
            }

            await handleMcpPost(req, res);
        } catch (error) {
            const statusCode = error instanceof HttpError ? error.statusCode : 500;
            const message = error instanceof HttpError ? error.message : "Internal server error";
            if (statusCode >= 500) {
                console.error("Error handling HTTP request:", error instanceof Error ? error.message : error);
            }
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
    const httpServer = createHttpServer();
    await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, "0.0.0.0", () => {
            httpServer.off("error", reject);
            resolve();
        });
    });

    console.error(`kDrive multi-account Streamable HTTP adapter listening on 0.0.0.0:${port}/mcp`);

    let shuttingDown = false;
    const shutdown = (): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        httpServer.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 10000).unref();
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
}

main().catch((error) => {
    console.error("Fatal error in HTTP adapter:", error);
    process.exit(1);
});
