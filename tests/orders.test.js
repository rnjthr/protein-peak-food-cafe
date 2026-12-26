const test = require("node:test");
const assert = require("node:assert/strict");
const {
  FINGERPRINT_VERSION,
  canonicalOrder,
  createOrdersHandler,
  requestFingerprint,
} = require("../api/orders");
const {
  OrderValidationError,
  buildGuestOrder,
} = require("../lib/order-catalog");

const REQUEST_ID = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e";
const ORDER_ID = "00000000-0000-4000-8000-000000000001";

function postRequest(body, requestId = REQUEST_ID) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": requestId },
    rawHeaders: ["Content-Type", "application/json", "Idempotency-Key", requestId],
    body,
  };
}

function orderRow(overrides = {}) {
  return {
    order_id: ORDER_ID,
    order_number: "101",
    subtotal_paise: "28800",
    total_paise: "28800",
    order_status: "pending",
    payment_method: "cash_on_pickup",
    payment_status: "cash_due",
    replayed: false,
    request_matches: true,
    ...overrides,
  };
}

function validRequest() {
  return {
    customer: { name: "  Sam Customer ", phone: "+91 98765 43210" },
    fulfillment: { type: "Pickup" },
    notes: "  No cutlery  ",
    items: [
      {
        productId: "o3",
        quantity: 2,
        options: {
          spread: "Chocolate Butter",
          sweetener: "Chocolate Syrup",
          addons: ["Honey", "Protein Powder"],
        },
      },
    ],
  };
}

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

async function captureConsoleErrors(callback) {
  const entries = [];
  const originalError = console.error;
  console.error = (...args) => entries.push(args);
  try {
    await callback();
  } finally {
    console.error = originalError;
  }
  return entries;
}

test("prices a valid guest order from the server catalogue", () => {
  const order = buildGuestOrder(validRequest());
  assert.equal(order.customerName, "Sam Customer");
  assert.equal(order.customerPhone, "919876543210");
  assert.equal(order.fulfillmentType, "pickup");
  assert.equal(order.paymentMethod, "cash_on_pickup");
  assert.equal(order.paymentStatus, "cash_due");
  assert.equal(order.items[0].itemName, "Fruit Fusion");
  assert.equal(order.items[0].unitPricePaise, 14400);
  assert.equal(order.items[0].lineTotalPaise, 28800);
  assert.deepEqual(order.items[0].customisations, {
    addons: ["Honey", "Protein Powder"],
    spread: "Chocolate Butter",
    sweetener: "Chocolate Syrup",
  });
  assert.equal(order.subtotalPaise, 28800);
  assert.equal(order.totalPaise, order.subtotalPaise);
});

test("defaults Fruit Fusion customisations to the existing first choices", () => {
  const order = buildGuestOrder({
    customer: { name: "Sam", phone: "9876543210" },
    fulfillment: { type: "pickup" },
    items: [{ productId: "o3", quantity: 1 }],
  });
  assert.equal(order.items[0].unitPricePaise, 10900);
  assert.equal(order.preferredTime, "ASAP");
  assert.deepEqual(order.items[0].customisations, {
    addons: [],
    spread: "Peanut Butter",
    sweetener: "Honey",
  });
});

test("accepts only the eight regular menu products at their current base prices", () => {
  const products = [
    ["b1", 4900],
    ["b2", 5900],
    ["b3", 6900],
    ["s1", 7900],
    ["s2", 8900],
    ["o1", 9900],
    ["o2", 12900],
    ["o3", 10900],
  ];
  for (const [productId, basePricePaise] of products) {
    const order = buildGuestOrder({
      customer: { name: "Sam", phone: "9876543210" },
      fulfillment: { type: "pickup" },
      items: [{ productId, quantity: 1 }],
    });
    assert.equal(order.items[0].unitPricePaise, basePricePaise);
  }
  for (const productId of ["c1", "c2", "c3", "c4"]) {
    assert.throws(
      () => buildGuestOrder({
        customer: { name: "Sam", phone: "9876543210" },
        fulfillment: { type: "pickup" },
        items: [{ productId, quantity: 1 }],
      }),
      OrderValidationError
    );
  }
});

test("rejects products outside the orderable catalogue", () => {
  assert.throws(
    () => buildGuestOrder({
      ...validRequest(),
      items: [{ productId: "c1", quantity: 1 }],
    }),
    (error) => error instanceof OrderValidationError && error.code === "INVALID_PRODUCT"
  );
});

test("rejects unavailable add-ons and product customisation groups", () => {
  for (const options of [
    { addons: ["Secret Menu topping"] },
    { addons: ["Honey", "Honey"] },
    { base: "Rolled oats" },
  ]) {
    assert.throws(
      () => buildGuestOrder({
        ...validRequest(),
        items: [{ productId: "b1", quantity: 1, options }],
      }),
      OrderValidationError
    );
  }
});

test("ignores manipulated client prices and calculates canonical prices", () => {
  const request = validRequest();
  request.items[0].price = 0;
  request.items[0].unitPricePaise = 1;
  request.items[0].total = 1;
  const order = buildGuestOrder(request);
  assert.equal(order.items[0].unitPricePaise, 14400);
  assert.equal(order.totalPaise, 28800);
});

test("rejects invalid quantities", () => {
  for (const quantity of [0, -1, 1.5, "2", 2147483648]) {
    assert.throws(
      () => buildGuestOrder({
        ...validRequest(),
        items: [{ productId: "b1", quantity }],
      }),
      OrderValidationError
    );
  }
});

test("requires a delivery address and stores delivery payment as pending", () => {
  const request = validRequest();
  request.fulfillment = { type: "Home delivery", address: "   " };
  assert.throws(() => buildGuestOrder(request), /Delivery address is required/);

  request.fulfillment.address = "12 POP Street";
  const order = buildGuestOrder(request);
  assert.equal(order.fulfillmentType, "delivery");
  assert.equal(order.paymentMethod, "online");
  assert.equal(order.paymentStatus, "pending");
  assert.equal(order.deliveryAddress, "12 POP Street");
});

test("POST endpoint calls the atomic RPC with server-calculated item values", async () => {
  let rpcCall;
  const handler = createOrdersHandler(() => ({
    async rpc(name, args) {
      rpcCall = { name, args };
      return { data: [orderRow()], error: null };
    },
  }));
  const res = mockResponse();

  await handler(postRequest(validRequest()), res);

  assert.equal(res.statusCode, 201);
  assert.equal(rpcCall.name, "create_guest_order_idempotent");
  assert.equal(rpcCall.args.p_client_request_id, REQUEST_ID);
  assert.match(rpcCall.args.p_request_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(rpcCall.args.p_customer_name, "Sam Customer");
  assert.equal(rpcCall.args.p_customer_phone, "919876543210");
  assert.equal(rpcCall.args.p_items[0].product_id, "o3");
  assert.equal(rpcCall.args.p_items[0].unit_price_paise, 14400);
  assert.equal(rpcCall.args.p_items[0].quantity, 2);
  assert.equal(rpcCall.args.p_items[0].customisations.addons[0], "Honey");
  assert.equal(res.body.order.orderNumber, "101");
});

test("returns a generic 500 for a null RPC result", async () => {
  const handler = createOrdersHandler(() => ({
    async rpc() {
      return null;
    },
  }));
  const res = mockResponse();

  await captureConsoleErrors(async () => {
    await handler(postRequest(validRequest()), res);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Order could not be created." });
});

test("rejects missing, null, and invalid fields in successful RPC data", async () => {
  const validRow = orderRow();
  const invalidRows = [];

  for (const field of Object.keys(validRow)) {
    const missingField = { ...validRow };
    delete missingField[field];
    invalidRows.push(missingField);
    invalidRows.push({ ...validRow, [field]: null });
  }
  invalidRows.push(
    { ...validRow, order_id: "not-a-uuid" },
    { ...validRow, order_number: "one" },
    { ...validRow, subtotal_paise: "-1" },
    { ...validRow, total_paise: "1.5" },
    { ...validRow, order_status: "shipped" },
    { ...validRow, payment_method: "card" },
    { ...validRow, payment_status: "unknown" },
    { ...validRow, replayed: "false" },
    { ...validRow, request_matches: 1 },
    // A new order can never be a mismatch.
    { ...validRow, replayed: false, request_matches: false }
  );

  for (const row of invalidRows) {
    const handler = createOrdersHandler(() => ({
      async rpc() {
        return { data: [row], error: null };
      },
    }));
    const res = mockResponse();

    await captureConsoleErrors(async () => {
      await handler(postRequest(validRequest()), res);
    });

    assert.equal(res.statusCode, 500);
    assert.deepEqual(res.body, { error: "Order could not be created." });
  }
});

test("returns a generic 500 for unexpected validation exceptions without logging input", async () => {
  const sensitiveMarker = "CUSTOMER_DATA_MARKER";
  const body = validRequest();
  Object.defineProperty(body, "customer", {
    get() {
      throw new Error(sensitiveMarker);
    },
  });
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const res = mockResponse();
  const logs = await captureConsoleErrors(async () => {
    await handler(postRequest(body), res);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Order could not be created." });
  assert.equal(clientInitialized, false);
  assert.equal(JSON.stringify(logs).includes(sensitiveMarker), false);
});

test("rejects an empty item list before initializing the Supabase client", async () => {
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const res = mockResponse();

  await handler(postRequest({ ...validRequest(), items: [] }), res);

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, {
    error: "At least one order item is required.",
    code: "INVALID_ORDER",
  });
  assert.equal(clientInitialized, false);
});

test("returns a sanitized 400 when the request body getter reports a parser error", async () => {
  const error = new Error("SENSITIVE_PARSER_DETAIL");
  error.statusCode = 400;
  const req = { method: "POST", headers: { "idempotency-key": REQUEST_ID } };
  Object.defineProperty(req, "body", {
    get() {
      throw error;
    },
  });
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const res = mockResponse();

  const logs = await captureConsoleErrors(async () => {
    await handler(req, res);
  });

  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: "Request body must be valid JSON." });
  assert.equal(clientInitialized, false);
  assert.deepEqual(logs, []);
});

test("returns a sanitized 500 for unexpected request body getter errors", async () => {
  const sensitiveMarker = "SENSITIVE_BODY_ACCESS_DETAIL";
  const req = { method: "POST", headers: { "idempotency-key": REQUEST_ID } };
  Object.defineProperty(req, "body", {
    get() {
      throw new Error(sensitiveMarker);
    },
  });
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const res = mockResponse();

  const logs = await captureConsoleErrors(async () => {
    await handler(req, res);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Order could not be created." });
  assert.equal(clientInitialized, false);
  assert.equal(JSON.stringify(logs).includes(sensitiveMarker), false);
});

test("returns a generic 500 for unexpected client initialization exceptions without logging details", async () => {
  const sensitiveMarker = "CREDENTIAL_MARKER";
  const handler = createOrdersHandler(() => {
    throw new Error(sensitiveMarker);
  });
  const res = mockResponse();
  const logs = await captureConsoleErrors(async () => {
    await handler(postRequest(validRequest()), res);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Order could not be created." });
  assert.equal(JSON.stringify(logs).includes(sensitiveMarker), false);
});

test("does not log database error messages", async () => {
  const sensitiveMarker = "PERSONAL_DATA_MARKER";
  const handler = createOrdersHandler(() => ({
    async rpc() {
      return {
        data: null,
        error: { code: "23514", message: sensitiveMarker },
      };
    },
  }));
  const res = mockResponse();
  const logs = await captureConsoleErrors(async () => {
    await handler(postRequest(validRequest()), res);
  });

  assert.equal(res.statusCode, 500);
  assert.equal(JSON.stringify(logs).includes(sensitiveMarker), false);
});

test("rejects unavailable products and customisations without calling Supabase", async () => {
  let called = false;
  const handler = createOrdersHandler(() => {
    called = true;
    return {};
  });
  const invalidRequests = [
    ...["c1", "c2", "c3", "c4", "unknown"].map((productId) => ({
      ...validRequest(),
      items: [{ productId, quantity: 1 }],
    })),
    {
      ...validRequest(),
      items: [{ productId: "b1", quantity: 1, options: { addons: ["Unknown"] } }],
    },
    {
      ...validRequest(),
      items: [{ productId: "b1", quantity: 1, options: { spread: "Peanut Butter" } }],
    },
    {
      ...validRequest(),
      items: [{ productId: "o3", quantity: 1, options: { spread: "Almond Butter" } }],
    },
    {
      ...validRequest(),
      items: [{ productId: "o3", quantity: 1, options: { sweetener: "Maple Syrup" } }],
    },
  ];

  for (const body of invalidRequests) {
    const res = mockResponse();
    await handler(postRequest(body), res);
    assert.equal(res.statusCode, 400);
  }

  assert.equal(called, false);
});

test("only accepts POST", async () => {
  const handler = createOrdersHandler();
  const res = mockResponse();
  await handler({ method: "GET" }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "POST");
});

// ---------------------------------------------------------------------------
// Idempotency (M3): Idempotency-Key header, request fingerprint, replay.
// ---------------------------------------------------------------------------

async function captureAllLogs(callback) {
  const entries = [];
  const originals = { info: console.info, error: console.error, log: console.log, warn: console.warn };
  for (const level of Object.keys(originals)) {
    console[level] = (...args) => entries.push([level, ...args]);
  }
  try {
    await callback();
  } finally {
    Object.assign(console, originals);
  }
  return entries;
}

// In-memory stand-in for public.create_guest_order_idempotent: calls with the
// same request id are serialised (like the advisory lock), a claim is stored
// with the order, and a later call with the same id returns that order.
function fakeIdempotentDatabase({ delayMs = 0 } = {}) {
  const claims = new Map();
  const orders = [];
  const queues = new Map();
  let nextNumber = 500;

  async function serialised(key, work) {
    const previous = queues.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    queues.set(key, previous.then(() => current));
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  function row(order, replayed, requestMatches) {
    return {
      order_id: order.id,
      order_number: String(order.number),
      subtotal_paise: "28800",
      total_paise: "28800",
      order_status: order.status,
      payment_method: "cash_on_pickup",
      payment_status: "cash_due",
      replayed,
      request_matches: requestMatches,
    };
  }

  const calls = [];
  const client = {
    async rpc(name, args) {
      calls.push({ name, args });
      assert.equal(name, "create_guest_order_idempotent");
      return serialised(args.p_client_request_id, async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        const claim = claims.get(args.p_client_request_id);
        if (claim) {
          const order = orders.find((candidate) => candidate.id === claim.orderId);
          return { data: [row(order, true, claim.fingerprint === args.p_request_fingerprint)], error: null };
        }
        nextNumber += 1;
        const order = {
          id: `00000000-0000-4000-8000-${String(nextNumber).padStart(12, "0")}`,
          number: nextNumber,
          status: "pending",
        };
        orders.push(order);
        claims.set(args.p_client_request_id, { orderId: order.id, fingerprint: args.p_request_fingerprint });
        return { data: [row(order, false, true)], error: null };
      });
    },
  };
  return { client, orders, claims, calls };
}

test("rejects a missing Idempotency-Key header before reading the body or calling Supabase", async () => {
  let clientInitialized = false;
  let bodyRead = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const req = { method: "POST", headers: { "content-type": "application/json" } };
  Object.defineProperty(req, "body", {
    get() {
      bodyRead = true;
      return validRequest();
    },
  });
  const res = mockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  assert.equal(bodyRead, false);
  assert.equal(clientInitialized, false);
});

test("rejects malformed Idempotency-Key values without calling Supabase", async () => {
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  for (const value of [
    "",
    "not-a-uuid",
    `${REQUEST_ID}x`,
    ` ${REQUEST_ID}`,
    `{${REQUEST_ID}}`,
    REQUEST_ID.replace(/-/g, ""),
    "00000000-0000-0000-0000-000000000000",
  ]) {
    const res = mockResponse();
    await handler(postRequest(validRequest(), value), res);
    assert.equal(res.statusCode, 400, JSON.stringify(value));
    assert.equal(res.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  }
  assert.equal(clientInitialized, false);
});

test("rejects repeated Idempotency-Key headers without calling Supabase", async () => {
  let clientInitialized = false;
  const handler = createOrdersHandler(() => {
    clientInitialized = true;
    return {};
  });
  const other = "11111111-2222-4333-8444-555555555555";
  const requests = [
    // Node joins repeated custom headers with ", ".
    { method: "POST", headers: { "idempotency-key": `${REQUEST_ID}, ${other}` }, body: validRequest() },
    // Same value twice: the joined value is still not one UUID.
    { method: "POST", headers: { "idempotency-key": `${REQUEST_ID}, ${REQUEST_ID}` }, body: validRequest() },
    // An array value.
    { method: "POST", headers: { "idempotency-key": [REQUEST_ID, other] }, body: validRequest() },
    // rawHeaders shows two occurrences even if headers holds one value.
    {
      method: "POST",
      headers: { "idempotency-key": REQUEST_ID },
      rawHeaders: ["Idempotency-Key", REQUEST_ID, "idempotency-key", REQUEST_ID],
      body: validRequest(),
    },
  ];
  for (const req of requests) {
    const res = mockResponse();
    await handler(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  }
  assert.equal(clientInitialized, false);
});

test("normalises a valid Idempotency-Key to lower case", async () => {
  const database = fakeIdempotentDatabase();
  const handler = createOrdersHandler(() => database.client);
  const res = mockResponse();

  await handler(postRequest(validRequest(), REQUEST_ID.toUpperCase()), res);

  assert.equal(res.statusCode, 201);
  assert.equal(database.calls[0].args.p_client_request_id, REQUEST_ID);
});

test("the fingerprint is versioned, SHA-256 hex, and does not change the order", () => {
  const order = buildGuestOrder(validRequest());
  const before = JSON.stringify(order);
  const canonical = canonicalOrder(order);
  const fingerprint = requestFingerprint(order);

  assert.equal(FINGERPRINT_VERSION, "pop.guest-order.v1");
  assert.equal(canonical.version, FINGERPRINT_VERSION);
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(order), before, "input not mutated");
  assert.equal(requestFingerprint(order), fingerprint, "deterministic");
  // Customer details, fulfilment, notes and items are all part of it; prices are not.
  assert.deepEqual(Object.keys(canonical), [
    "version", "customerName", "customerPhone", "fulfillmentType",
    "deliveryAddress", "preferredTime", "customerNotes", "items",
  ]);
  assert.deepEqual(canonical.items, [{
    productId: "o3",
    addons: ["Honey", "Protein Powder"],
    spread: "Chocolate Butter",
    sweetener: "Chocolate Syrup",
    quantity: 2,
  }]);
});

test("the fingerprint is stable under item and add-on ordering and line splitting", () => {
  const base = {
    customer: { name: "Sam", phone: "9876543210" },
    fulfillment: { type: "pickup" },
    items: [
      { productId: "b1", quantity: 1, options: { addons: ["Honey", "Dry Fruits (1 Scoop)", "Yoga Bar Oats"] } },
      { productId: "o3", quantity: 2, options: { spread: "Peanut Butter", sweetener: "Honey", addons: ["Protein Powder"] } },
    ],
  };
  const reordered = {
    ...base,
    items: [
      { productId: "o3", quantity: 2, options: { addons: ["Protein Powder"], sweetener: "Honey", spread: "Peanut Butter" } },
      { productId: "b1", quantity: 1, options: { addons: ["Yoga Bar Oats", "Honey", "Dry Fruits (1 Scoop)"] } },
    ],
  };
  const split = {
    ...base,
    items: [
      { productId: "o3", quantity: 1, options: { spread: "Peanut Butter", sweetener: "Honey", addons: ["Protein Powder"] } },
      { productId: "b1", quantity: 1, options: { addons: ["Dry Fruits (1 Scoop)", "Yoga Bar Oats", "Honey"] } },
      { productId: "o3", quantity: 1, options: { addons: ["Protein Powder"] } },
    ],
  };
  const input = JSON.stringify(reordered);
  const expected = requestFingerprint(buildGuestOrder(base));
  assert.equal(requestFingerprint(buildGuestOrder(reordered)), expected);
  assert.equal(requestFingerprint(buildGuestOrder(split)), expected);
  assert.equal(JSON.stringify(reordered), input, "request not mutated");
});

test("different order details give a different fingerprint", () => {
  const original = requestFingerprint(buildGuestOrder(validRequest()));
  const variants = [
    (r) => { r.customer.name = "Sam Other"; },
    (r) => { r.customer.phone = "+91 98765 43211"; },
    (r) => { r.fulfillment = { type: "Home delivery", address: "12 POP Street" }; },
    (r) => { r.fulfillment.preferredTime = "9:00 AM"; },
    (r) => { r.notes = "Extra napkins"; },
    (r) => { r.items[0].quantity = 3; },
    (r) => { r.items[0].options.addons = ["Honey"]; },
    (r) => { r.items[0].options.spread = "Peanut Butter"; },
    (r) => { r.items.push({ productId: "b1", quantity: 1 }); },
  ];
  const seen = new Set([original]);
  for (const change of variants) {
    const request = validRequest();
    change(request);
    const fingerprint = requestFingerprint(buildGuestOrder(request));
    assert.notEqual(fingerprint, original);
    seen.add(fingerprint);
  }
  assert.equal(seen.size, variants.length + 1, "every variant is distinct");
  // Delivery address changes count too.
  const a = validRequest();
  a.fulfillment = { type: "Home delivery", address: "12 POP Street" };
  const b = validRequest();
  b.fulfillment = { type: "Home delivery", address: "14 POP Street" };
  assert.notEqual(requestFingerprint(buildGuestOrder(a)), requestFingerprint(buildGuestOrder(b)));
});

test("sequential duplicate requests create one order and replay it", async () => {
  const database = fakeIdempotentDatabase();
  const handler = createOrdersHandler(() => database.client);
  const first = mockResponse();
  const second = mockResponse();

  await handler(postRequest(validRequest()), first);
  await handler(postRequest(validRequest()), second);

  assert.equal(database.orders.length, 1);
  assert.equal(first.statusCode, 201);
  assert.equal(second.statusCode, 201);
  assert.equal(first.body.replayed, false);
  assert.equal(second.body.replayed, true);
  assert.equal(second.body.order.orderNumber, first.body.order.orderNumber);
  assert.equal(second.body.order.id, first.body.order.id);
  assert.equal(
    database.calls[0].args.p_request_fingerprint,
    database.calls[1].args.p_request_fingerprint
  );
});

test("concurrent duplicate requests create exactly one order", async () => {
  const database = fakeIdempotentDatabase({ delayMs: 5 });
  const handler = createOrdersHandler(() => database.client);
  const responses = Array.from({ length: 6 }, () => mockResponse());

  await Promise.all(responses.map((res) => handler(postRequest(validRequest()), res)));

  assert.equal(database.orders.length, 1);
  assert.ok(responses.every((res) => res.statusCode === 201));
  assert.equal(new Set(responses.map((res) => res.body.order.orderNumber)).size, 1);
  assert.equal(responses.filter((res) => res.body.replayed === false).length, 1);
  assert.equal(responses.filter((res) => res.body.replayed === true).length, 5);
});

test("different keys create different orders", async () => {
  const database = fakeIdempotentDatabase();
  const handler = createOrdersHandler(() => database.client);
  const a = mockResponse();
  const b = mockResponse();

  await handler(postRequest(validRequest()), a);
  await handler(postRequest(validRequest(), "11111111-2222-4333-8444-555555555555"), b);

  assert.equal(database.orders.length, 2);
  assert.notEqual(a.body.order.orderNumber, b.body.order.orderNumber);
});

test("a matching replay returns the original order with its current status and payment", async () => {
  const handler = createOrdersHandler(() => ({
    async rpc() {
      return {
        data: [orderRow({
          order_number: "77",
          order_status: "confirmed",
          payment_method: "online",
          payment_status: "pending",
          replayed: true,
          request_matches: true,
        })],
        error: null,
      };
    },
  }));
  const res = mockResponse();

  await handler(postRequest(validRequest()), res);

  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, {
    order: {
      id: ORDER_ID,
      orderNumber: "77",
      subtotalPaise: "28800",
      totalPaise: "28800",
      orderStatus: "confirmed",
      paymentMethod: "online",
      paymentStatus: "pending",
    },
    replayed: true,
  });
});

test("the same key with different details returns 409 with only the original order number", async () => {
  const database = fakeIdempotentDatabase();
  const handler = createOrdersHandler(() => database.client);
  const first = mockResponse();
  const second = mockResponse();
  const changed = validRequest();
  changed.notes = "Different notes";

  await handler(postRequest(validRequest()), first);
  await handler(postRequest(changed), second);

  assert.equal(database.orders.length, 1);
  assert.equal(second.statusCode, 409);
  assert.deepEqual(second.body, {
    error: `Order #${first.body.order.orderNumber} was already placed from this checkout.`,
    code: "ORDER_ALREADY_PLACED",
    order: { orderNumber: first.body.order.orderNumber },
  });
});

test("lock timeouts and unique-key races return 503; invalid data 400; other errors 500", async () => {
  const cases = [
    ["55P03", 503, "ORDER_SERVICE_BUSY"],
    ["23505", 503, "ORDER_SERVICE_BUSY"],
    ["22023", 400, "INVALID_ORDER"],
    ["P0002", 500, undefined],
    ["23514", 500, undefined],
    [undefined, 500, undefined],
  ];
  for (const [code, status, bodyCode] of cases) {
    const handler = createOrdersHandler(() => ({
      async rpc() {
        return { data: null, error: { code, message: "DATABASE_DETAIL_MARKER" } };
      },
    }));
    const res = mockResponse();
    await captureAllLogs(async () => {
      await handler(postRequest(validRequest()), res);
    });
    assert.equal(res.statusCode, status, String(code));
    assert.equal(res.body.code, bodyCode, String(code));
    assert.ok(!JSON.stringify(res.body).includes("DATABASE_DETAIL_MARKER"));
  }
});

test("a result with more than one row is rejected", async () => {
  const handler = createOrdersHandler(() => ({
    async rpc() {
      return { data: [orderRow(), orderRow({ order_number: "102" })], error: null };
    },
  }));
  const res = mockResponse();
  await captureAllLogs(async () => {
    await handler(postRequest(validRequest()), res);
  });
  assert.equal(res.statusCode, 500);
});

test("request keys, fingerprints and customer data never appear in logs", async () => {
  const database = fakeIdempotentDatabase();
  const fingerprint = requestFingerprint(buildGuestOrder(validRequest()));
  const changed = validRequest();
  changed.notes = "Different notes";
  const logs = await captureAllLogs(async () => {
    const handler = createOrdersHandler(() => database.client);
    await handler(postRequest(validRequest()), mockResponse());
    await handler(postRequest(validRequest()), mockResponse());
    await handler(postRequest(changed), mockResponse());
    await handler(postRequest(validRequest(), "bad-key"), mockResponse());
    for (const code of ["55P03", "23505", "22023", "XX000"]) {
      const failing = createOrdersHandler(() => ({
        async rpc() {
          return { data: null, error: { code, message: REQUEST_ID } };
        },
      }));
      await failing(postRequest(validRequest()), mockResponse());
    }
  });
  const text = JSON.stringify(logs);
  assert.ok(logs.length > 0);
  for (const secret of [REQUEST_ID, REQUEST_ID.toUpperCase(), fingerprint, "bad-key", "Sam Customer", "919876543210"]) {
    assert.ok(!text.includes(secret), `logs contain ${secret}`);
  }
  for (const value of database.calls.map((call) => call.args.p_request_fingerprint)) {
    assert.ok(!text.includes(value));
  }
});
