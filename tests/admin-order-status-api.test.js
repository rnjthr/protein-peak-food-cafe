// POST /api/admin/order-status: method, content type, authorization, body
// validation, SQLSTATE -> HTTP mapping and result checking, using the
// in-memory Supabase double. No database or network is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequireAdmin } = require("../lib/api-auth");
const { ORDER_STATUSES } = require("../lib/admin-api");
const { createFakeSupabase } = require("./support/fake-supabase");
const { createOrderStatusHandler, SQLSTATE_RESPONSES } = require("../api/admin/order-status");

const ROOT = path.join(__dirname, "..");
const TOKEN = "eyJhbGciOi.test-token.signature";
const RPC = "admin_update_order_status";
const ORDER_ID = "00000000-0000-4000-8000-000000000102";
const HISTORY_ID = "00000000-0000-4000-8000-000000000501";
const AUDIT_ID = "00000000-0000-4000-8000-000000000601";
const UPDATED_AT = "2026-12-25T12:00:00.123456+00:00";

function validBody(fields = {}) {
  return { orderId: ORDER_ID, expectedStatus: "pending", newStatus: "confirmed", ...fields };
}

function successRow(args) {
  return {
    order_id: args.p_order_id,
    order_status: args.p_new_status,
    updated_at: UPDATED_AT,
    history_id: HISTORY_ID,
    audit_id: AUDIT_ID,
  };
}

const SUCCESS = (args) => ({ data: [successRow(args)], error: null });

function mockResponse() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function call({
  method = "POST",
  body = validBody(),
  contentType = "application/json",
  authorization = `Bearer ${TOKEN}`,
  rpc = SUCCESS,
  fake: fakeOptions = {},
  req: reqOverride,
} = {}) {
  const fake = createFakeSupabase({}, { rpcResults: { [RPC]: rpc }, ...fakeOptions });
  const authorize = createRequireAdmin(() => fake.client);
  const headers = {};
  if (authorization) headers.authorization = authorization;
  if (contentType) headers["content-type"] = contentType;
  const req = reqOverride || { method, headers, body };
  const res = mockResponse();
  await createOrderStatusHandler(authorize)(req, res);
  return { res, fake, statusCalls: fake.rpcCalls.filter((c) => c.name === RPC) };
}

async function quietly(callback) {
  const original = console.error;
  const logged = [];
  console.error = (entry) => { logged.push(entry); };
  try {
    const result = await callback();
    return { ...result, logged };
  } finally {
    console.error = original;
  }
}

// ---------------------------------------------------------------------------
// Success
// ---------------------------------------------------------------------------

test("admin status change calls the RPC once with the user-scoped client and returns the row", async () => {
  const { res, fake, statusCalls } = await call();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.deepEqual(res.body, {
    ok: true,
    order: { id: ORDER_ID, orderStatus: "confirmed", updatedAt: UPDATED_AT, historyId: HISTORY_ID, auditId: AUDIT_ID },
  });
  assert.deepEqual(fake.rpcCalls.map((c) => c.name), ["is_admin", RPC]);
  assert.deepEqual(statusCalls[0].args, {
    p_order_id: ORDER_ID,
    p_expected_status: "pending",
    p_new_status: "confirmed",
    p_reason: null,
  });
  assert.deepEqual(fake.calls, [], "no table queries");
  assert.deepEqual(fake.writes, [], "no direct writes");
});

test("cancellation passes the reason through untrimmed; the database applies the 3-500 rule", async () => {
  const reason = "  Customer called to cancel  ";
  const { res, statusCalls } = await call({
    body: validBody({ expectedStatus: "ready", newStatus: "cancelled", reason }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(statusCalls[0].args.p_reason, reason);
  assert.equal(res.body.order.orderStatus, "cancelled");
});

test("an upper-case order id is sent and returned in lower case", async () => {
  const { res, statusCalls } = await call({ body: validBody({ orderId: ORDER_ID.toUpperCase() }) });
  assert.equal(res.statusCode, 200);
  assert.equal(statusCalls[0].args.p_order_id, ORDER_ID);
  assert.equal(res.body.order.id, ORDER_ID);
});

test("a JSON string body (unparsed) is accepted", async () => {
  const { res } = await call({ body: JSON.stringify(validBody()) });
  assert.equal(res.statusCode, 200);
});

test("a reason of exactly 2000 characters is passed to the database", async () => {
  const reason = "x".repeat(2000);
  const { statusCalls } = await call({ body: validBody({ newStatus: "cancelled", reason }) });
  assert.equal(statusCalls.length, 1);
  assert.equal(statusCalls[0].args.p_reason, reason);
});

// ---------------------------------------------------------------------------
// Method, content type and body parsing: before authorization
// ---------------------------------------------------------------------------

test("405 with Allow: POST for other methods, before authorization", async () => {
  for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const { res, fake } = await call({ method });
    assert.equal(res.statusCode, 405, method);
    assert.equal(res.headers.Allow, "POST");
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(fake.rpcCalls, [], `${method} does not reach authorization`);
  }
});

test("415 unless the content type is application/json, before authorization", async () => {
  for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"]) {
    const { res, fake } = await call({ contentType });
    assert.equal(res.statusCode, 415, String(contentType));
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(fake.rpcCalls, []);
  }
  for (const contentType of ["application/json; charset=utf-8", "Application/JSON"]) {
    const { res } = await call({ contentType });
    assert.equal(res.statusCode, 200, contentType);
  }
});

test("400 for invalid JSON, before authorization", async () => {
  const { res, fake } = await call({ body: "{not json" });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, "Request body must be valid JSON.");
  assert.deepEqual(fake.rpcCalls, []);

  // Vercel's lazy body parser throws a 400 error when req.body is read.
  const req = {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    get body() { const error = new Error("Invalid JSON"); error.statusCode = 400; throw error; },
  };
  const lazy = await call({ req });
  assert.equal(lazy.res.statusCode, 400);
  assert.deepEqual(lazy.fake.rpcCalls, []);
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test("401 without a valid token; the status RPC is never called", async () => {
  for (const authorization of [null, "Basic abc", "Bearer"]) {
    const { res, statusCalls } = await call({ authorization });
    assert.equal(res.statusCode, 401);
    assert.equal(res.headers["WWW-Authenticate"], "Bearer");
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(statusCalls, []);
  }
  const { res, statusCalls } = await call({
    fake: { userError: { status: 401, code: "bad_jwt", message: "sensitive" } },
  });
  assert.equal(res.statusCode, 401);
  assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
  assert.deepEqual(statusCalls, []);
});

test("403 for a signed-in non-admin; the status RPC is never called", async () => {
  const { res, statusCalls } = await call({ fake: { isAdmin: false } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(statusCalls, []);
});

test("503 when Supabase Auth or is_admin fails; the status RPC is never called", async () => {
  for (const options of [
    { userError: { status: 500, message: "sensitive outage" } },
    { roleError: { message: "sensitive rpc detail" } },
  ]) {
    const { res, statusCalls } = await call({ fake: options });
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
    assert.deepEqual(statusCalls, []);
  }
});

test("503 when the authorizer throws unexpectedly or returns no client", async () => {
  for (const authorize of [
    async () => { throw new Error("sensitive"); },
    async () => ({ user: { id: "x" } }),
    async () => ({ user: { id: "x" }, supabase: {} }),
  ]) {
    const res = mockResponse();
    const req = { method: "POST", headers: { "content-type": "application/json" }, body: validBody() };
    await quietly(() => createOrderStatusHandler(authorize)(req, res));
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
  }
});

test("body validation runs after authorization: a non-admin learns nothing about the body", async () => {
  const { res } = await call({ body: { junk: true }, fake: { isAdmin: false } });
  assert.equal(res.statusCode, 403);
});

// ---------------------------------------------------------------------------
// Body validation (400, the RPC is never called)
// ---------------------------------------------------------------------------

const INVALID_BODIES = [
  ["null body", null],
  ["array body", [validBody()]],
  ["string body that is not an object", JSON.stringify("text")],
  ["number body", 5],
  ["unknown key", validBody({ actorId: "00000000-0000-4000-8000-000000000001" })],
  ["missing orderId", { expectedStatus: "pending", newStatus: "confirmed" }],
  ["missing expectedStatus", { orderId: ORDER_ID, newStatus: "confirmed" }],
  ["missing newStatus", { orderId: ORDER_ID, expectedStatus: "pending" }],
  ["malformed orderId", validBody({ orderId: "102" })],
  ["orderId with extra text", validBody({ orderId: `${ORDER_ID} ` })],
  ["numeric orderId", validBody({ orderId: 102 })],
  ["unknown expectedStatus", validBody({ expectedStatus: "shipped" })],
  ["unknown newStatus", validBody({ newStatus: "refunded" })],
  ["status with different case", validBody({ newStatus: "Confirmed" })],
  ["status with padding", validBody({ newStatus: " confirmed" })],
  ["non-string status", validBody({ newStatus: ["confirmed"] })],
  ["numeric reason", validBody({ newStatus: "cancelled", reason: 123 })],
  ["object reason", validBody({ newStatus: "cancelled", reason: { text: "abc" } })],
  ["reason over 2000 characters", validBody({ newStatus: "cancelled", reason: "x".repeat(2001) })],
];

for (const [name, body] of INVALID_BODIES) {
  test(`400 for ${name}; the status RPC is never called`, async () => {
    const { res, statusCalls } = await call({ body });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal(res.body.ok, false);
    assert.equal(typeof res.body.error, "string");
    assert.deepEqual(statusCalls, []);
  });
}

test("the API accepts exactly the six database order statuses", () => {
  assert.deepEqual([...ORDER_STATUSES].sort(), ["cancelled", "completed", "confirmed", "pending", "preparing", "ready"]);
  const migration = fs.readFileSync(
    path.join(ROOT, "supabase", "migrations", "20261222120000_admin_order_status_rpc.sql"),
    "utf8",
  );
  for (const parameter of ["p_expected_status", "p_new_status"]) {
    const match = migration.match(new RegExp(`OR ${parameter} NOT IN \\(([^)]*)\\)`));
    assert.ok(match, parameter);
    const statuses = match[1].split(",").map((s) => s.trim().replace(/'/g, "")).sort();
    assert.deepEqual(statuses, [...ORDER_STATUSES].sort(), parameter);
  }
});

// ---------------------------------------------------------------------------
// SQLSTATE -> HTTP mapping
// ---------------------------------------------------------------------------

test("the mapping covers exactly 42501, PX404, PX409 and PX422", () => {
  assert.deepEqual(
    [...SQLSTATE_RESPONSES].map(([code, { status }]) => [code, status]),
    [["42501", 403], ["PX404", 404], ["PX409", 409], ["PX422", 422]],
  );
});

const DATABASE_ERRORS = [
  ["42501", 403, "Administrator access is required to change order status", "Admin access is required."],
  ["42501", 403, "permission denied for function admin_update_order_status", "Admin access is required."],
  ["PX404", 404, "Order not found", "Order not found"],
  ["PX409", 409, "The order status has changed; reload the order", "The order status has changed; reload the order"],
  ["PX409", 409, "The order is being changed by someone else; reload and try again", "The order is being changed by someone else; reload and try again"],
  ["PX422", 422, "A cancellation reason of 3 to 500 characters is required", "A cancellation reason of 3 to 500 characters is required"],
  ["PX422", 422, "The order is completed and can no longer change", "The order is completed and can no longer change"],
];

for (const [code, status, message, expected] of DATABASE_ERRORS) {
  test(`${code} "${message}" -> ${status}`, async () => {
    // PostgREST answers custom SQLSTATEs with HTTP 400; only error.code counts.
    const { res } = await call({
      rpc: { data: null, error: { code, message, details: "sensitive detail", hint: null, status: 400 } },
    });
    assert.equal(res.statusCode, status);
    assert.deepEqual(res.body, { ok: false, error: expected, code });
    assert.equal(res.headers["Cache-Control"], "no-store");
  });
}

test("an unusable database message falls back to a fixed message for the same status", async () => {
  for (const message of [undefined, "", "line one\nline two", "x".repeat(301)]) {
    const { res } = await call({ rpc: { data: null, error: { code: "PX422", message } } });
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.error, "The status change is not allowed");
  }
});

test("any other database error -> 500 with a generic message and a detail-free log", async () => {
  for (const error of [
    { code: "P0001", message: "sensitive raise" },
    { code: "23514", message: "sensitive constraint" },
    { code: "PGRST202", message: "sensitive missing function" },
    { code: "px404", message: "sensitive lower-case code" },
    { message: "sensitive no code" },
    "sensitive string error",
  ]) {
    const { res, logged } = await quietly(() => call({ rpc: { data: null, error } }));
    assert.equal(res.statusCode, 500, JSON.stringify(error));
    assert.deepEqual(res.body, { ok: false, error: "Could not update the order. Please try again." });
    assert.equal(logged.length, 1);
    assert.equal(JSON.stringify(logged).includes("sensitive"), false);
  }
});

test("a thrown RPC request -> 500 without details", async () => {
  const { res, logged } = await quietly(() => call({
    rpc: () => { throw new Error("sensitive network failure"); },
  }));
  assert.equal(res.statusCode, 500);
  assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
  assert.equal(JSON.stringify(logged).includes("sensitive"), false);
});

// ---------------------------------------------------------------------------
// Result checking
// ---------------------------------------------------------------------------

const BAD_RESULTS = [
  ["not an object", () => "ok"],
  ["missing data key", () => ({ error: null })],
  ["missing error key", (args) => ({ data: [successRow(args)] })],
  ["no rows", () => ({ data: [], error: null })],
  ["two rows", (args) => ({ data: [successRow(args), successRow(args)], error: null })],
  ["a single object instead of a set", (args) => ({ data: successRow(args), error: null })],
  ["another order id", (args) => ({ data: [{ ...successRow(args), order_id: HISTORY_ID }], error: null })],
  ["another status", (args) => ({ data: [{ ...successRow(args), order_status: "pending" }], error: null })],
  ["missing history id", (args) => ({ data: [{ ...successRow(args), history_id: null }], error: null })],
  ["malformed audit id", (args) => ({ data: [{ ...successRow(args), audit_id: "1" }], error: null })],
  ["invalid updated_at", (args) => ({ data: [{ ...successRow(args), updated_at: "not a date" }], error: null })],
];

for (const [name, rpc] of BAD_RESULTS) {
  test(`500 when the RPC result has ${name}`, async () => {
    const { res, logged } = await quietly(() => call({ rpc }));
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { ok: false, error: "Could not update the order. Please try again." });
    assert.equal(logged.length, 1);
  });
}

// ---------------------------------------------------------------------------
// Source checks
// ---------------------------------------------------------------------------

test("the endpoint never uses the service-role client or enables CORS", () => {
  const source = fs.readFileSync(path.join(ROOT, "api", "admin", "order-status.js"), "utf8");
  assert.doesNotMatch(source, /supabase-admin|createSupabaseAdminClient|SERVICE_ROLE/i);
  assert.doesNotMatch(source, /Access-Control-Allow/i);
  assert.doesNotMatch(source, /createClient/);
});
