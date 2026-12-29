import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(__dirname, "..", "dist", "http.js");
const mockInfomaniak = path.join(__dirname, "helpers", "mock-infomaniak.mjs");

function basic(driveId, token) {
    return `Basic ${Buffer.from(`${driveId}:${token}`, "utf8").toString("base64")}`;
}

async function waitForHealth(baseUrl, child, getLogs) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`HTTP adapter exited early:\n${getLogs()}`);
        }
        try {
            const response = await fetch(`${baseUrl}/health`);
            if (response.status === 200) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`HTTP adapter did not become healthy:\n${getLogs()}`);
}

test("HTTP adapter validates credentials and enforces the sensitive-tool policy", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = { ...process.env, PORT: String(port) };
    delete env.KDRIVE_TOKEN;
    delete env.KDRIVE_ID;
    delete env.MCP_AUTH_TOKEN;

    const child = spawn(process.execPath, ["--import", pathToFileURL(mockInfomaniak).href, entry], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
    });
    let logs = "";
    child.stderr.on("data", (chunk) => { logs += chunk.toString(); });

    const post = async (body, authorization) => {
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
        };
        if (authorization) headers.Authorization = authorization;
        const response = await fetch(`${baseUrl}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
        });
        const text = await response.text();
        let payload = null;
        if (text) {
            try { payload = JSON.parse(text); } catch { payload = text; }
        }
        return { response, payload };
    };

    try {
        await waitForHealth(baseUrl, child, () => logs);

        const initializeBody = {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "http-adapter-test", version: "1.0.0" },
            },
        };

        const unauthorizedInitialize = await post(initializeBody);
        assert.equal(unauthorizedInitialize.response.status, 401);
        assert.match(unauthorizedInitialize.response.headers.get("www-authenticate") ?? "", /Basic/i);

        const discovery = await fetch(`${baseUrl}/mcp`);
        assert.equal(discovery.status, 401);
        assert.match(discovery.headers.get("www-authenticate") ?? "", /Basic/i);

        const invalidCredentials = await post(initializeBody, basic("123", "wrong-token"));
        assert.equal(invalidCredentials.response.status, 401);
        assert.match(invalidCredentials.response.headers.get("www-authenticate") ?? "", /Basic/i);

        const unavailableValidation = await post(initializeBody, basic("123", "unavailable-token"));
        assert.equal(unavailableValidation.response.status, 503);

        const initialized = await post(initializeBody, basic("123", "valid-token-one"));
        assert.equal(initialized.response.status, 200, JSON.stringify(initialized.payload));
        assert.equal(initialized.payload.result.serverInfo.name, "kDrive MCP Server");

        const notification = await post({
            jsonrpc: "2.0",
            method: "notifications/initialized",
        }, basic("123", "valid-token-one"));
        assert.ok([200, 202].includes(notification.response.status), JSON.stringify(notification.payload));

        // A different account can use the same server without any shared configuration.
        const tools = await post({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
        }, basic("456", "valid-token-two"));
        assert.equal(tools.response.status, 200, JSON.stringify(tools.payload));
        assert.ok(Array.isArray(tools.payload.result.tools));
        assert.ok(tools.payload.result.tools.some((tool) => tool.name === "kdrive_search"));
        const toolNames = tools.payload.result.tools.map((tool) => tool.name);
        for (const disabledTool of ["kdrive_delete", "kdrive_share_link", "kdrive_share_access"]) {
            assert.ok(!toolNames.includes(disabledTool), `${disabledTool} must be hidden`);
        }

        const unauthorized = await post({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "diagnostic_unknown_tool", arguments: {} },
        });
        assert.equal(unauthorized.response.status, 401);

        const forwarded = await post({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "diagnostic_unknown_tool", arguments: {} },
        }, basic("456", "valid-token-two"));
        assert.equal(forwarded.response.status, 200, JSON.stringify(forwarded.payload));
        assert.ok(forwarded.payload.error || forwarded.payload.result, "authenticated call should reach the stdio server");

        const disabledTools = ["kdrive_delete", "kdrive_share_link", "kdrive_share_access"];
        for (const [index, toolName] of disabledTools.entries()) {
            const blocked = await post({
                jsonrpc: "2.0",
                id: 10 + index,
                method: "tools/call",
                params: { name: toolName, arguments: { file_id: 1 } },
            }, basic("456", "valid-token-two"));
            assert.ok(blocked.payload?.error, `${toolName} must be rejected: ${JSON.stringify(blocked.payload)}`);
            assert.match(blocked.payload.error.message, /disabled by security policy/i);
        }
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise((resolve) => child.once("exit", resolve));
            child.kill("SIGTERM");
            await exited;
        }
    }
});
