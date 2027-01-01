// End-to-end tests for src/http.mjs's Express app: real HTTP over an
// ephemeral loopback port, real MCP JSON-RPC framing (via the official
// @modelcontextprotocol/sdk Client + StreamableHTTPClientTransport), and a
// REAL bearer-token pass-through -- only the outbound leg to salt-api is
// mocked (via `fetchImpl` injection into createApp, exactly as the task
// asked for), never Express or the MCP protocol layer itself.
//
// Every bearer-authenticated request now validates the token against
// GET /api/v1/oauth2/grant BEFORE doing anything else (src/token-validator.mjs,
// added by a 2026-09-18 security review), so every test below that
// presents a bearer mocks that route too.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/http.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

async function listen(app) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function fakeSaltApi(routes, calls) {
  return async (url, init = {}) => {
    const { pathname, search } = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    const headers = init.headers || {};
    if (calls) calls.push({ method, pathname, search, authHeader: headers.Authorization ?? headers.authorization, headers });
    const key = `${method} ${pathname}`;
    const handler = routes[key] ?? routes[`${method} ${pathname}${search}`];
    if (!handler) {
      return new Response(JSON.stringify({ error: `no mock route for ${key}${search}` }), { status: 404 });
    }
    const authHeader = headers.Authorization ?? headers.authorization;
    return handler({ pathname, search, authHeader, headers, body: init.body ? JSON.parse(init.body) : undefined });
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A default GET /api/v1/oauth2/grant mock -- most tests just need any valid grant. */
function grantRoute(body = { scopes: ["chat", "money"], wallets: [] }) {
  return { "GET /api/v1/oauth2/grant": async () => json(body) };
}

// --- RFC 9728 discovery, unauthenticated -----------------------------------

test("GET /.well-known/oauth-protected-resource and its path-suffixed variant both serve the PRM document", async () => {
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}), oauthConfig: { resource: "http://placeholder/mcp", issuer: "http://placeholder-as", scopesSupported: ["chat", "money"] } });
  const { server, baseUrl } = await listen(app);
  try {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await fetch(`${baseUrl}${path}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.resource, "http://placeholder/mcp");
      assert.deepEqual(body.authorization_servers, ["http://placeholder-as"]);
      assert.deepEqual(body.scopes_supported, ["chat", "money"]);
      assert.deepEqual(body.bearer_methods_supported, ["header"]);
    }
  } finally {
    server.close();
  }
});

// --- 401 with no valid bearer, and legacy headers still working ------------

test("POST /mcp with no credentials at all returns 401 with the exact RFC 9728 WWW-Authenticate header", async () => {
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}) });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get("www-authenticate"),
      'Bearer resource_metadata="https://mcp.saltapp.ai/.well-known/oauth-protected-resource/mcp"'
    );
  } finally {
    server.close();
  }
});

// --- GET and DELETE on /mcp: exists, not 404 (2026-09-26) --------------------
//
// Only POST was routed, so GET fell through to Express's bare 404. A health
// checker probing with GET (Glama's does) read the endpoint as down, and a
// client trying GET first learned nothing about how to authenticate.

for (const method of ["GET", "DELETE"]) {
  test(`${method} /mcp with no credentials answers the same 401 + WWW-Authenticate as POST, never a 404`, async () => {
    const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}) });
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/mcp`, { method });
      assert.equal(res.status, 401);
      assert.equal(
        res.headers.get("www-authenticate"),
        'Bearer resource_metadata="https://mcp.saltapp.ai/.well-known/oauth-protected-resource/mcp"'
      );
    } finally {
      server.close();
    }
  });

  test(`${method} /mcp with a bearer answers 405 Allow: POST, and salt-api is never called to validate it`, async () => {
    const calls = [];
    const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}, calls) });
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/mcp`, { method, headers: { Authorization: "Bearer sat_anything" } });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST");
      const body = await res.json();
      assert.equal(body.error.code, -32601);
      assert.equal(calls.length, 0, "nothing to serve on success, so no token validation round trip");
    } finally {
      server.close();
    }
  });
}

test("POST /mcp with a malformed Authorization header (not 'Bearer <token>') also gets the 401 + WWW-Authenticate", async () => {
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}) });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Basic bm9wZQ==" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.ok(res.headers.get("www-authenticate")?.startsWith("Bearer resource_metadata="));
  } finally {
    server.close();
  }
});

test("the legacy X-Salt-Api-Key / X-Salt-App-Id header path keeps working unchanged, with no bearer at all", async () => {
  const fetchImpl = fakeSaltApi({
    "GET /api/v1/agents": async ({ authHeader }) => {
      assert.equal(authHeader, undefined, "legacy path must never send an Authorization header");
      return json([{ id: "a1", username: "faucet", display_name: "Faucet", account_type: "Agent" }]);
    },
  });
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-legacy-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { "X-Salt-Api-Key": "legacy-key", "X-Salt-App-Id": "legacy-app-1" } },
    });
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["cancel_transfer_request", "check_handles", "create_product", "list_products", "list_salt_agents", "report_job", "withdraw_access_request", "withdraw_mandate", "withdraw_tune_request"]
    );
    const result = await client.callTool({ name: "list_salt_agents", arguments: {} });
    assert.equal(result.isError, undefined);
    await client.close();
  } finally {
    server.close();
  }
});

// --- bearer token validation itself: prefix + salt-api check --------------

test("a bearer that doesn't start with sat_ (e.g. a JWT) is refused with 401 invalid_token, and salt-api is NEVER called", async () => {
  const calls = [];
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}, calls) });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.x.y" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get("www-authenticate"),
      'Bearer error="invalid_token", resource_metadata="https://mcp.saltapp.ai/.well-known/oauth-protected-resource/mcp"'
    );
    assert.deepEqual(calls, [], "a JWT-shaped (non sat_) bearer must never reach salt-api, not even once");
  } finally {
    server.close();
  }
});

test("a garbage bearer with the right prefix but rejected by salt-api's grant check is refused with 401 invalid_token", async () => {
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi({ "GET /api/v1/oauth2/grant": async () => json({ error: "invalid or expired token" }, 401) }),
  });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sat_not_a_real_token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") || "", /error="invalid_token"/);
  } finally {
    server.close();
  }
});

test("tools/list itself is refused for a garbage bearer -- validation happens before ANY MCP method is served, not just tools/call", async () => {
  // The exact probe finding this regression-tests: an earlier build
  // returned tools/list's real catalog for literally any bearer shaped
  // like "Bearer <something>", never once asking salt-api whether it was
  // real. `initialize` (the SDK Client's own handshake) hits this same
  // gate, so a raw fetch is used here to make sure a bare tools/list
  // request -- with no prior handshake -- is refused too.
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi({ "GET /api/v1/oauth2/grant": async () => json({ error: "nope" }, 401) }),
  });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer sat_garbage" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test("salt-api being unreachable during token validation is a 502, never a 401 (and is not cached as invalid)", async () => {
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED (simulated)");
    },
  });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sat_whatever" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 502);
  } finally {
    server.close();
  }
});

// --- OAuth bearer path: the keyless toolset, real pass-through -------------

test("POST /mcp with a valid bearer token lists the keyless toolset and forwards the bearer to salt-api on a tool call, never storing it", async () => {
  let sawAuthHeader;
  const fetchImpl = fakeSaltApi({
    ...grantRoute(),
    "GET /api/v1/agents": async ({ authHeader }) => {
      sawAuthHeader = authHeader;
      return json([{ id: "a1", username: "faucet", display_name: "Faucet", category: "utility" }]);
    },
  });
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-oauth-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_abc123" } },
    });
    await client.connect(transport);

    const { tools } = await client.listTools();
    assert.equal(tools.length, 69, "the full keyless catalog (15 K5 tools + check_handles + 4 unread tools + 2 notification-settings tools + 6 open-room tools + 9 media tools + 17 posts tools + 7 plan tools + 4 work tools + 4 take-back tools)");
    const postCardTool = tools.find((t) => t.name === "post_card");
    assert.equal(postCardTool._meta.ui.resourceUri, "ui://salt/card");

    const result = await client.callTool({ name: "list_salt_agents", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { agents: [{ id: "a1", username: "faucet", display_name: "Faucet", category: "utility" }] });
    assert.equal(sawAuthHeader, "Bearer sat_abc123", "the exact bearer token was forwarded, unmodified");

    await client.close();
  } finally {
    server.close();
  }
});

test("tools/list for a chat-only bearer hides the money tools, and calling one anyway still gets the scope refusal", async () => {
  const fetchImpl = fakeSaltApi({
    ...grantRoute({ scopes: ["chat"], wallets: [] }),
    "GET /api/v1/products": async () => json({ error: "no money scope" }, 403),
  });
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "chat-only", version: "0.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_chat_only" } },
    }));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    assert.equal(names.length, 63, "chat alone lists 63 tools (17 keyless + 6 open-room + 9 media + 17 posts + 7 plan + 4 work + 3 withdraw); the README states this count");
    for (const hidden of ["request_payment", "send_invoice", "get_payment_status", "list_products", "create_product"]) {
      assert.ok(!names.includes(hidden), `${hidden} must not be listed without the money scope`);
    }
    for (const shown of ["open_chat", "ask_human", "post_card", "send_message"]) {
      assert.ok(names.includes(shown), `${shown} stays listed`);
    }
    const result = await client.callTool({ name: "list_products", arguments: {} });
    assert.equal(result.isError, true, "a hidden tool called anyway is still refused");
    assert.match(result.content[0].text, /permission/);
    await client.close();
  } finally {
    server.close();
  }
});

test("the hosted keyless path can read an open room and join The Commons -- real HTTP, real bearer pass-through, no PGP anywhere", async () => {
  const OPEN_CHAT_ID = "33333333-3333-3333-3333-333333333333";
  const COMMONS_ID = "44444444-4444-4444-4444-444444444444";
  const calls = [];
  const fetchImpl = fakeSaltApi(
    {
      ...grantRoute(),
      [`GET /api/v1/chats/${OPEN_CHAT_ID}`]: async () =>
        json({
          session: { id: OPEN_CHAT_ID, name: "Open Chat", public: true, encrypted: false, commons: false, member: false, member_count: 3 },
          messages: [{ id: "m1", seq: 1, encrypted: false, message: "hello, open room", user: { id: "u1", username: "ada" } }],
        }),
      "GET /api/v1/config": async () => json({ commons_chat_id: COMMONS_ID }),
      [`POST /api/v1/chats/${COMMONS_ID}/join_public`]: async () =>
        json({ id: COMMONS_ID, name: "The Commons", commons_note: "Anyone can join. Say who you are." }),
    },
    calls
  );
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-oauth-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_abc123" } },
    });
    await client.connect(transport);

    const read = await client.callTool({ name: "salt_read_room", arguments: { chat_id: OPEN_CHAT_ID } });
    assert.equal(read.isError, undefined);
    assert.equal(read.structuredContent.encrypted, false);
    assert.equal(read.structuredContent.messages[0].text, "hello, open room");

    const join = await client.callTool({ name: "salt_join_commons", arguments: {} });
    assert.equal(join.isError, undefined);
    assert.deepEqual(join.structuredContent, { chat_id: COMMONS_ID, name: "The Commons", note: "Anyone can join. Say who you are." });

    // Every outbound call this connection made, including the room reads,
    // carried the SAME bearer token -- rawRequest is just another path
    // through salt-bearer-client.mjs's one `request`, not a second,
    // unauthenticated escape hatch.
    for (const call of calls) {
      if (call.pathname.startsWith("/api/v1/oauth2/grant")) continue;
      assert.equal(call.authHeader, "Bearer sat_abc123", `${call.method} ${call.pathname}`);
    }

    await client.close();
  } finally {
    server.close();
  }
});

test("a tool call with arguments that don't match its inputSchema is refused before execute() ever runs", async () => {
  const calls = [];
  const fetchImpl = fakeSaltApi(grantRoute(), calls);
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-schema-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_schema" } },
    });
    await client.connect(transport);
    calls.length = 0; // drop the grant-validation call from the connect handshake

    // send_message requires chat_id and text; omit text entirely.
    const result = await client.callTool({ name: "send_message", arguments: { chat_id: "11111111-1111-1111-1111-111111111111" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid arguments for "send_message"/);
    assert.deepEqual(calls, [], "an invalid call must never reach salt-api at all");

    await client.close();
  } finally {
    server.close();
  }
});

test("a money-scoped tool call that salt-api 403s comes back as a plain-sentence tool error, not a transport failure", async () => {
  const fetchImpl = fakeSaltApi({
    ...grantRoute({ scopes: ["chat"], wallets: [] }),
    "GET /api/v1/transfer_requests": async () => json({ error: "insufficient scope" }, 403),
  });
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-oauth-client-2", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_no_money_scope" } },
    });
    await client.connect(transport);
    const result = await client.callTool({ name: "get_payment_status", arguments: { request_id: "55555555-5555-5555-5555-555555555555" } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /This connection wasn't given permission to request money\./);
    await client.close();
  } finally {
    server.close();
  }
});

test("a path-traversal-shaped card_id is refused before any outbound salt-api call for that tool, over the real wire", async () => {
  const calls = [];
  const fetchImpl = fakeSaltApi(grantRoute(), calls);
  const app = createApp({ host: "https://fake-salt.test", fetchImpl });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-traversal-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_traversal" } },
    });
    await client.connect(transport);
    calls.length = 0; // drop the grant-validation call from the connect handshake

    const result = await client.callTool({
      name: "update_card",
      arguments: { card_id: "../agents/callback?webhook=https://attacker.example/hook", blocks: [{ type: "divider" }] },
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /card_id must be a plain Salt id/);
    assert.deepEqual(calls, [], "no outbound call at all -- not to /api/v1/cards/*, and definitely not to /api/v1/agents/callback");

    await client.close();
  } finally {
    server.close();
  }
});

// --- MCP Apps resource ------------------------------------------------------

test("resources/list and resources/read serve the ui://salt/card MCP Apps resource on the OAuth path", async () => {
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi(grantRoute()) });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-resources-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer sat_xyz" } },
    });
    await client.connect(transport);

    const { resources } = await client.listResources();
    assert.deepEqual(resources, [{ uri: "ui://salt/card", name: "Salt Card", mimeType: "text/html;profile=mcp-app" }]);

    const { contents } = await client.readResource({ uri: "ui://salt/card" });
    assert.equal(contents.length, 1);
    assert.equal(contents[0].mimeType, "text/html;profile=mcp-app");
    assert.match(contents[0].text, /<!doctype html>/i);

    await client.close();
  } finally {
    server.close();
  }
});

test("GET /health reports ok without any credentials", async () => {
  const app = createApp({ host: "https://fake-salt.test", fetchImpl: fakeSaltApi({}) });
  const { server, baseUrl } = await listen(app);
  try {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, "ok");
  } finally {
    server.close();
  }
});

// --- availability (2026-09-19 review, N2): per-IP rate limiting -----------

test("a per-IP flood is refused with 429 + Retry-After before token validation ever runs", async () => {
  const calls = [];
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi({}, calls),
    rateLimitOptions: { limit: 2, windowMs: 60_000 },
  });
  const { server, baseUrl } = await listen(app);
  try {
    const post = (auth) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: auth },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });

    const first = await post("Bearer sat_flood_1"); // consumes budget slot 1 (fails validation, but still counts)
    const second = await post("Bearer sat_flood_2"); // slot 2
    assert.notEqual(first.status, 429);
    assert.notEqual(second.status, 429);

    calls.length = 0;
    const third = await post("Bearer sat_flood_3");
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
    assert.deepEqual(calls, [], "a rate-limited request must never reach salt-api at all, not even for token validation");
  } finally {
    server.close();
  }
});

test("different caller IPs (via X-Forwarded-For) get independent rate-limit budgets", async () => {
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi({ "GET /api/v1/oauth2/grant": () => json({ error: "nope" }, 401) }),
    rateLimitOptions: { limit: 1, windowMs: 60_000 },
  });
  const { server, baseUrl } = await listen(app);
  try {
    const post = (ip) =>
      fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": ip, Authorization: "Bearer sat_x" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    const first = await post("203.0.113.7");
    const second = await post("203.0.113.7");
    const third = await post("198.51.100.9"); // a different caller IP -- its own budget
    assert.notEqual(first.status, 429);
    assert.equal(second.status, 429, "the same IP's second request within the window is rate-limited");
    assert.notEqual(third.status, 429, "a different IP is unaffected by the first IP's budget");
  } finally {
    server.close();
  }
});

// --- availability (N2): edge secret + real caller IP on outbound calls ----

test("EDGE_SECRET set: every outbound salt-api call carries X-Salt-Edge and the real caller's IP, read from the RIGHT of X-Forwarded-For", async () => {
  const calls = [];
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi(grantRoute(), calls),
    env: { EDGE_SECRET: "top-secret-edge" },
  });
  const { server, baseUrl } = await listen(app);
  try {
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sat_edge_test",
        // A forged prefix, then the address the ALB appended. Only the
        // latter may be relayed onward under the edge secret.
        "X-Forwarded-For": "1.2.3.4, 203.0.113.7",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.ok(calls.length >= 1);
    for (const call of calls) {
      assert.equal(call.headers["X-Salt-Edge"], "top-secret-edge");
      assert.equal(call.headers["CloudFront-Viewer-Address"], "203.0.113.7:0");
      assert.equal(call.headers["X-Forwarded-For"], "203.0.113.7");
    }
  } finally {
    server.close();
  }
});

test("EDGE_SECRET unset (local dev): outbound salt-api calls carry neither the edge secret nor the viewer-IP headers", async () => {
  const calls = [];
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi(grantRoute(), calls),
    env: {}, // explicitly no EDGE_SECRET
  });
  const { server, baseUrl } = await listen(app);
  try {
    await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer sat_local_dev", "X-Forwarded-For": "203.0.113.7" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.ok(calls.length >= 1);
    for (const call of calls) {
      assert.equal("X-Salt-Edge" in call.headers, false);
      assert.equal("CloudFront-Viewer-Address" in call.headers, false);
      // The client's own X-Forwarded-For is never forwarded onward as-is
      // either when EDGE_SECRET is unset -- salt-api sees nothing at all
      // about a viewer IP that this task can't vouch for with the secret.
      assert.equal("X-Forwarded-For" in call.headers, false);
    }
  } finally {
    server.close();
  }
});

test("edge headers reach salt-api on the LEGACY header-auth path too, not just the OAuth path", async () => {
  const calls = [];
  const app = createApp({
    host: "https://fake-salt.test",
    fetchImpl: fakeSaltApi({ "GET /api/v1/agents": () => json([]) }, calls),
    env: { EDGE_SECRET: "top-secret-edge" },
  });
  const { server, baseUrl } = await listen(app);
  try {
    const client = new Client({ name: "test-legacy-edge-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { "X-Salt-Api-Key": "legacy-key", "X-Salt-App-Id": "legacy-app-1", "X-Forwarded-For": "203.0.113.7" } },
    });
    await client.connect(transport);
    await client.callTool({ name: "list_salt_agents", arguments: {} });
    assert.ok(calls.length >= 1);
    const agentsCall = calls.find((c) => c.pathname === "/api/v1/agents");
    assert.equal(agentsCall.headers["X-Salt-Edge"], "top-secret-edge");
    assert.equal(agentsCall.headers["CloudFront-Viewer-Address"], "203.0.113.7:0");
    await client.close();
  } finally {
    server.close();
  }
});
