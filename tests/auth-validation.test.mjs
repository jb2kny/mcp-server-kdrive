import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { KdriveClient } from "../dist/kdrive-client.js";

async function withMockFetch(mock, run) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock;
    try {
        return await run();
    } finally {
        globalThis.fetch = originalFetch;
    }
}

function response(status, payload = { result: "success", data: [] }) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
    };
}

describe("kDrive credential validation", () => {
    test("accepts a successful read on the root directory", async () => {
        let capturedUrl;
        let capturedOptions;
        await withMockFetch(async (url, options) => {
            capturedUrl = url;
            capturedOptions = options;
            return response(200);
        }, async () => {
            const client = new KdriveClient("test-token", "123");
            assert.equal(await client.validateCredentials(), "valid");
        });

        assert.equal(capturedUrl, "https://api.infomaniak.com/3/drive/123/files/1/files");
        assert.equal(capturedOptions.headers.Authorization, "Bearer test-token");
        assert.ok(capturedOptions.signal instanceof AbortSignal);
    });

    for (const status of [400, 401, 403, 404]) {
        test(`rejects invalid credentials with HTTP ${status}`, async () => {
            await withMockFetch(async () => response(status, { result: "error" }), async () => {
                const client = new KdriveClient("bad-token", "123");
                assert.equal(await client.validateCredentials(), "invalid");
            });
        });
    }

    test("rejects an Infomaniak error payload even with HTTP 200", async () => {
        await withMockFetch(async () => response(200, { result: "error" }), async () => {
            const client = new KdriveClient("bad-token", "123");
            assert.equal(await client.validateCredentials(), "invalid");
        });
    });

    for (const status of [408, 429, 500, 503]) {
        test(`fails closed as unavailable with HTTP ${status}`, async () => {
            await withMockFetch(async () => response(status, { result: "error" }), async () => {
                const client = new KdriveClient("test-token", "123");
                assert.equal(await client.validateCredentials(), "unavailable");
            });
        });
    }

    test("fails closed as unavailable on network errors", async () => {
        await withMockFetch(async () => {
            throw new Error("network unavailable");
        }, async () => {
            const client = new KdriveClient("test-token", "123");
            assert.equal(await client.validateCredentials(), "unavailable");
        });
    });
});
