import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FORWARDED_REQUEST_HEADERS = ["accept", "cache-control", "content-type", "cookie", "origin", "x-requested-with"];
const FORWARDED_RESPONSE_HEADERS = ["cache-control", "content-type", "x-accel-buffering"];

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }): Promise<Response> {
    const gatewayOrigin = process.env.LEO_GATEWAY_ORIGIN?.replace(/\/$/, "");
    if (!gatewayOrigin) return new Response("Leo Gateway proxy is not configured", { status: 503 });

    const { path } = await context.params;
    const upstreamUrl = `${gatewayOrigin}/v1/${path.map(segment => encodeURIComponent(segment)).join("/")}${request.nextUrl.search}`;
    const headers = new Headers();
    for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
    }
    headers.set("origin", gatewayOrigin);

    let body: BodyInit | undefined;
    if (request.method !== "GET" && request.method !== "HEAD") {
        body = await request.text();
        if (path.join("/") === "gateway/session" && process.env.LEO_GATEWAY_ACCESS_SECRET) {
            body = JSON.stringify({ access_secret: process.env.LEO_GATEWAY_ACCESS_SECRET });
            headers.set("content-type", "application/json");
        }
    }

    const upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        body,
        redirect: "manual",
        cache: "no-store",
    });
    const responseHeaders = new Headers();
    for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders.set(name, value);
    }
    const getSetCookie = (upstream.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    const cookies = typeof getSetCookie === "function" ? getSetCookie.call(upstream.headers) : [];
    if (cookies.length > 0) {
        for (const cookie of cookies) responseHeaders.append("set-cookie", cookie);
    } else {
        const cookie = upstream.headers.get("set-cookie");
        if (cookie) responseHeaders.set("set-cookie", cookie);
    }
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
}

export const GET = proxy;
export const POST = proxy;
