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
          order_id: "order-uuid",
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
  assert.equal(rpcCall.args.p_items[0].unit_price_paise, 14400);
  assert.equal(rpcCall.args.p_items[0].quantity, 2);
  assert.equal(rpcCall.args.p_items[0].customisations.addons[0], "Honey");
  assert.equal(res.body.order.orderNumber, "101");
});

test("rejects bad input without calling Supabase", async () => {
  let called = false;
  const handler = createOrdersHandler(() => {
    called = true;
    return {};
  });
  const res = mockResponse();

  await handler({
    method: "POST",
    body: { ...validRequest(), items: [{ productId: "c1", quantity: 1 }] },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(called, false);
});

test("only accepts POST", async () => {
  const handler = createOrdersHandler();
  const res = mockResponse();
  await handler({ method: "GET" }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "POST");
});
