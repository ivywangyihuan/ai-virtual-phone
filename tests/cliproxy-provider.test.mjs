import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

test("CLIProxyAPI remains an allowlisted server-side provider", async () => {
  const route = await source("app/api/cliproxy/v1/[...path]/route.ts");
  const helpers = await source("lib/api-helpers.ts");
  const http = await source("lib/llm-http.ts");
  const adapter = await source("lib/llm-provider-adapter.ts");
  const settings = await source("components/settings/api-settings.tsx");
  const env = await source(".env.example");

  assert.match(route, /CLIPROXY_BASE_URL/);
  assert.match(route, /CLIPROXY_API_KEY/);
  assert.match(route, /\["models", "GET"\]/);
  assert.match(route, /\["chat\/completions", "POST"\]/);
  assert.match(route, /\["responses", "POST"\]/);
  assert.doesNotMatch(route, /request\.nextUrl\.search/);
  assert.match(helpers, /provider === "CLIProxyAPI"/);
  assert.match(http, /\/api\/cliproxy\/v1\//);
  assert.match(adapter, /config\.provider !== "CLIProxyAPI"/);
  assert.match(settings, /CLIProxyAPI/);
  assert.match(env, /CLIPROXY_BASE_URL=/);
  assert.match(env, /CLIPROXY_API_KEY=/);
  assert.doesNotMatch(settings, /NEXT_PUBLIC_CLIPROXY/);
  assert.doesNotMatch(http, /CLIPROXY_API_KEY/);
});

test("chat source has no Official ChatGPT or Leo Gateway integration", async () => {
  const files = [
    "components/chat/chat-room.tsx",
    "components/chat/chat-settings-panel.tsx",
    "components/chat/chat-contacts-list.tsx",
    "components/chat/chat-message-list.tsx",
    "components/chat/phone-chat-app.tsx",
    "lib/chat-storage.ts",
  ];
  for (const file of files) {
    const text = await source(file);
    assert.doesNotMatch(text, /Official ChatGPT|officialChat|LeoTransport|leo-gateway|LEO_GATEWAY|\/v1\/conversation/);
  }
});
