# Leo Phone integration

## Canonical Leo path

The `leo-gateway` contact is handled only by `lib/leo-transport.ts`:

`AI Virtual Phone → /v1 same-origin proxy → Leo Gateway → ConversationBridge → Official ChatGPT/Sol → canonical ConversationEvent → phone`

`components/chat/chat-room.tsx` does not call the native chat engine for this
contact. It hydrates canonical history, renders an optimistic Ivy message,
keeps one pending `client_message_id`, and reconciles through SSE, request
status, and canonical history. Canonical `event_id` is the display identity.

## Leo Gateway proxy

Set these variables on the Netlify site, without a `NEXT_PUBLIC_` prefix:

- `LEO_GATEWAY_ORIGIN`: the Gateway origin. The backend must allow the exact
  Netlify staging origin via its existing origin check.
- `LEO_GATEWAY_ACCESS_SECRET`: optional server-only secret used when the
  browser asks `/v1/gateway/session`; the proxy injects it into the upstream
  `/v1/gateway/session` request without exposing it to the browser.

`app/v1/[...path]/route.ts` forwards the existing Gateway request paths under
the backend's `/v1` prefix and the HttpOnly session cookie. The proxy presents
the configured Gateway origin to the backend's existing exact-origin check;
the browser origin remains same-origin with Netlify. It forwards `Set-Cookie`
back to the same-origin browser response. No CORS relaxation or backend
authentication change is made.

## Native auxiliary AI / CLIProxyAPI

Non-Leo Virtual Phone features may select the `CLIProxyAPI` provider. The
existing OpenAI-compatible provider seam sends inference payloads to the
same-origin `/api/cliproxy/v1/*` route. The route allowlists only:

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/responses`

It does not accept arbitrary paths or query strings and does not expose
management, OAuth, auth-file, or quota-administration endpoints. The route
reads `CLIPROXY_BASE_URL` and optional `CLIPROXY_API_KEY` on the server and
injects the bearer key upstream. Neither value is included in client bundles.

The settings screen does not permit a CLIProxy model to be typed in: the
operator must fetch the live `/v1/models` response and choose one of the
returned aliases. No model alias is selected by this integration.

CLIProxy output remains auxiliary UI output. It cannot create Leo
`ConversationEvent` records or Leo long-term memory.
