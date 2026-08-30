import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  LeoGatewayError,
  LeoTransport,
  LEO_PENDING_STORAGE_KEY,
  createOptimisticLeoMessage,
  mapCanonicalEvents,
  mergeCanonicalWithPending,
} from "../lib/leo-transport.ts";
import { isLeoContactId } from "../lib/leo-contact.ts";

class MemoryStorage {
  values = new Map();
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
  removeItem(key) { this.values.delete(key); }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function sseResponse(frames) {
  const payload = new TextEncoder().encode(frames.join("\n\n") + "\n\n");
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(payload);
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

const event = (event_id, role, content, sequence_no) => ({
  event_id, role, content, sequence_no, occurred_at: `2026-08-30T00:00:0${sequence_no}.000Z`,
});

test("canonical history maps roles and deduplicates by event_id", () => {
  const mapped = mapCanonicalEvents([
    event("e2", "leo", "reply", 2),
    event("e1", "ivy", "hello", 1),
    event("e2", "leo", "stale duplicate", 2),
  ]);
  assert.deepEqual(mapped.map(item => [item.id, item.role, item.content]), [
    ["e1", "user", "hello"],
    ["e2", "assistant", "reply"],
  ]);
});

test("client_message_id is generated once and retained in reconnect storage", () => {
  const storage = new MemoryStorage();
  const transport = new LeoTransport({ storage, uuid: () => "stable-uuid" });
  const id = transport.createClientMessageId();
  transport.rememberPendingRequest({ clientMessageId: id, content: "hello", createdAt: "2026-08-30T00:00:00.000Z" });
  assert.equal(transport.readPendingRequest().clientMessageId, "stable-uuid");
  assert.ok(storage.getItem(LEO_PENDING_STORAGE_KEY));
  transport.clearPendingRequest(id);
  assert.equal(storage.getItem(LEO_PENDING_STORAGE_KEY), null);
});

test("canonical Leo routing accepts the legacy contact-record id", () => {
  assert.equal(isLeoContactId("leo-gateway"), true);
  assert.equal(isLeoContactId("contact_leo_gateway"), true);
  assert.equal(isLeoContactId("ordinary-contact"), false);
});

test("session creation uses the verified Gateway contract and credentials", async () => {
  const calls = [];
  const storage = new MemoryStorage();
  const transport = new LeoTransport({
    storage,
    fetchImpl: async (input, init) => {
      calls.push([String(input), init]);
      if (String(input).includes("gateway/session")) return jsonResponse({ authenticated: true });
      return jsonResponse({ messages: [], next_before_sequence_no: null });
    },
  });
  await transport.createOrRestoreSession("test-secret");
  assert.equal(calls[0][0], "/v1/gateway/session");
  assert.equal(calls[0][1].credentials, "include");
  assert.deepEqual(JSON.parse(calls[0][1].body), { access_secret: "test-secret" });
});

test("LeoTransport binds the default fetch receiver", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async function (input, init) {
    assert.equal(this, globalThis);
    calls.push([String(input), init?.method]);
    return jsonResponse({ messages: [], next_before_sequence_no: null });
  };
  try {
    const transport = new LeoTransport({ storage: new MemoryStorage() });
    await transport.loadCanonicalHistory();
    assert.deepEqual(calls, [["/v1/conversation/history?limit=100", undefined]]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("history hydration paginates and remains canonical rather than local-cache driven", async () => {
  let page = 0;
  const transport = new LeoTransport({
    fetchImpl: async () => {
      page += 1;
      return page === 1
        ? jsonResponse({ messages: [event("e1", "ivy", "one", 1)], next_before_sequence_no: 1 })
        : jsonResponse({ messages: [event("e1", "ivy", "one", 1), event("e2", "leo", "two", 2)], next_before_sequence_no: null });
    },
  });
  const history = await transport.loadCanonicalHistory();
  assert.deepEqual(history.map(item => item.event_id), ["e1", "e2"]);
  assert.equal(page, 2);
  const merged = mergeCanonicalWithPending(mapCanonicalEvents(history), {
    clientMessageId: "c1", content: "one", createdAt: "2026-08-30T00:00:00.000Z",
  });
  assert.equal(merged.length, 2, "canonical Ivy event suppresses the optimistic duplicate");
});

test("completed SSE returns only a canonical event reference", async () => {
  const calls = [];
  const transport = new LeoTransport({
    fetchImpl: async (input, init) => {
      calls.push([String(input), init]);
      return sseResponse(['event: completed\ndata: {"client_message_id":"c1","event_id":"e2","content":"reply"}']);
    },
  });
  const result = await transport.sendMessage("hello", "c1");
  assert.deepEqual(result, { clientMessageId: "c1", eventId: "e2" });
  assert.deepEqual(JSON.parse(calls[0][1].body), { content: "hello", client_message_id: "c1" });
});

test("Leo submit sends exactly one POST with stable id and unchanged Ivy content", async () => {
  const calls = [];
  const transport = new LeoTransport({
    fetchImpl: async (input, init) => {
      calls.push([String(input), init]);
      return sseResponse(['event: completed\ndata: {"client_message_id":"acceptance-id","event_id":"leo-event"}']);
    },
  });
  await transport.sendMessage("宝宝", "acceptance-id");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/v1/conversation/messages");
  assert.equal(calls[0][1].method, "POST");
  assert.deepEqual(JSON.parse(calls[0][1].body), {
    content: "宝宝",
    client_message_id: "acceptance-id",
  });
});

test("SSE disconnect continues through request-status reconciliation", async () => {
  let statusCalls = 0;
  const transport = new LeoTransport({
    pollIntervalMs: 25,
    fetchImpl: async (input) => {
      if (String(input).includes("status")) {
        statusCalls += 1;
        return jsonResponse(statusCalls === 1
          ? { status: "generating", event_id: null, content: null }
          : { status: "completed", event_id: "e2", content: "reply" });
      }
      return sseResponse([]);
    },
  });
  const result = await transport.sendMessage("hello", "c1");
  assert.equal(result.eventId, "e2");
  assert.equal(statusCalls, 2);
});

test("canonical history can complete a request while status remains generating", async () => {
  const storage = new MemoryStorage();
  storage.setItem(LEO_PENDING_STORAGE_KEY, JSON.stringify({ clientMessageId: "c1", content: "hello", createdAt: "2026-08-30T00:00:00.000Z" }));
  let statusCalls = 0;
  const transport = new LeoTransport({
    storage,
    pollIntervalMs: 25,
    fetchImpl: async (input) => {
      if (String(input).includes("status")) {
        statusCalls += 1;
        return jsonResponse({ status: "generating", event_id: null, content: null });
      }
      if (String(input).includes("history")) {
        return jsonResponse({ messages: [event("e1", "ivy", "hello", 1), event("e2", "leo", "reply", 2)], next_before_sequence_no: null });
      }
      return sseResponse([]);
    },
  });
  const result = await transport.sendMessage("hello", "c1");
  assert.equal(result.eventId, "e2");
  assert.equal(statusCalls, 0, "canonical history is sufficient while the status endpoint still says generating");
});

test("busy 409 reconciles the same client_message_id, while failed status is retryable", async () => {
  const storage = new MemoryStorage();
  storage.setItem(LEO_PENDING_STORAGE_KEY, JSON.stringify({ clientMessageId: "c1", content: "hello", createdAt: "2026-08-30T00:00:00.000Z" }));
  const transport = new LeoTransport({
    storage,
    fetchImpl: async (input) => String(input).includes("history")
      ? jsonResponse({ messages: [], next_before_sequence_no: null })
      : String(input).includes("status")
        ? jsonResponse({ status: "failed_retryable", event_id: null, content: null })
        : jsonResponse({ detail: "conversation generation already active" }, 409),
  });
  await assert.rejects(() => transport.sendMessage("hello", "c1"), (error) => {
    assert.ok(error instanceof LeoGatewayError);
    assert.equal(error.retryable, true);
    return true;
  });
});

test("optimistic Ivy bubble is not canonical persistence", () => {
  const optimistic = createOptimisticLeoMessage("session", {
    clientMessageId: "client-id",
    content: "宝宝",
    createdAt: "2026-08-30T00:00:00.000Z",
  });
  assert.equal(optimistic.status, "sending");
  assert.equal(optimistic.eventId, "");
  const canonical = mapCanonicalEvents([event("ivy-event", "ivy", "宝宝", 1)]);
  assert.equal(mergeCanonicalWithPending(canonical, {
    clientMessageId: "client-id",
    content: "宝宝",
    createdAt: "2026-08-30T00:00:00.000Z",
  }).length, 1);
});

test("Gateway failure is surfaced as retryable and cannot become a fake success", async () => {
  const calls = [];
  const transport = new LeoTransport({
    fetchImpl: async (input) => {
      calls.push(String(input));
      return jsonResponse({ detail: "upstream unavailable" }, 503);
    },
  });
  await assert.rejects(() => transport.sendMessage("宝宝", "retry-id"), (error) => {
    assert.ok(error instanceof LeoGatewayError);
    assert.equal(error.retryable, true);
    assert.equal(error.status, 503);
    return true;
  });
  assert.deepEqual(calls, ["/v1/conversation/messages"]);
});

test("retry preserves the intended client_message_id and the Leo handler has an in-flight fence", async () => {
  const calls = [];
  const transport = new LeoTransport({
    fetchImpl: async (input) => {
      calls.push(String(input));
      return jsonResponse({ detail: "upstream unavailable" }, 503);
    },
  });
  await assert.rejects(() => transport.sendMessage("宝宝", "same-id"));
  await assert.rejects(() => transport.sendMessage("宝宝", "same-id"));
  assert.equal(calls.length, 2, "two calls are explicit retry attempts, not a duplicate from one submit");
  const source = await readFile(new URL("../components/chat/chat-room.tsx", import.meta.url), "utf8");
  const start = source.indexOf("const handleLeoSendText");
  const end = source.indexOf("const handleSendText", start);
  const handler = source.slice(start, end);
  assert.match(handler, /if \(isGeneratingRef\.current\)/);
  assert.equal((handler.match(/leoTransport\.sendMessage\(/g) || []).length, 1);
  assert.match(handler, /status: "failed"/);
});

test("Leo room has an explicit native-AI bypass and no fake assistant path", async () => {
  const source = await readFile(new URL("../components/chat/chat-room.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(isLeoSession\) return handleLeoSendText\(trimmed\)/);
  assert.match(source, /if \(isLeoSession\) return;[\s\S]{0,120}if \(isGeneratingRef\.current\)/);
  assert.match(source, /loadCanonicalHistory/);
  assert.doesNotMatch(source, /handleLeoSendText[\s\S]{0,2500}generateChatCompletion/);
});

test("proxy keeps Gateway credentials server-side", async () => {
  const source = await readFile(new URL("../app/v1/[...path]/route.ts", import.meta.url), "utf8");
  assert.match(source, /process\.env\.LEO_GATEWAY_ACCESS_SECRET/);
  assert.doesNotMatch(source, /NEXT_PUBLIC_LEO_GATEWAY_ACCESS_SECRET/);
  assert.match(source, /gatewayOrigin}\/v1\//);
  assert.match(source, /headers\.set\("origin", gatewayOrigin\)/);
  assert.doesNotMatch(source, /!body\.trim\(\)/);
  assert.match(source, /set-cookie/);
});

test("CLIProxy native provider is same-origin, allowlisted, and supports explicit browser configuration", async () => {
  const route = await readFile(new URL("../app/api/cliproxy/v1/[...path]/route.ts", import.meta.url), "utf8");
  const helpers = await readFile(new URL("../lib/api-helpers.ts", import.meta.url), "utf8");
  const http = await readFile(new URL("../lib/llm-http.ts", import.meta.url), "utf8");
  const settings = await readFile(new URL("../components/settings/api-settings.tsx", import.meta.url), "utf8");
  assert.match(route, /CLIPROXY_BASE_URL/);
  assert.match(route, /CLIPROXY_API_KEY/);
  assert.match(route, /url\.protocol !== "https:"/);
  assert.match(route, /x-cliproxy-base-url/);
  assert.match(route, /x-cliproxy-api-key/);
  assert.match(route, /localhost/);
  assert.match(route, /!apiKey/);
  assert.match(route, /AbortController/);
  assert.match(route, /CLIProxyAPI upstream request failed/);
  assert.doesNotMatch(route, /return new Response\(upstream\.body[\s\S]*upstream\.ok/);
  assert.match(route, /chat\/completions/);
  assert.match(route, /responses/);
  assert.match(route, /models/);
  assert.match(route, /ALLOWED_PATHS/);
  assert.doesNotMatch(route, /request\.nextUrl\.search/);
  assert.doesNotMatch(settings, /NEXT_PUBLIC_CLIPROXY/);
  assert.match(helpers, /provider === "CLIProxyAPI"/);
  assert.match(http, /\/api\/cliproxy\/v1\//);
  assert.doesNotMatch(http, /CLIPROXY_API_KEY/);
  assert.match(http, /payload\.headers/);
  assert.match(settings, /请先拉取模型列表/);
  assert.match(settings, /provider === "CLIProxyAPI".*defaultModel: ""/s);
});

test("Leo guards every native/offline/rich generation entry point", async () => {
  const source = await readFile(new URL("../components/chat/chat-room.tsx", import.meta.url), "utf8");
  for (const functionName of ["sendRichMessage", "sendSystemInstruction", "toggleOfflineMode", "handleOfflineSend", "handleOfflineEditSave", "handleOfflineRetryFrom"]) {
    const start = source.indexOf(`const ${functionName}`);
    assert.ok(start >= 0, `${functionName} must remain discoverable`);
    const body = source.slice(start, start + 700);
    assert.match(body, /isLeoSession/);
  }
});
