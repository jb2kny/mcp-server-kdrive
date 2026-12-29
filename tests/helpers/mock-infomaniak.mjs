const originalFetch = globalThis.fetch;

function jsonResponse(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

// Imported only by the HTTP adapter test process. It never changes production code.
globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === "string" || input instanceof URL
        ? String(input)
        : input.url;
    const url = new URL(rawUrl);
    if (url.hostname !== "api.infomaniak.com") {
        return originalFetch(input, init);
    }

    const headers = new Headers(init?.headers);
    const authorization = headers.get("authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");

    if (token === "unavailable-token") {
        return jsonResponse({ result: "error" }, 503);
    }

    const expectedToken = url.pathname.startsWith("/3/drive/123/")
        ? "valid-token-one"
        : url.pathname.startsWith("/3/drive/456/")
            ? "valid-token-two"
            : null;

    if (expectedToken && token === expectedToken && url.pathname.endsWith("/files/1/files")) {
        return jsonResponse({ result: "success", data: [], has_more: false });
    }

    return jsonResponse({ result: "error" }, 401);
};
