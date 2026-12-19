// GET /api/admin/session must confirm admin access on the server only, and
// the admin page must show its signed-in panel only after that confirmation.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  ApiAuthenticationError,
  createRequireAdmin,
} = require("../lib/api-auth");
const adminSessionHandler = require("../api/admin/session");
const { createAdminSessionHandler } = adminSessionHandler;

const ROOT = path.join(__dirname, "..");
const VALID_TOKEN = "eyJhbGciOi.test-token.signature";
const ADMIN_USER = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "owner@example.invalid",
  role: "authenticated",
  app_metadata: { provider: "email" },
  user_metadata: { full_name: "Should Not Leak" },
};

function mockResponse() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function request(method = "GET", authorization = `Bearer ${VALID_TOKEN}`, extra = {}) {
  return { method, headers: authorization ? { authorization } : {}, ...extra };
}

// A Supabase user-scoped client double for the real requireAdmin().
function mockSupabase({ user = ADMIN_USER, isAdmin = true, userError, roleError } = {}) {
  const calls = { getUser: [], rpc: [], from: [] };
  const supabase = {
    auth: {
      async getUser(token) {
        calls.getUser.push(token);
        if (userError) return { data: { user: null }, error: userError };
        return { data: { user }, error: null };
      },
    },
    async rpc(name, args) {
      calls.rpc.push({ name, args });
      if (roleError) return { data: null, error: roleError };
      return { data: isAdmin, error: null };
    },
    from(table) {
      calls.from.push(table);
      throw new Error("The session endpoint must not query tables.");
    },
  };
  return { supabase, calls };
}

function handlerWith(options) {
  const { supabase, calls } = mockSupabase(options);
  const tokens = [];
  const handler = createAdminSessionHandler(createRequireAdmin((token) => {
    tokens.push(token);
    return supabase;
  }));
  return { handler, calls, tokens };
}

test("returns 200 with only the verified id and email for an admin", async () => {
  const { handler, calls, tokens } = handlerWith();
  const res = mockResponse();
  await handler(request(), res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, {
    ok: true,
    user: { id: ADMIN_USER.id, email: ADMIN_USER.email },
  });
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.deepEqual(tokens, [VALID_TOKEN], "user-scoped client gets the caller's token");
  assert.deepEqual(calls.getUser, [VALID_TOKEN], "token verified by Supabase Auth");
  assert.deepEqual(calls.rpc, [{ name: "is_admin", args: undefined }]);
  assert.deepEqual(calls.from, []);
});

test("returns email null when the verified user has no email", async () => {
  const { handler } = handlerWith({ user: { id: ADMIN_USER.id } });
  const res = mockResponse();
  await handler(request(), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.user, { id: ADMIN_USER.id, email: null });
});

test("ignores user ids and roles supplied by the client", async () => {
  const { handler } = handlerWith({ isAdmin: false });
  const res = mockResponse();
  await handler(request("GET", `Bearer ${VALID_TOKEN}`, {
    query: { userId: "attacker", role: "admin" },
    body: { user: { id: "attacker", role: "admin" }, isAdmin: true },
  }), res);
  assert.equal(res.statusCode, 403);

  const admin = handlerWith();
  const adminRes = mockResponse();
  await admin.handler(request("GET", `Bearer ${VALID_TOKEN}`, {
    query: { userId: "someone-else" },
  }), adminRes);
  assert.equal(adminRes.body.user.id, ADMIN_USER.id);
});

test("returns 401 without a token, before contacting Supabase", async () => {
  for (const authorization of [null, "Basic abc", "Bearer", "Bearer two tokens"]) {
    const { handler, tokens } = handlerWith();
    const res = mockResponse();
    await handler(request("GET", authorization), res);
    assert.equal(res.statusCode, 401, String(authorization));
    assert.equal(res.body.ok, false);
    assert.equal(res.headers["WWW-Authenticate"], "Bearer");
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(tokens, []);
  }
});

test("returns 401 for an invalid or expired token", async () => {
  const { handler, calls } = handlerWith({
    userError: { status: 401, code: "bad_jwt", message: "sensitive detail" },
  });
  const res = mockResponse();
  await handler(request(), res);
  assert.equal(res.statusCode, 401);
  assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
  assert.deepEqual(calls.rpc, [], "role is not checked for an invalid token");
});

test("returns 403 for an authenticated non-admin", async () => {
  const { handler } = handlerWith({ isAdmin: false });
  const res = mockResponse();
  await handler(request(), res);
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.body, { ok: false, error: "Admin access is required." });
});

test("returns 503 when Supabase Auth or the is_admin RPC is unavailable", async () => {
  for (const options of [
    { userError: { status: 500, message: "sensitive outage" } },
    { roleError: { message: "sensitive database detail" } },
  ]) {
    const { handler } = handlerWith(options);
    const res = mockResponse();
    await handler(request(), res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.ok, false);
    assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
  }
});

test("returns 503 when Supabase is not configured", async () => {
  const saved = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
  };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  try {
    const res = mockResponse();
    await adminSessionHandler(request(), res);
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.ok, false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("returns 503 without details for unexpected authorization errors", async () => {
  const original = console.error;
  console.error = () => {};
  try {
    for (const authorize of [
      async () => { throw new Error("sensitive unexpected failure"); },
      async () => { throw new ApiAuthenticationError(500, "sensitive status"); },
      async () => ({ user: null }),
    ]) {
      const res = mockResponse();
      await createAdminSessionHandler(authorize)(request(), res);
      assert.equal(res.statusCode, 503);
      assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
    }
  } finally {
    console.error = original;
  }
});

test("accepts GET only and returns 405 with Allow: GET otherwise", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    let authorized = false;
    const res = mockResponse();
    await createAdminSessionHandler(async () => {
      authorized = true;
      return { user: ADMIN_USER };
    })(request(method), res);
    assert.equal(res.statusCode, 405, method);
    assert.equal(res.headers.Allow, "GET");
    assert.equal(authorized, false, `${method} does not reach authorization`);
  }
});

test("the endpoint never uses the service-role client or key", () => {
  const source = fs.readFileSync(path.join(ROOT, "api", "admin", "session.js"), "utf8");
  assert.doesNotMatch(source, /supabase-admin/);
  assert.doesNotMatch(source, /SERVICE_ROLE/i);
  assert.match(source, /requireAdmin/);
});

// Browser-side check (src/admin-auth.mjs).

function fetchReturning(status, body, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { status, json: async () => body };
  };
}

async function loadAuthModule() {
  return import("../src/admin-auth.mjs");
}

test("checkAdminAccess sends the token to GET /api/admin/session without caching", async () => {
  const { checkAdminAccess, ADMIN_ACCESS } = await loadAuthModule();
  const calls = [];
  const result = await checkAdminAccess({
    accessToken: VALID_TOKEN,
    expectedUserId: ADMIN_USER.id,
    fetchImpl: fetchReturning(200, { ok: true, user: { id: ADMIN_USER.id, email: ADMIN_USER.email } }, calls),
  });

  assert.deepEqual(result, {
    status: ADMIN_ACCESS.GRANTED,
    user: { id: ADMIN_USER.id, email: ADMIN_USER.email },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/admin/session");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${VALID_TOKEN}`);
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.credentials, "same-origin");
});

test("checkAdminAccess maps 401, 403 and other statuses without ever granting", async () => {
  const { checkAdminAccess, ADMIN_ACCESS } = await loadAuthModule();
  const expectations = [
    [401, ADMIN_ACCESS.UNAUTHENTICATED],
    [403, ADMIN_ACCESS.DENIED],
    [405, ADMIN_ACCESS.UNAVAILABLE],
    [500, ADMIN_ACCESS.UNAVAILABLE],
    [503, ADMIN_ACCESS.UNAVAILABLE],
    [302, ADMIN_ACCESS.UNAVAILABLE],
  ];
  for (const [status, expected] of expectations) {
    const result = await checkAdminAccess({
      accessToken: VALID_TOKEN,
      fetchImpl: fetchReturning(status, { ok: true, user: { id: ADMIN_USER.id } }),
    });
    assert.deepEqual(result, { status: expected }, String(status));
  }
});

test("checkAdminAccess treats malformed or mismatched answers as unavailable", async () => {
  const { checkAdminAccess, ADMIN_ACCESS } = await loadAuthModule();
  const bodies = [
    null,
    {},
    { ok: false, user: { id: ADMIN_USER.id } },
    { ok: true },
    { ok: true, user: { id: "" } },
    { ok: "true", user: { id: ADMIN_USER.id } },
    { ok: true, user: { id: "00000000-0000-4000-8000-000000000999" } },
  ];
  for (const body of bodies) {
    const result = await checkAdminAccess({
      accessToken: VALID_TOKEN,
      expectedUserId: ADMIN_USER.id,
      fetchImpl: fetchReturning(200, body),
    });
    assert.deepEqual(result, { status: ADMIN_ACCESS.UNAVAILABLE }, JSON.stringify(body));
  }

  const invalidJson = await checkAdminAccess({
    accessToken: VALID_TOKEN,
    fetchImpl: async () => ({ status: 200, json: async () => { throw new SyntaxError("bad"); } }),
  });
  assert.deepEqual(invalidJson, { status: ADMIN_ACCESS.UNAVAILABLE });
});

test("checkAdminAccess handles a missing token, network failure and timeout", async () => {
  const { checkAdminAccess, ADMIN_ACCESS } = await loadAuthModule();
  let called = false;
  assert.deepEqual(
    await checkAdminAccess({ accessToken: "", fetchImpl: async () => { called = true; } }),
    { status: ADMIN_ACCESS.UNAUTHENTICATED }
  );
  assert.equal(called, false, "no request without a token");

  assert.deepEqual(
    await checkAdminAccess({
      accessToken: VALID_TOKEN,
      fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
    }),
    { status: ADMIN_ACCESS.UNAVAILABLE }
  );

  const timedOut = await checkAdminAccess({
    accessToken: VALID_TOKEN,
    timeoutMs: 5,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  assert.deepEqual(timedOut, { status: ADMIN_ACCESS.UNAVAILABLE });
});

test("the admin page shows the signed-in panel only through the server check", () => {
  const entry = fs.readFileSync(path.join(ROOT, "src", "admin-entry.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "admin.html"), "utf8");

  assert.doesNotMatch(entry, /not implemented/i);
  assert.match(entry, /checkAdminAccess\(/);
  assert.match(entry, /createAdminAccessGate\(/);
  // Only the gate's showGranted view shows the panel.
  assert.equal(entry.match(/showPanel\("signed-in"\)/g).length, 1);
  const granted = entry.slice(entry.indexOf("showGranted(user, message) {"));
  assert.ok(granted.length > 0 && granted.indexOf('showPanel("signed-in")') < granted.indexOf("},"));
  // Auth events reach the gate with their name, so TOKEN_REFRESHED re-checks.
  assert.match(entry, /renderSession\(action\.session, \{ event: action\.event \}\)/);

  for (const id of ["access-error-panel", "access-retry", "access-logout"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
});

// Admin access gate (src/admin-auth.mjs): re-checks on token refresh,
// prevents duplicate checks and ignores stale answers.

const OTHER_USER_ID = "00000000-0000-4000-8000-000000000002";

function sessionFor(userId, accessToken) {
  return { user: { id: userId }, access_token: accessToken };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// Builds a gate whose server answers are queued by the test. Each call to
// checkAccess takes the next answer; an answer can be a result or a deferred.
async function gateHarness(answers) {
  const { createAdminAccessGate, ADMIN_ACCESS } = await loadAuthModule();
  const checks = [];
  const events = [];
  let signOuts = 0;
  const gate = createAdminAccessGate({
    checkAccess: async (options) => {
      checks.push(options);
      const answer = answers.shift();
      if (!answer) throw new Error("unexpected extra authorization request");
      return answer.promise ? answer.promise : answer;
    },
    signOutLocal: async () => { signOuts += 1; },
    view: {
      showChecking: () => events.push("checking"),
      showGranted: (user, message) => events.push(["granted", user.id, message || null]),
      showDenied: () => events.push("denied"),
      showExpired: () => events.push("expired"),
      showUnavailable: (message) => events.push(["unavailable", message || null]),
      showSignedOut: () => events.push("signed-out"),
    },
  });
  const granted = (id = ADMIN_USER.id) => ({ status: ADMIN_ACCESS.GRANTED, user: { id, email: null } });
  return {
    gate,
    checks,
    events,
    signOuts: () => signOuts,
    ADMIN_ACCESS,
    granted,
    flush: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

test("the recovery reducer passes the auth event name to render-session", async () => {
  const { initialRecoveryState, reduceRecoveryState } = await loadAuthModule();
  const state = initialRecoveryState({ recoveryEnabled: true, urlState: null, flagUserId: null });
  const session = sessionFor(ADMIN_USER.id, "token-2");
  const { actions } = reduceRecoveryState(state, { type: "auth-event", event: "TOKEN_REFRESHED", session });
  assert.deepEqual(actions, [{ type: "render-session", session, event: "TOKEN_REFRESHED" }]);
});

test("token refresh: a fresh server check keeps the admin authorized", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  answers.push(h.granted());
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-1"), { event: "SIGNED_IN" });
  assert.equal(h.gate.isAuthorized(), true);

  const refreshed = deferred();
  answers.push(refreshed);
  const pending = h.gate.render(sessionFor(ADMIN_USER.id, "token-2"), { event: "TOKEN_REFRESHED" });
  await h.flush();
  assert.equal(h.gate.isAuthorized(), false, "not authorized while the refresh check runs");
  assert.equal(h.events.at(-1), "checking", "signed-in panel hidden during the check");

  refreshed.resolve(h.granted());
  await pending;
  assert.equal(h.checks.length, 2);
  assert.equal(h.checks[1].accessToken, "token-2", "the refreshed token is the one checked");
  assert.equal(h.checks[1].expectedUserId, ADMIN_USER.id);
  assert.deepEqual(h.events.at(-1), ["granted", ADMIN_USER.id, null]);
  assert.equal(h.gate.isAuthorized(), true);
  assert.equal(h.signOuts(), 0);
});

test("token refresh: a revoked admin role (403) signs out locally with the unauthorized message", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  answers.push(h.granted());
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-1"));

  answers.push({ status: h.ADMIN_ACCESS.DENIED });
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-2"), { event: "TOKEN_REFRESHED" });
  await h.flush();
  assert.equal(h.events.at(-1), "denied");
  assert.equal(h.signOuts(), 1);
  assert.equal(h.gate.isAuthorized(), false);

  // The cached approval is gone: any later render must ask the server again.
  answers.push({ status: h.ADMIN_ACCESS.DENIED });
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-2"));
  assert.equal(h.checks.length, 3);
  assert.equal(h.events.filter((e) => Array.isArray(e) && e[0] === "granted").length, 1);
});

test("token refresh: an expired session (401) signs out locally and asks for a new sign-in", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  answers.push(h.granted());
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-1"));

  answers.push({ status: h.ADMIN_ACCESS.UNAUTHENTICATED });
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-2"), { event: "TOKEN_REFRESHED" });
  await h.flush();
  assert.equal(h.events.at(-1), "expired");
  assert.equal(h.signOuts(), 1);
  assert.equal(h.gate.isAuthorized(), false);
});

test("token refresh: a server outage hides the panel, keeps the session and allows retry", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  answers.push(h.granted());
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-1"));

  answers.push({ status: h.ADMIN_ACCESS.UNAVAILABLE });
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-2"), { event: "TOKEN_REFRESHED" });
  assert.deepEqual(h.events.at(-1), ["unavailable", null]);
  assert.equal(h.gate.isAuthorized(), false);
  assert.equal(h.signOuts(), 0, "a valid session is not destroyed by an outage");

  // Retry with the same session: the server answers again and access returns.
  answers.push(h.granted());
  await h.gate.render(sessionFor(ADMIN_USER.id, "token-2"));
  assert.equal(h.checks.length, 3);
  assert.deepEqual(h.events.at(-1), ["granted", ADMIN_USER.id, null]);
  assert.equal(h.gate.isAuthorized(), true);
});

test("token refresh: a network failure is handled like an outage, without signing out", async () => {
  const { createAdminAccessGate } = await loadAuthModule();
  const events = [];
  let signOuts = 0;
  const gate = createAdminAccessGate({
    checkAccess: async () => { throw new TypeError("Failed to fetch"); },
    signOutLocal: async () => { signOuts += 1; },
    view: {
      showChecking: () => events.push("checking"),
      showGranted: () => events.push("granted"),
      showDenied: () => events.push("denied"),
      showExpired: () => events.push("expired"),
      showUnavailable: () => events.push("unavailable"),
      showSignedOut: () => events.push("signed-out"),
    },
  });
  await gate.render(sessionFor(ADMIN_USER.id, "token-2"), { event: "TOKEN_REFRESHED" });
  assert.deepEqual(events, ["checking", "unavailable"]);
  assert.equal(signOuts, 0);
  assert.equal(gate.isAuthorized(), false);
});

test("no duplicate authorization requests for the same session", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  const first = deferred();
  answers.push(first);
  const session = sessionFor(ADMIN_USER.id, "token-1");

  // SIGNED_IN event, the sign-in form and INITIAL_SESSION all render at once.
  const renders = [
    h.gate.render(session, { event: "SIGNED_IN" }),
    h.gate.render(session),
    h.gate.render(sessionFor(ADMIN_USER.id, "token-1"), { event: "INITIAL_SESSION" }),
  ];
  await h.flush();
  assert.equal(h.checks.length, 1, "one request while a check for this session is running");
  first.resolve(h.granted());
  await Promise.all(renders);
  assert.equal(h.events.filter((e) => Array.isArray(e) && e[0] === "granted").length, 1);

  // Later renders of the confirmed session (not a refresh) need no request.
  await h.gate.render(session);
  await h.gate.render(session, { event: "USER_UPDATED" });
  assert.equal(h.checks.length, 1);

  // Two TOKEN_REFRESHED renders with the same new token share one request.
  const refresh = deferred();
  answers.push(refresh);
  const refreshed = sessionFor(ADMIN_USER.id, "token-2");
  const both = [
    h.gate.render(refreshed, { event: "TOKEN_REFRESHED" }),
    h.gate.render(refreshed, { event: "TOKEN_REFRESHED" }),
  ];
  await h.flush();
  assert.equal(h.checks.length, 2);
  refresh.resolve(h.granted());
  await Promise.all(both);
  assert.equal(h.checks.length, 2);
});

test("stale answers from a previous session or token are ignored and cancelled", async () => {
  const answers = [];
  const h = await gateHarness(answers);

  // Signed out while the check was running: the late "granted" is ignored.
  const slow = deferred();
  answers.push(slow);
  const pending = h.gate.render(sessionFor(ADMIN_USER.id, "token-1"));
  await h.flush();
  h.gate.render(null);
  assert.equal(h.checks[0].signal.aborted, true, "the replaced request is cancelled");
  slow.resolve(h.granted());
  await pending;
  assert.equal(h.events.at(-1), "signed-out");
  assert.equal(h.gate.isAuthorized(), false);

  // Switched user while user A's check was running: only B's answer counts.
  const forA = deferred();
  const forB = deferred();
  answers.push(forA, forB);
  const renderA = h.gate.render(sessionFor(ADMIN_USER.id, "token-a"));
  await h.flush();
  const renderB = h.gate.render(sessionFor(OTHER_USER_ID, "token-b"));
  await h.flush();
  assert.equal(h.checks[1].signal.aborted, true);
  forB.resolve({ status: h.ADMIN_ACCESS.DENIED });
  forA.resolve(h.granted());
  await Promise.all([renderA, renderB]);
  await h.flush();
  assert.equal(h.events.at(-1), "denied");
  assert.equal(h.gate.isAuthorized(), false);
  assert.equal(h.events.filter((e) => Array.isArray(e) && e[0] === "granted").length, 0);
});

test("a message passed while the check runs is shown with the answer", async () => {
  const answers = [];
  const h = await gateHarness(answers);
  const slow = deferred();
  answers.push(slow);
  const session = sessionFor(ADMIN_USER.id, "token-1");
  const first = h.gate.render(session);
  const second = h.gate.render(session, { message: "Password updated, but we could not sign you out." });
  slow.resolve(h.granted());
  await Promise.all([first, second]);
  assert.equal(h.checks.length, 1);
  assert.deepEqual(h.events.at(-1), ["granted", ADMIN_USER.id, "Password updated, but we could not sign you out."]);
});

test("checkAdminAccess stops when the caller cancels", async () => {
  const { checkAdminAccess, ADMIN_ACCESS } = await loadAuthModule();
  const controller = new AbortController();
  const result = checkAdminAccess({
    accessToken: VALID_TOKEN,
    signal: controller.signal,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  controller.abort();
  assert.deepEqual(await result, { status: ADMIN_ACCESS.UNAVAILABLE });

  let called = false;
  const already = new AbortController();
  already.abort();
  assert.deepEqual(
    await checkAdminAccess({ accessToken: VALID_TOKEN, signal: already.signal, fetchImpl: async () => { called = true; } }),
    { status: ADMIN_ACCESS.UNAVAILABLE }
  );
  assert.equal(called, false);
});
