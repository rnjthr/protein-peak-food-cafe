// Admin dashboard front end: money and date formatting, the API client, and
// structural checks that keep the dashboard read-only and injection-safe.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const ADMIN_DIR = path.join(ROOT, "src", "admin");
const TOKEN = "eyJhbGciOi.test-token.signature";

const loadFormat = () => import("../src/admin/format.mjs");
const loadApi = () => import("../src/admin/api-client.mjs");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const adminModules = () => fs.readdirSync(ADMIN_DIR)
  .filter((name) => name.endsWith(".mjs"))
  .map((name) => [name, fs.readFileSync(path.join(ADMIN_DIR, name), "utf8")]);

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

test("formatRupees turns integer paise into rupees with two decimals", async () => {
  const { formatRupees } = await loadFormat();
  assert.equal(formatRupees(500), "₹5.00");
  assert.equal(formatRupees(12900), "₹129.00");
  assert.equal(formatRupees(14700), "₹147.00");
  assert.equal(formatRupees(1500), "₹15.00", "Honey / Chocolate Syrup add-on");
  assert.equal(formatRupees(0), "₹0.00");
  assert.equal(formatRupees(5), "₹0.05");
  assert.equal(formatRupees(99), "₹0.99");
  assert.equal(formatRupees(1234567), "₹12,345.67");
  assert.equal(formatRupees(10000000000), "₹10,00,00,000.00", "Indian digit grouping");
  assert.equal(formatRupees(-1500), "-₹15.00");
});

test("formatRupees refuses values that are not whole paise", async () => {
  const { formatRupees, MISSING } = await loadFormat();
  for (const value of [null, undefined, "1500", 15.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 2]) {
    assert.equal(formatRupees(value), MISSING, String(value));
  }
});

test("line totals are multiplied in paise before formatting", async () => {
  const { formatRupees, lineTotalPaise } = await loadFormat();
  assert.equal(lineTotalPaise(2, 17900), 35800);
  assert.equal(formatRupees(lineTotalPaise(2, 17900)), "₹358.00");
  assert.equal(lineTotalPaise(2, null), null);
  assert.equal(lineTotalPaise(1.5, 100), null);
  assert.equal(lineTotalPaise(Number.MAX_SAFE_INTEGER, 2), null);
});

test("amounts are converted to rupees only in format.mjs", () => {
  for (const [name, source] of adminModules()) {
    if (name === "format.mjs") continue;
    assert.doesNotMatch(source, /\/\s*100\b|toFixed\(|\* 0\.01/, `${name} must use formatRupees`);
  }
});

// ---------------------------------------------------------------------------
// Dates, labels and items
// ---------------------------------------------------------------------------

test("dates are shown in India time whatever the browser's time zone", async () => {
  const { formatDateTime, formatLongDate, MISSING } = await loadFormat();
  // 19:00 UTC on 18 Dec is 00:30 on 19 Dec in Kolkata.
  const text = formatDateTime("2026-12-18T19:00:00.000Z");
  assert.match(text, /19 Dec 2026/);
  assert.match(text, /12:30/);
  assert.match(formatLongDate("2026-12-18T19:00:00.000Z"), /19 December 2026/);
  assert.equal(formatDateTime("not a date"), MISSING);
  assert.equal(formatDateTime(null), MISSING);
});

test("customisations, item summaries and quantities read naturally", async () => {
  const { describeCustomisations, itemsSummary, totalQuantity } = await loadFormat();
  assert.deepEqual(
    describeCustomisations({ spread: "Peanut butter", sweetener: "Honey", addons: ["Honey", "Chocolate Syrup"] }),
    ["Spread: Peanut butter", "Sweetener: Honey", "Add-ons: Honey, Chocolate Syrup"]
  );
  assert.deepEqual(describeCustomisations({ addons: [] }), []);
  assert.deepEqual(describeCustomisations({ extra_note: "No ice", nested: { a: 1 } }), ["Extra note: No ice"]);
  assert.deepEqual(describeCustomisations(null), []);
  const items = [
    { item_name: "Fruit Fusion Oats", quantity: 2 },
    { item_name: "Chickpea Delight", quantity: 1 },
  ];
  assert.equal(itemsSummary(items), "2 × Fruit Fusion Oats, 1 × Chickpea Delight");
  assert.equal(totalQuantity(items), 3);
  assert.equal(itemsSummary(null), null);
  assert.equal(totalQuantity(null), null);
  // No stored items: say so, and the quantity is unknown rather than 0.
  assert.equal(itemsSummary([]), "No items stored");
  assert.equal(totalQuantity([]), null);
  // Missing fields never become the text "null" or "undefined".
  assert.equal(itemsSummary([{ quantity: null, item_name: null }]), "— × —");
});

test("status, method and payment-record labels", async () => {
  const format = await loadFormat();
  assert.equal(format.label(format.ORDER_STATUS_LABELS, "preparing"), "Preparing");
  assert.equal(format.label(format.PAYMENT_STATUS_LABELS, "cash_due"), "Cash due");
  assert.equal(format.label(format.PAYMENT_METHOD_LABELS, "cash_on_pickup"), "Cash on pickup");
  assert.equal(format.label(format.ORDER_STATUS_LABELS, "unknown_value"), "unknown_value");
  assert.equal(format.label(format.ORDER_STATUS_LABELS, null), format.MISSING);
  assert.equal(
    format.paymentRecordText({ payment_method: "upi", status: "pending", amount_paise: 35800 }),
    "UPI · Pending · ₹358.00"
  );
});

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

function fakeFetch(status, body, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { status, json: async () => body };
  };
}

test("the API client sends the token, never caches, and leaves out empty filters", async () => {
  const { createAdminApi, buildQueryString } = await loadApi();
  const calls = [];
  const api = createAdminApi({
    getAccessToken: async () => TOKEN,
    fetchImpl: fakeFetch(200, { ok: true, orders: [] }, calls),
  });
  const body = await api.get("/api/admin/orders", { q: "", status: "pending", page: 2, from: undefined, to: null });
  assert.deepEqual(body, { ok: true, orders: [] });
  assert.equal(calls[0].url, "/api/admin/orders?status=pending&page=2");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(buildQueryString({}), "");
  assert.equal(buildQueryString({ q: "a b&c" }), "?q=a+b%26c");
});

test("the API client reports 401/403 to the page and maps other errors safely", async () => {
  const { createAdminApi, AdminApiError } = await loadApi();
  const failures = [];
  const make = (status, body) => createAdminApi({
    getAccessToken: async () => TOKEN,
    fetchImpl: fakeFetch(status, body),
    onAuthFailure: (code) => failures.push(code),
  });

  for (const status of [401, 403]) {
    await assert.rejects(make(status, { ok: false, error: "x" }).get("/api/admin/overview"),
      (error) => error instanceof AdminApiError && error.status === status);
  }
  assert.deepEqual(failures, [401, 403]);

  await assert.rejects(make(400, { ok: false, error: "status must be one of: pending." }).get("/api/admin/orders"),
    (error) => error.status === 400 && error.message === "status must be one of: pending.");
  await assert.rejects(make(404, { ok: false, error: "Order not found." }).get("/api/admin/orders/x"),
    (error) => error.status === 404 && error.message === "Order not found.");
  await assert.rejects(make(500, { ok: false, error: "internal detail" }).get("/api/admin/orders"),
    (error) => error.status === 500 && !error.message.includes("internal"));
  await assert.rejects(make(200, { ok: false }).get("/api/admin/orders"),
    (error) => error.message === "Could not load data. Please try again.");
  assert.deepEqual(failures, [401, 403], "only 401/403 trigger a re-check");
});

test("the API client fails safely without a token, offline, or for non-admin paths", async () => {
  const { createAdminApi } = await loadApi();
  let fetched = false;
  const failures = [];
  const noToken = createAdminApi({
    getAccessToken: async () => null,
    fetchImpl: async () => { fetched = true; },
    onAuthFailure: (code) => failures.push(code),
  });
  await assert.rejects(noToken.get("/api/admin/overview"), (error) => error.status === 401);
  assert.equal(fetched, false);
  assert.deepEqual(failures, [401]);

  const offline = createAdminApi({
    getAccessToken: async () => TOKEN,
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
  });
  await assert.rejects(offline.get("/api/admin/overview"), (error) => error.status === 0 && /reach the server/.test(error.message));

  const api = createAdminApi({ getAccessToken: async () => TOKEN, fetchImpl: async () => { fetched = true; } });
  await assert.rejects(api.get("/api/orders"));
  await assert.rejects(api.get("https://example.invalid/api/admin/overview"));
  assert.equal(fetched, false);
});

test("post() sends JSON with the token to the order-status endpoint and never caches", async () => {
  const { createAdminApi } = await loadApi();
  const calls = [];
  const response = { ok: true, order: { id: "o1", orderStatus: "confirmed" } };
  const api = createAdminApi({ getAccessToken: async () => TOKEN, fetchImpl: fakeFetch(200, response, calls) });
  const payload = { orderId: "o1", expectedStatus: "pending", newStatus: "confirmed" };
  assert.deepEqual(await api.post("/api/admin/order-status", payload), response);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/admin/order-status");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.deepEqual(JSON.parse(calls[0].init.body), payload);
});

test("post() refuses every path except the order-status endpoint", async () => {
  const { createAdminApi } = await loadApi();
  let fetched = false;
  const api = createAdminApi({ getAccessToken: async () => TOKEN, fetchImpl: async () => { fetched = true; } });
  for (const pathname of ["/api/admin/orders", "/api/orders", "/api/admin/order-status/", "https://example.invalid/api/admin/order-status", "/api/admin/order-status?x=1"]) {
    await assert.rejects(api.post(pathname, {}), (error) => error.status === 0, pathname);
  }
  assert.equal(fetched, false);
});

test("post() reports 401/403 to the page and keeps the server message for 400, 404, 409, 415 and 422", async () => {
  const { createAdminApi, AdminApiError } = await loadApi();
  const failures = [];
  const make = (status, body) => createAdminApi({
    getAccessToken: async () => TOKEN,
    fetchImpl: fakeFetch(status, body),
    onAuthFailure: (code) => failures.push(code),
  });
  await assert.rejects(make(401, { ok: false, error: "x" }).post("/api/admin/order-status", {}),
    (error) => error instanceof AdminApiError && error.status === 401 && /session has ended/.test(error.message));
  await assert.rejects(make(403, { ok: false, error: "x" }).post("/api/admin/order-status", {}),
    (error) => error.status === 403 && error.message === "Admin access is required.");
  assert.deepEqual(failures, [401, 403]);

  for (const [status, code, message] of [
    [400, undefined, "orderId must be a valid id."],
    [404, "PX404", "Order not found"],
    [409, "PX409", "The order status has changed; reload the order"],
    [415, undefined, "Request body must be JSON."],
    [422, "PX422", "A cancellation reason of 3 to 500 characters is required"],
  ]) {
    await assert.rejects(make(status, { ok: false, error: message, code }).post("/api/admin/order-status", {}),
      (error) => error.status === status && error.message === message && error.code === (code || null), String(status));
  }
  assert.deepEqual(failures, [401, 403], "only 401/403 trigger a re-check");
});

test("post() never says nothing happened after a failure, timeout or unexpected answer", async () => {
  const { createAdminApi } = await loadApi();
  const unconfirmed = /Could not confirm the change\. Reload the order/;
  const make = (fetchImpl) => createAdminApi({ getAccessToken: async () => TOKEN, fetchImpl });
  await assert.rejects(make(fakeFetch(500, { ok: false, error: "internal detail" })).post("/api/admin/order-status", {}),
    (error) => error.status === 500 && unconfirmed.test(error.message) && !error.message.includes("internal"));
  await assert.rejects(make(fakeFetch(200, { ok: false })).post("/api/admin/order-status", {}),
    (error) => unconfirmed.test(error.message));
  await assert.rejects(make(fakeFetch(422, null)).post("/api/admin/order-status", {}),
    (error) => error.status === 422 && unconfirmed.test(error.message));
  await assert.rejects(make(async () => { throw new TypeError("Failed to fetch"); }).post("/api/admin/order-status", {}),
    (error) => error.status === 0 && unconfirmed.test(error.message));

  const slow = createAdminApi({
    getAccessToken: async () => TOKEN,
    timeoutMs: 5,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  await assert.rejects(slow.post("/api/admin/order-status", {}), (error) => error.status === 0 && unconfirmed.test(error.message));
});

test("post() without a token reports the ended session and sends nothing", async () => {
  const { createAdminApi } = await loadApi();
  let fetched = false;
  const failures = [];
  const api = createAdminApi({
    getAccessToken: async () => null,
    fetchImpl: async () => { fetched = true; },
    onAuthFailure: (code) => failures.push(code),
  });
  await assert.rejects(api.post("/api/admin/order-status", {}), (error) => error.status === 401);
  assert.equal(fetched, false);
  assert.deepEqual(failures, [401]);
});

// ---------------------------------------------------------------------------
// Gate: refused data requests trigger a fresh access check
// ---------------------------------------------------------------------------

test("recheck asks the server again for an already confirmed admin", async () => {
  const { createAdminAccessGate, ADMIN_ACCESS } = await import("../src/admin-auth.mjs");
  const answers = [
    { status: ADMIN_ACCESS.GRANTED, user: { id: "u1", email: null } },
    { status: ADMIN_ACCESS.DENIED },
  ];
  const checks = [];
  const events = [];
  let signOuts = 0;
  const gate = createAdminAccessGate({
    checkAccess: async (options) => { checks.push(options); return answers.shift(); },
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
  const session = { user: { id: "u1" }, access_token: "t1" };
  await gate.render(session);
  await gate.render(session);
  assert.equal(checks.length, 1, "a confirmed admin is not re-checked without a reason");
  await gate.render(session, { recheck: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks.length, 2);
  assert.equal(events.at(-1), "denied");
  assert.equal(signOuts, 1);
});

// ---------------------------------------------------------------------------
// Structure: read-only, injection-safe, gated
// ---------------------------------------------------------------------------

test("dashboard modules insert data as text, never as HTML", () => {
  for (const [name, source] of adminModules()) {
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/, name);
  }
});

test("the dashboard writes only order status changes, only through the API client", () => {
  for (const [name, source] of adminModules()) {
    assert.doesNotMatch(source, /method:\s*["'](PUT|PATCH|DELETE)["']/i, name);
    assert.doesNotMatch(source, /\.(put|patch|delete)\s*\(/, name);
    assert.doesNotMatch(source, /createClient|supabase-js|service_role/i, `${name} must not talk to Supabase directly`);
    if (name !== "api-client.mjs") {
      assert.doesNotMatch(source, /method:\s*["']POST["']/i, `${name} must not send requests itself`);
      assert.doesNotMatch(source, /\bfetch\s*\(/, `${name} must not send requests itself`);
    }
    const posts = source.match(/\.post\s*\(/g) || [];
    if (name === "order-detail.mjs") {
      assert.equal(posts.length, 1, "the order dialog makes the only write");
      assert.match(source, /api\.post\(ORDER_STATUS_PATH, payload\)/);
      assert.match(source, /const ORDER_STATUS_PATH = "\/api\/admin\/order-status";/);
    } else {
      assert.equal(posts.length, 0, `${name} must not write`);
    }
  }
  const api = read("src", "admin", "api-client.mjs");
  assert.match(api, /method: "GET"/);
  assert.equal((api.match(/method: "POST"/g) || []).length, 1);
  assert.match(api, /export const ADMIN_WRITE_PATHS = Object\.freeze\(\["\/api\/admin\/order-status"\]\);/);
  assert.match(api, /return \{ get, post \};/);
  assert.doesNotMatch(api, /export .*\b(put|patch|remove|update)\b/);
});

test("labels never describe order value as revenue, profit or money collected", () => {
  const sources = [...adminModules().map(([, source]) => source), read("api", "admin", "overview.js")].join("\n");
  assert.doesNotMatch(sources, /collected revenue|profit/i);
  assert.match(read("src", "admin", "overview-section.mjs"), /Order value today/);
});

test("the dashboard is shown only after the server grants access and is cleared on sign-out", () => {
  const entry = read("src", "admin-entry.js");
  assert.equal(entry.match(/dashboard\.show\(/g).length, 1);
  const granted = entry.slice(entry.indexOf("showGranted(user, message) {"));
  assert.ok(granted.indexOf("dashboard.show(user)") < granted.indexOf("},"), "only from showGranted");
  for (const view of ["showDenied() {", "showExpired() {", "showSignedOut() {"]) {
    const body = entry.slice(entry.indexOf(view));
    assert.ok(body.indexOf("dashboard.destroy()") < body.indexOf("},"), `${view} clears the dashboard`);
  }
  assert.match(entry, /onAuthFailure: \(\) => enqueueUi\(\(\) => renderCurrentSession\(undefined, \{ recheck: true \}\)\)/);
});

test("admin page has the dashboard shell with the POP logo and four sections", () => {
  const html = read("admin.html");
  assert.match(html, /<h1>POP Admin<\/h1>/);
  assert.match(html, /<img src="\.\/pop-logo\.png" alt="POP Power of Protein"/);
  for (const section of ["overview", "orders", "customers", "payments"]) {
    assert.match(html, new RegExp(`data-section="${section}"`), section);
  }
  for (const id of ["dashboard-content", "dashboard-nav", "dashboard-user", "logout-button", "access-error-panel"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
});
