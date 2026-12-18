const test = require("node:test");
const assert = require("node:assert/strict");
const { createOrdersHandler } = require("../api/orders");
const {
  OrderValidationError,
  buildGuestOrder,
} = require("../lib/order-catalog");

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
      return {
        data: [{
          order_id: "00000000-0000-4000-8000-000000000001",
          order_number: "101",
          subtotal_paise: "28800",
          total_paise: "28800",
        }],
        error: null,
      };
    },
  }));
  const res = mockResponse();

  await handler({ method: "POST", body: validRequest() }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(rpcCall.name, "create_guest_order");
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
    await handler({ method: "POST", body: validRequest() }, res);
  });

  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "Order could not be created." });
});

test("rejects missing, null, and invalid fields in successful RPC data", async () => {
  const validRow = {
    order_id: "00000000-0000-4000-8000-000000000001",
    order_number: "101",
    subtotal_paise: "28800",
    total_paise: "28800",
  };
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
    { ...validRow, total_paise: "1.5" }
  );

  for (const row of invalidRows) {
    const handler = createOrdersHandler(() => ({
      async rpc() {
        return { data: [row], error: null };
      },
    }));
    const res = mockResponse();

    await captureConsoleErrors(async () => {
      await handler({ method: "POST", body: validRequest() }, res);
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
    await handler({ method: "POST", body }, res);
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

  await handler({
    method: "POST",
    body: { ...validRequest(), items: [] },
  }, res);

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
  const req = { method: "POST" };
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
  const req = { method: "POST" };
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
    await handler({ method: "POST", body: validRequest() }, res);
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
    await handler({ method: "POST", body: validRequest() }, res);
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
    await handler({ method: "POST", body }, res);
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
