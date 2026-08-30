import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;
const UPSTREAM_TIMEOUT_MS = 110_000;
const CLIENT_BASE_URL_HEADER = "x-cliproxy-base-url";
const CLIENT_API_KEY_HEADER = "x-cliproxy-api-key";

const ALLOWED_PATHS = new Map<string, "GET" | "POST">([
    ["models", "GET"],
    ["chat/completions", "POST"],
    ["responses", "POST"],
]);

function configuredBaseUrl(rawValue: string | undefined): string | null {
    const raw = rawValue?.trim().replace(/\/+$/, "");
    if (!raw) return null;
    try {
        const url = new URL(raw);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
        const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
        const privateIpv4 = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/.test(hostname);
        const privateIpv6 = hostname === "::1" || hostname === "0:0:0:0:0:0:0:1";
        if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || privateIpv4 || privateIpv6) return null;
        return url.toString().replace(/\/+$/, "");
    } catch {
        return null;
    }
}

function requestConfig(request: NextRequest): { baseUrl: string | null; apiKey: string | null } {
    // The UI may provide a per-browser provider override. Empty headers fall
    // back to the server defaults so existing deployments keep working.
    const baseUrl = configuredBaseUrl(
        request.headers.get(CLIENT_BASE_URL_HEADER) || process.env.CLIPROXY_BASE_URL,
    );
    const apiKey = (
        request.headers.get(CLIENT_API_KEY_HEADER)?.trim() || process.env.CLIPROXY_API_KEY?.trim()
    ) || null;
    return { baseUrl, apiKey };
}

function upstreamUrl(baseUrl: string, path: string): string {
    return `${baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`}/${path}`;
}

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
    const { path } = await context.params;
    const requestPath = path.join("/");
    const allowedMethod = ALLOWED_PATHS.get(requestPath);
    if (!allowedMethod || request.method !== allowedMethod) {
        return Response.json({ error: "CLIProxy endpoint is not allowed" }, { status: 404 });
    }

    const { baseUrl, apiKey } = requestConfig(request);
    if (!baseUrl) return Response.json({ error: "CLIProxyAPI is not configured" }, { status: 503 });

    const headers = new Headers({ Accept: request.headers.get("accept") || "application/json" });
    if (request.method === "POST") headers.set("content-type", "application/json");
    if (!apiKey) return Response.json({ error: "CLIProxyAPI is not configured" }, { status: 503 });
    headers.set("authorization", `Bearer ${apiKey}`);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let upstream: Response;
    try {
        upstream = await fetch(upstreamUrl(baseUrl, requestPath), {
            method: request.method,
            headers,
            body: request.method === "POST" ? await request.text() : undefined,
            redirect: "manual",
            cache: "no-store",
            signal: controller.signal,
        });
    } catch {
        return Response.json({ error: "CLIProxyAPI request failed" }, { status: 504 });
    } finally {
        clearTimeout(timeout);
    }

    if (!upstream.ok) {
        // Do not forward provider/CLIProxy error bodies: they can contain
        // upstream diagnostics, credential metadata, or request material.
        const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
        return Response.json({ error: "CLIProxyAPI upstream request failed" }, { status });
    }

    const responseHeaders = new Headers();
    for (const name of ["content-type", "cache-control", "x-accel-buffering"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders.set(name, value);
    }
    responseHeaders.set("cache-control", "no-store");
    return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
    });
}

export const GET = proxy;
export const POST = proxy;
