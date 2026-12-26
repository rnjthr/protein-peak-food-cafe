// Read-only admin dashboard API: authorization, validation, caching headers,
// and the data each endpoint returns, using an in-memory Supabase double that
// only knows the real schema columns.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRequireAdmin } = require("../lib/api-auth");
const { createFakeSupabase } = require("./support/fake-supabase");
const { kolkataDate, kolkataDayStart, kolkataDateRange, sumPaise } = require("../lib/admin-api");

const { createOverviewHandler } = require("../api/admin/overview");
const { createOrdersHandler } = require("../api/admin/orders/index");
const { createOrderDetailHandler } = require("../api/admin/orders/[id]");
const { createCustomersHandler, buildCustomers } = require("../api/admin/customers");
const { createPaymentsHandler } = require("../api/admin/payments");

const ROOT = path.join(__dirname, "..");
const TOKEN = "eyJhbGciOi.test-token.signature";
// 17:30 on 19 Dec 2026 in Kolkata. The Kolkata day began at 18:30 UTC on 18 Dec.
const NOW = new Date("2026-12-19T12:00:00.000Z");
const clock = () => NOW;

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function order(n, fields) {
  return {
    id: id(100 + n),
    order_number: n,
    customer_id: null,
    customer_name: "Guest",
    customer_phone: "9000000000",
    fulfillment_type: "pickup",
    delivery_address: null,
    preferred_time: null,
    customer_notes: null,
    payment_method: "cash_on_pickup",
    payment_status: "cash_due",
    order_status: "pending",
    subtotal_paise: 0,
    total_paise: 0,
    updated_at: fields.created_at,
    ...fields,
  };
}

const ORDERS = [
  order(1, { customer_name: "Asha", customer_phone: "9876543210", order_status: "completed", subtotal_paise: 14700, total_paise: 14700, created_at: "2026-12-18T10:00:00.000Z" }),
  order(2, {
    customer_name: "Asha K", customer_phone: "9876543210", fulfillment_type: "delivery",
    delivery_address: "12 Test Street", preferred_time: "8:30 AM", customer_notes: "Ring the bell",
    payment_method: "online", payment_status: "pending", order_status: "pending",
    subtotal_paise: 35800, total_paise: 35800, created_at: "2026-12-19T03:00:00.000Z",
  }),
  // 00:30 on 19 Dec in Kolkata: today, although it is still 18 Dec in UTC.
  order(3, { customer_name: "Asha", customer_phone: "919876543210", order_status: "preparing", subtotal_paise: 12900, total_paise: 12900, created_at: "2026-12-18T19:00:00.000Z" }),
  order(4, { customer_name: "Ravi", customer_phone: "9123456780", order_status: "cancelled", subtotal_paise: 50000, total_paise: 50000, created_at: "2026-12-19T05:00:00.000Z" }),
  // 23:59:59 on 18 Dec in Kolkata: yesterday.
  order(5, { customer_name: "Ravi", customer_phone: "9123456780", order_status: "ready", subtotal_paise: 4900, total_paise: 4900, created_at: "2026-12-18T18:29:59.000Z" }),
  // Created after the request time: excluded from overview and customer totals.
  order(6, { customer_id: id(900), customer_name: "Meera", customer_phone: "9000000001", order_status: "completed", subtotal_paise: 9900, total_paise: 9900, created_at: "2026-12-19T12:30:00.000Z" }),
];

const ITEMS = [
  { id: id(201), order_id: id(102), item_name: "Fruit Fusion Oats", quantity: 2, unit_price_paise: 17900, customisations: { spread: "Peanut butter", sweetener: "Honey", addons: ["Honey", "Chocolate Syrup"] }, created_at: "2026-12-19T03:00:00.000Z" },
  { id: id(202), order_id: id(102), item_name: "Classic Protein Bowl", quantity: 0 + 1, unit_price_paise: 0, customisations: {}, created_at: "2026-12-19T03:00:01.000Z" },
  { id: id(203), order_id: id(101), item_name: "Egg Power Bowl", quantity: 1, unit_price_paise: 14700, customisations: { addons: [] }, created_at: "2026-12-18T10:00:00.000Z" },
  { id: id(204), order_id: id(103), item_name: "Royal Harvest Oat", quantity: 1, unit_price_paise: 12900, customisations: { addons: [] }, created_at: "2026-12-18T19:00:00.000Z" },
];

const PAYMENTS = [
  { id: id(301), order_id: id(102), provider: "razorpay", provider_order_id: null, provider_payment_id: null, amount_paise: 35800, payment_method: "upi", status: "pending", created_at: "2026-12-19T03:00:02.000Z", updated_at: "2026-12-19T03:00:02.000Z" },
];

const DATA = { orders: ORDERS, order_items: ITEMS, payments: PAYMENTS };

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

async function call(factory, {
  method = "GET",
  query = {},
  authorization = `Bearer ${TOKEN}`,
  data = DATA,
  fake: fakeOptions = {},
} = {}) {
  const fake = createFakeSupabase(data, fakeOptions);
  const authorize = createRequireAdmin(() => fake.client);
  const res = mockResponse();
  const req = { method, query, headers: authorization ? { authorization } : {} };
  await factory(authorize, clock)(req, res);
  return { res, fake };
}

async function quietly(callback) {
  const original = console.error;
  console.error = () => {};
  try {
    return await callback();
  } finally {
    console.error = original;
  }
}

const ENDPOINTS = [
  ["overview", createOverviewHandler, {}],
  ["orders", createOrdersHandler, {}],
  ["order detail", createOrderDetailHandler, { id: id(102) }],
  ["customers", createCustomersHandler, {}],
  ["payments", createPaymentsHandler, {}],
];

// ---------------------------------------------------------------------------
// Security matrix: every endpoint
// ---------------------------------------------------------------------------

for (const [name, factory, query] of ENDPOINTS) {
  test(`${name}: admin gets 200 with no-store, only reads and no writes`, async () => {
    const { res, fake } = await call(factory, { query });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(fake.writes, []);
    assert.deepEqual(fake.rpcCalls, [{ name: "is_admin", args: undefined }]);
    for (const callState of fake.calls) {
      assert.equal(callState.ops[0], "select", `${callState.table} query must be a select`);
    }
  });

  test(`${name}: 401 without a valid token, before any data query`, async () => {
    for (const authorization of [null, "Basic abc", "Bearer"]) {
      const { res, fake } = await call(factory, { query, authorization });
      assert.equal(res.statusCode, 401);
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.equal(res.headers["WWW-Authenticate"], "Bearer");
      assert.deepEqual(fake.calls, []);
    }
    const { res, fake } = await call(factory, {
      query,
      fake: { userError: { status: 401, code: "bad_jwt", message: "sensitive" } },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
    assert.deepEqual(fake.calls, []);
  });

  test(`${name}: 403 for a signed-in non-admin, before any data query`, async () => {
    const { res, fake } = await call(factory, { query, fake: { isAdmin: false } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.deepEqual(fake.calls, []);
  });

  test(`${name}: 503 when Supabase Auth or is_admin fails`, async () => {
    for (const options of [
      { userError: { status: 500, message: "sensitive outage" } },
      { roleError: { message: "sensitive rpc detail" } },
    ]) {
      const { res, fake } = await call(factory, { query, fake: options });
      assert.equal(res.statusCode, 503);
      assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
      assert.deepEqual(fake.calls, []);
    }
  });

  test(`${name}: 405 with Allow: GET for other methods, before authorization`, async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const { res, fake } = await call(factory, { method, query });
      assert.equal(res.statusCode, 405, method);
      assert.equal(res.headers.Allow, "GET");
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.deepEqual(fake.rpcCalls, []);
    }
  });

  test(`${name}: 400 for unknown or repeated query parameters`, async () => {
    for (const bad of [{ ...query, role: "admin" }, { ...query, userId: id(1) }]) {
      const { res, fake } = await call(factory, { query: bad });
      assert.equal(res.statusCode, 400, JSON.stringify(bad));
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.deepEqual(fake.calls, [], "no data query for invalid parameters");
    }
  });

  test(`${name}: database errors become a generic 500`, async () => {
    const { res } = await quietly(() => call(factory, {
      query,
      fake: { failTables: ["orders", "order_items", "payments"] },
    }));
    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { ok: false, error: "Could not load data. Please try again." });
  });
}

test("default handlers answer 503 when Supabase is not configured", async () => {
  const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_PUBLISHABLE_KEY };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_PUBLISHABLE_KEY;
  try {
    for (const file of ["overview", "orders/index", "orders/[id]", "customers", "payments"]) {
      const handler = require(`../api/admin/${file}`);
      const res = mockResponse();
      await handler({ method: "GET", query: {}, headers: { authorization: `Bearer ${TOKEN}` } }, res);
      assert.equal(res.statusCode, 503, file);
    }
  } finally {
    if (saved.url !== undefined) process.env.SUPABASE_URL = saved.url;
    if (saved.key !== undefined) process.env.SUPABASE_PUBLISHABLE_KEY = saved.key;
  }
});

test("admin API code never uses the service-role client or writes to the database", () => {
  const files = [
    "lib/admin-api.js",
    "lib/admin-orders.js",
    "api/admin/session.js",
    "api/admin/overview.js",
    "api/admin/orders/index.js",
    "api/admin/orders/[id].js",
    "api/admin/customers.js",
    "api/admin/payments.js",
  ];
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    assert.doesNotMatch(source, /supabase-admin|createSupabaseAdminClient/, file);
    assert.doesNotMatch(source, /SERVICE_ROLE/i, file);
    assert.doesNotMatch(source, /\.(insert|update|upsert|delete)\s*\(/, `${file} must not write`);
    assert.doesNotMatch(source, /\.rpc\s*\(/, `${file} must not call database functions`);
    assert.doesNotMatch(source, /Access-Control-Allow/i, `${file} must not enable CORS`);
  }
});

test("the order-status endpoint writes only through admin_update_order_status with the user-scoped client", () => {
  const file = "api/admin/order-status.js";
  const source = fs.readFileSync(path.join(ROOT, file), "utf8");
  assert.doesNotMatch(source, /supabase-admin|createSupabaseAdminClient/, file);
  assert.doesNotMatch(source, /SERVICE_ROLE/i, file);
  assert.doesNotMatch(source, /\.(insert|update|upsert|delete)\s*\(/, `${file} must not write to tables directly`);
  assert.doesNotMatch(source, /\.from\s*\(/, `${file} must not query tables directly`);
  assert.doesNotMatch(source, /Access-Control-Allow/i, `${file} must not enable CORS`);
  assert.match(source, /require\("\.\.\/\.\.\/lib\/api-auth"\)/);
  assert.match(source, /const RPC_NAME = "admin_update_order_status";/);
  assert.match(source, /auth\.supabase\.rpc\(RPC_NAME, args\)/);
  assert.equal((source.match(/\.rpc\s*\(/g) || []).length, 1, `${file} must call exactly one database function`);
});

// ---------------------------------------------------------------------------
// Asia/Kolkata days and money
// ---------------------------------------------------------------------------

test("Kolkata calendar days start at 18:30 UTC the previous day", () => {
  assert.equal(kolkataDate(new Date("2026-12-18T18:29:59.999Z")), "2026-12-18");
  assert.equal(kolkataDate(new Date("2026-12-18T18:30:00.000Z")), "2026-12-19");
  assert.equal(kolkataDayStart("2026-12-19").toISOString(), "2026-12-18T18:30:00.000Z");
  const range = kolkataDateRange("2026-12-19", "2026-12-19");
  assert.equal(range.start.toISOString(), "2026-12-18T18:30:00.000Z");
  assert.equal(range.end.toISOString(), "2026-12-19T18:30:00.000Z");
});

test("sumPaise refuses missing, fractional, negative or unsafe amounts", () => {
  assert.equal(sumPaise([1500, 1500, 12900]), 15900);
  assert.equal(sumPaise([]), 0);
  for (const bad of [[100, null], [100, 1.5], [-1], [Number.MAX_SAFE_INTEGER, 1], ["100"]]) {
    assert.equal(sumPaise(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

test("overview: today's counts and order value use the Kolkata day and exclude cancelled orders", async () => {
  const { res } = await call(createOverviewHandler);
  const body = res.body;
  assert.equal(body.date, "2026-12-19");
  assert.equal(body.timeZone, "Asia/Kolkata");
  assert.equal(body.asOf, NOW.toISOString());
  // Today: #2 (pending), #3 (preparing, 00:30 Kolkata), #4 (cancelled).
  // Not today: #1 and #5 (yesterday), #6 (after the request time).
  assert.equal(body.today.orderCount, 3);
  assert.deepEqual(body.today.statusCounts, {
    pending: 1, confirmed: 0, preparing: 1, ready: 0, completed: 0, cancelled: 1,
  });
  assert.equal(body.today.orderValuePaise, 35800 + 12900);
  assert.equal(body.today.orderValueComplete, true);
  assert.match(body.today.orderValueNote, /not money collected/);
  assert.deepEqual(body.allDates.statusCounts, {
    pending: 1, confirmed: 0, preparing: 1, ready: 1, completed: 1, cancelled: 1,
  });
});

test("overview: no order value is reported when today's orders cannot all be read", async () => {
  const many = Array.from({ length: 5001 }, (_, index) => order(1000 + index, {
    id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
    total_paise: 100,
    created_at: "2026-12-19T04:00:00.000Z",
  }));
  const { res } = await call(createOverviewHandler, { data: { orders: many } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.today.orderCount, 5001, "counts stay exact");
  assert.equal(res.body.today.statusCounts.pending, 5001);
  assert.equal(res.body.today.orderValuePaise, null);
  assert.equal(res.body.today.orderValueComplete, false);
  assert.match(res.body.today.limitation, /not shown/);
});

test("overview: totals over several database pages are complete and exact", async () => {
  const many = Array.from({ length: 2500 }, (_, index) => order(1000 + index, {
    id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
    total_paise: 1500,
    created_at: "2026-12-19T04:00:00.000Z",
  }));
  const { res, fake } = await call(createOverviewHandler, { data: { orders: many } });
  assert.equal(res.body.today.orderCount, 2500);
  assert.equal(res.body.today.orderValuePaise, 2500 * 1500);
  assert.ok(fake.calls.filter((c) => c.ops.some((op) => op.startsWith("range:"))).length >= 3);
});

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

test("orders: newest first with every listed field and its items (no product_id)", async () => {
  const { res } = await call(createOrdersHandler);
  const { orders } = res.body;
  assert.deepEqual(orders.map((o) => o.order_number), [6, 4, 2, 3, 5, 1]);
  const two = orders.find((o) => o.order_number === 2);
  for (const field of [
    "id", "order_number", "customer_name", "customer_phone", "fulfillment_type", "delivery_address",
    "preferred_time", "customer_notes", "subtotal_paise", "total_paise", "payment_method",
    "payment_status", "order_status", "created_at", "updated_at",
  ]) {
    assert.ok(Object.hasOwn(two, field), field);
  }
  assert.equal(two.customer_id, null, "guest order");
  assert.equal(res.body.itemsComplete, true);
  assert.deepEqual(two.items.map((i) => [i.item_name, i.quantity, i.unit_price_paise]), [
    ["Fruit Fusion Oats", 2, 17900],
    ["Classic Protein Bowl", 1, 0],
  ]);
  assert.deepEqual(two.items[0].customisations.addons, ["Honey", "Chocolate Syrup"]);
  assert.equal(Object.hasOwn(two.items[0], "product_id"), false);
  assert.deepEqual(orders.find((o) => o.order_number === 4).items, []);
});

test("orders: pagination with exact totals, including pages past the end", async () => {
  const second = await call(createOrdersHandler, { query: { page: "2", pageSize: "2" } });
  assert.deepEqual(second.res.body.orders.map((o) => o.order_number), [2, 3]);
  assert.equal(second.res.body.total, 6);
  assert.equal(second.res.body.totalPages, 3);
  assert.equal(second.res.body.page, 2);

  const beyond = await call(createOrdersHandler, { query: { page: "9", pageSize: "2" } });
  assert.equal(beyond.res.statusCode, 200);
  assert.deepEqual(beyond.res.body.orders, []);
  assert.equal(beyond.res.body.total, 6);
});

test("orders: status, Kolkata date and search filters", async () => {
  const pending = await call(createOrdersHandler, { query: { status: "pending" } });
  assert.deepEqual(pending.res.body.orders.map((o) => o.order_number), [2]);

  const today = await call(createOrdersHandler, { query: { from: "2026-12-19", to: "2026-12-19" } });
  assert.deepEqual(today.res.body.orders.map((o) => o.order_number), [6, 4, 2, 3]);

  const yesterday = await call(createOrdersHandler, { query: { to: "2026-12-18" } });
  assert.deepEqual(yesterday.res.body.orders.map((o) => o.order_number), [5, 1]);

  const byName = await call(createOrdersHandler, { query: { q: "asha" } });
  assert.deepEqual(byName.res.body.orders.map((o) => o.order_number), [2, 3, 1]);

  const byPhone = await call(createOrdersHandler, { query: { q: "9123" } });
  assert.deepEqual(byPhone.res.body.orders.map((o) => o.order_number), [4, 5]);

  const byNumber = await call(createOrdersHandler, { query: { q: "6" } });
  assert.ok(byNumber.res.body.orders.some((o) => o.order_number === 6));

  const combined = await call(createOrdersHandler, { query: { status: "cancelled", from: "2026-12-19", q: "Ravi" } });
  assert.deepEqual(combined.res.body.orders.map((o) => o.order_number), [4]);
});

test("orders: invalid parameters are rejected with 400 before any data query", async () => {
  const invalid = [
    { page: "0" }, { page: "-1" }, { page: "1.5" }, { page: "abc" },
    { pageSize: "0" }, { pageSize: "51" },
    { status: "shipped" }, { status: "PENDING" },
    { from: "2026-02-30" }, { from: "19-12-2026" }, { to: "2026-13-01" },
    { from: "2026-12-20", to: "2026-12-19" },
    { from: "2025-01-01", to: "2026-12-19" },
    { q: "50%" }, { q: "a,b" }, { q: "x*" }, { q: "(a)" }, { q: "a".repeat(51) },
    { q: "1234567890123456" },
    { page: ["1", "2"] },
  ];
  for (const query of invalid) {
    const { res } = await call(createOrdersHandler, { query });
    assert.equal(res.statusCode, 400, JSON.stringify(query));
    assert.equal(res.body.ok, false);
  }
});

test("orders: items are omitted, not truncated, when a page has too many", async () => {
  const items = Array.from({ length: 1001 }, (_, index) => ({
    id: `00000000-0000-4000-a000-${String(index).padStart(12, "0")}`,
    order_id: id(102),
    item_name: "Chickpea Delight",
    quantity: 1,
    unit_price_paise: 4900,
    customisations: {},
    created_at: "2026-12-19T03:00:00.000Z",
  }));
  const { res } = await call(createOrdersHandler, { data: { orders: ORDERS, order_items: items } });
  assert.equal(res.body.itemsComplete, false);
  assert.ok(res.body.orders.every((o) => o.items === null));
});

test("orders and detail: items are matched to orders by UUID, not by order number", async () => {
  // Random-looking UUIDs whose order has nothing to do with order_number,
  // plus an item whose order_id belongs to another order and one whose
  // order_id matches no order at all (as a stray STAGING row would).
  const ORDER_TWO = "8f3c2a71-5d4e-4b9a-9c1f-0a2b3c4d5e6f";
  const ORDER_ONE = "1a2b3c4d-0000-4e5f-8a9b-ffffffffffff";
  const orders = [
    order(1, { id: ORDER_ONE, customer_name: "Earlier", subtotal_paise: 14700, total_paise: 14700, created_at: "2026-12-18T10:00:00.000Z" }),
    order(2, { id: ORDER_TWO, customer_name: "POP STAGING TEST", subtotal_paise: 12900, total_paise: 12900, created_at: "2026-12-19T03:00:00.000Z" }),
  ];
  const items = [
    { id: id(701), order_id: ORDER_TWO, item_name: "Royal Harvest Oat", quantity: 1, unit_price_paise: 12900, customisations: { addons: [] }, created_at: "2026-12-19T03:00:00.000Z" },
    { id: id(702), order_id: ORDER_ONE, item_name: "Egg Power Bowl", quantity: 1, unit_price_paise: 14700, customisations: {}, created_at: "2026-12-18T10:00:00.000Z" },
    { id: id(703), order_id: "00000000-0000-4000-8000-000000000002", item_name: "Stray item", quantity: 5, unit_price_paise: 100, customisations: {}, created_at: "2026-12-19T03:00:00.000Z" },
  ];
  const data = { orders, order_items: items, payments: [] };

  const list = await call(createOrdersHandler, { data });
  assert.equal(list.res.statusCode, 200);
  const two = list.res.body.orders.find((o) => o.order_number === 2);
  assert.equal(two.id, ORDER_TWO);
  assert.deepEqual(two.items.map((i) => [i.item_name, i.quantity, i.unit_price_paise]), [["Royal Harvest Oat", 1, 12900]]);
  assert.deepEqual(list.res.body.orders.find((o) => o.order_number === 1).items.map((i) => i.item_name), ["Egg Power Bowl"]);
  const itemQuery = list.fake.calls.find((c) => c.table === "order_items");
  assert.ok(itemQuery, "order_items read in one query for the page");

  const detail = await call(createOrderDetailHandler, { data, query: { id: ORDER_TWO } });
  assert.equal(detail.res.statusCode, 200);
  assert.equal(detail.res.body.order.order_number, 2);
  assert.deepEqual(detail.res.body.order.items.map((i) => [i.item_name, i.quantity, i.unit_price_paise]), [["Royal Harvest Oat", 1, 12900]]);

  // An item stored under another order's UUID never appears on order #2.
  const moved = { orders, order_items: [{ ...items[0], order_id: ORDER_ONE }], payments: [] };
  const missing = await call(createOrdersHandler, { data: moved });
  assert.deepEqual(missing.res.body.orders.find((o) => o.order_number === 2).items, []);
});

// ---------------------------------------------------------------------------
// Order detail
// ---------------------------------------------------------------------------

test("order detail: full order with items and payment records from separate queries", async () => {
  const { res, fake } = await call(createOrderDetailHandler, { query: { id: id(102) } });
  const detail = res.body.order;
  assert.equal(detail.order_number, 2);
  assert.equal(detail.delivery_address, "12 Test Street");
  assert.equal(detail.customer_notes, "Ring the bell");
  assert.equal(detail.preferred_time, "8:30 AM");
  assert.equal(detail.items.length, 2);
  assert.equal(detail.itemsComplete, true);
  assert.deepEqual(detail.paymentRecords.map((p) => [p.payment_method, p.status, p.amount_paise]), [["upi", "pending", 35800]]);
  assert.deepEqual(fake.calls.map((c) => c.table).sort(), ["order_items", "orders", "payments"]);
});

test("order detail: an order without payment records returns an empty list", async () => {
  const { res } = await call(createOrderDetailHandler, { query: { id: id(101) } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.order.paymentRecords, []);
  assert.equal(res.body.order.paymentRecordsComplete, true);
  assert.equal(res.body.order.customer_id, null);
});

test("order detail: unknown ids are 404 and malformed ids are 400", async () => {
  const missing = await call(createOrderDetailHandler, { query: { id: id(999) } });
  assert.equal(missing.res.statusCode, 404);
  for (const bad of ["not-a-uuid", "", "00000000-0000-4000-8000-00000000010", `${id(102)}x`, "' or 1=1 --"]) {
    const { res, fake } = await call(createOrderDetailHandler, { query: { id: bad } });
    assert.equal(res.statusCode, 400, bad);
    assert.deepEqual(fake.calls, []);
  }
  const noId = await call(createOrderDetailHandler, { query: {} });
  assert.equal(noId.res.statusCode, 400);
});

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

test("customers: grouped by exact phone from guest orders, without merging other formats", async () => {
  const { res } = await call(createCustomersHandler);
  const body = res.body;
  assert.equal(body.complete, true);
  assert.equal(body.grouping.method, "exact_phone");
  // Order #6 was created after the request time and is not counted.
  // Newest latest order first: Ravi (#4, 05:00 UTC), Asha (#2, 03:00 UTC), then #3.
  assert.deepEqual(body.customers.map((c) => c.phone), ["9123456780", "9876543210", "919876543210"]);

  const asha = body.customers[1];
  assert.equal(asha.name, "Asha K", "latest name");
  assert.deepEqual(asha.otherNames, ["Asha"]);
  assert.equal(asha.orderCount, 2);
  assert.equal(asha.orderValuePaise, 14700 + 35800);
  assert.equal(asha.latestOrderAt, "2026-12-19T03:00:00.000Z");
  assert.equal(asha.linkedAccount, false, "guest orders have customer_id NULL");
  assert.deepEqual(asha.recentOrders.map((o) => o.order_number), [2, 1]);

  const ravi = body.customers[0];
  assert.equal(ravi.orderCount, 2);
  assert.equal(ravi.cancelledOrderCount, 1);
  assert.equal(ravi.orderValuePaise, 4900, "cancelled order excluded from value");
});

test("customers: orders without a phone number are grouped separately and listed last", () => {
  const rows = [
    { id: id(1), order_number: 1, customer_id: null, customer_name: "A", customer_phone: "", total_paise: 100, order_status: "pending", created_at: "2026-12-19T01:00:00.000Z" },
    { id: id(2), order_number: 2, customer_id: null, customer_name: "B", customer_phone: null, total_paise: 200, order_status: "pending", created_at: "2026-12-19T02:00:00.000Z" },
    { id: id(3), order_number: 3, customer_id: null, customer_name: "C", customer_phone: "9000000000", total_paise: 300, order_status: "pending", created_at: "2026-12-18T01:00:00.000Z" },
  ];
  const customers = buildCustomers(rows);
  assert.equal(customers.length, 2);
  assert.equal(customers[0].phone, "9000000000");
  assert.equal(customers[1].phone, null);
  assert.equal(customers[1].hasPhone, false);
  assert.equal(customers[1].orderCount, 2);
});

test("customers: search and pagination", async () => {
  const search = await call(createCustomersHandler, { query: { q: "ravi" } });
  assert.deepEqual(search.res.body.customers.map((c) => c.phone), ["9123456780"]);
  const phone = await call(createCustomersHandler, { query: { q: "91987" } });
  assert.deepEqual(phone.res.body.customers.map((c) => c.phone), ["919876543210"]);
  const paged = await call(createCustomersHandler, { query: { page: "2", pageSize: "2" } });
  assert.deepEqual(paged.res.body.customers.map((c) => c.phone), ["919876543210"]);
  assert.equal(paged.res.body.total, 3);
  for (const query of [{ pageSize: "51" }, { q: "a%" }]) {
    const { res } = await call(createCustomersHandler, { query });
    assert.equal(res.statusCode, 400, JSON.stringify(query));
  }
});

test("customers: no figures are returned when too many orders would be read", async () => {
  const many = Array.from({ length: 5001 }, (_, index) => order(1000 + index, {
    id: `00000000-0000-4000-9000-${String(index).padStart(12, "0")}`,
    created_at: "2026-12-10T04:00:00.000Z",
  }));
  const { res } = await call(createCustomersHandler, { data: { orders: many } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.complete, false);
  assert.deepEqual(res.body.customers, []);
  assert.match(res.body.limitation, /not shown/);
});

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

test("payments: order-level payment fields kept apart from payment records", async () => {
  const { res } = await call(createPaymentsHandler);
  const body = res.body;
  assert.equal(body.razorpayIntegrated, false);
  assert.equal(body.paymentRecordsComplete, true);
  const two = body.payments.find((p) => p.order_number === 2);
  assert.deepEqual(two.orderPayment, { method: "online", status: "pending", amount_paise: 35800 });
  assert.deepEqual(two.paymentRecords.map((r) => r.id), [id(301)]);
  const one = body.payments.find((p) => p.order_number === 1);
  assert.deepEqual(one.orderPayment, { method: "cash_on_pickup", status: "cash_due", amount_paise: 14700 });
  assert.deepEqual(one.paymentRecords, [], "missing payment records are an empty list");
});

test("payments: filters and validation", async () => {
  const online = await call(createPaymentsHandler, { query: { paymentMethod: "online" } });
  assert.deepEqual(online.res.body.payments.map((p) => p.order_number), [2]);
  const due = await call(createPaymentsHandler, { query: { paymentStatus: "cash_due", to: "2026-12-18" } });
  assert.deepEqual(due.res.body.payments.map((p) => p.order_number), [5, 1]);
  for (const query of [{ paymentStatus: "settled" }, { paymentMethod: "upi" }, { pageSize: "100" }, { status: "pending" }]) {
    const { res } = await call(createPaymentsHandler, { query });
    assert.equal(res.statusCode, 400, JSON.stringify(query));
  }
});
