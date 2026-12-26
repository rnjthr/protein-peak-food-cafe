// The online checkout must never create a second order by retrying, refreshing
// or double-clicking. This runs the real checkout code from index.html in a
// sandbox with the browser parts stubbed out: sessionStorage, fetch, crypto,
// confirm and the page elements.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const STORAGE_KEY = "pop.checkoutAttempt.v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TWO_HOURS = 2 * 60 * 60 * 1000;

// From setCheckoutMessage up to (not including) placeOrderOnWhatsApp: the
// message helpers, checkoutDetails, the attempt helpers and placeOrder.
function extractCheckoutCode() {
  const start = html.indexOf("function setCheckoutMessage(");
  const end = html.indexOf("function placeOrderOnWhatsApp(){");
  assert.ok(start >= 0 && end > start, "checkout code found");
  return html.slice(start, end);
}
const CODE = extractCheckoutCode();

const CUSTOMER = {
  name: "Test Customer",
  phone: "9876543210",
  address: "12 Test Street",
  notes: "Ring the bell",
};

const CART_A = [
  {
    k: "o3|spread:Peanut Butter|sweetener:Honey|addons:Honey|addons:Protein Powder",
    productId: "o3",
    n: "Fruit Fusion",
    q: 2,
    p: 144,
    options: [
      { group: "spread", name: "Peanut Butter", price: 0 },
      { group: "sweetener", name: "Honey", price: 0 },
      { group: "addons", name: "Honey", price: 15 },
      { group: "addons", name: "Protein Powder", price: 20 },
    ],
  },
  { k: "b1|", productId: "b1", n: "Chickpea Delight", q: 1, p: 49, options: [] },
];
// The same items, built in a different order with add-ons picked differently.
const CART_A_REBUILT = [
  { k: "b1|", productId: "b1", n: "Chickpea Delight", q: 1, p: 49, options: [] },
  {
    k: "o3|spread:Peanut Butter|sweetener:Honey|addons:Protein Powder|addons:Honey",
    productId: "o3",
    n: "Fruit Fusion",
    q: 2,
    p: 144,
    options: [
      { group: "spread", name: "Peanut Butter", price: 0 },
      { group: "sweetener", name: "Honey", price: 0 },
      { group: "addons", name: "Protein Powder", price: 20 },
      { group: "addons", name: "Honey", price: 15 },
    ],
  },
];
const CART_B = [{ k: "s1|", productId: "s1", n: "Energy Bite Sandwich", q: 1, p: 79, options: [] }];

function createStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

const created = (number, replayed = false) => response(201, {
  order: { id: "00000000-0000-4000-8000-000000000001", orderNumber: String(number), orderStatus: "pending" },
  replayed,
});

// One page load. Pass the same storage to simulate a refresh of the same tab.
function openPage({ storage = createStorage(), storageUnavailable = false, randomUUID = true, now } = {}) {
  let uuidCounter = 0;
  const requests = [];
  const confirms = [];
  const timers = [];
  let confirmAnswer = true;
  let respond = () => created(100);
  const elements = {
    err: { textContent: "", success: false, classList: { toggle(name, on) { elements.err.success = !!on; } } },
    apiOrderButton: { disabled: false, textContent: "Place order" },
    whatsappOrderButton: { disabled: false },
    cn: { value: CUSTOMER.name },
    cph: { value: CUSTOMER.phone },
    ot: { value: "Pickup" },
    ca: { value: "" },
    ct: { value: "8:30 AM" },
    cnote: { value: CUSTOMER.notes },
  };
  const window = {
    crypto: {
      getRandomValues(bytes) {
        for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 37 + uuidCounter * 11 + 5) & 255;
        uuidCounter += 1;
        return bytes;
      },
    },
    confirm(message) {
      confirms.push(message);
      return confirmAnswer;
    },
  };
  if (randomUUID) {
    window.crypto.randomUUID = () => {
      uuidCounter += 1;
      return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, "0")}`;
    };
  }
  if (storageUnavailable) {
    Object.defineProperty(window, "sessionStorage", {
      get() { throw new Error("SecurityError: storage is disabled"); },
    });
  } else {
    window.sessionStorage = storage;
  }
  const sandbox = {
    window,
    $: (id) => elements[id],
    upCart: () => {},
    AbortController,
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout: () => {},
    fetch: (url, init) => {
      requests.push({ url, init, headers: { ...init.headers }, body: JSON.parse(init.body) });
      return Promise.resolve().then(() => respond(url, init));
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`let cart=[],checkoutSubmitting=false,checkoutUncertain=false;\n${CODE}`, sandbox);
  if (now !== undefined) vm.runInContext(`Date.now=()=>${now};`, sandbox);
  vm.runInContext("restoreCheckoutAttempt();", sandbox);

  const page = {
    storage,
    requests,
    confirms,
    timers,
    elements,
    setCart(items) {
      sandbox.__cart = items;
      vm.runInContext("cart=JSON.parse(JSON.stringify(__cart));", sandbox);
    },
    cart: () => vm.runInContext("cart", sandbox),
    uncertain: () => vm.runInContext("checkoutUncertain", sandbox),
    setNow: (ms) => vm.runInContext(`Date.now=()=>${ms};`, sandbox),
    respondWith(fn) { respond = fn; },
    answerConfirm(answer) { confirmAnswer = answer; },
    placeOrder: () => vm.runInContext("placeOrder()", sandbox),
    message: () => elements.err.textContent,
    lastKey: () => requests.at(-1).headers["Idempotency-Key"],
    stored: () => {
      const raw = storage.getItem(STORAGE_KEY);
      return raw === null ? null : JSON.parse(raw);
    },
  };
  return page;
}

async function placeWith(page, respond) {
  page.respondWith(respond);
  await page.placeOrder();
}

const timeout = () => new Promise(() => {}); // never answers; the page's timer aborts it

async function placeAndTimeOut(page) {
  page.respondWith((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("AbortError")));
  }));
  const pending = page.placeOrder();
  await Promise.resolve();
  assert.equal(page.timers.length > 0, true, "timeout armed");
  page.timers.at(-1)();
  await pending;
}

// ---------------------------------------------------------------------------

test("every order request carries an Idempotency-Key UUID, recorded as sending before the request", async () => {
  const page = openPage();
  page.setCart(CART_A);
  let storedDuringRequest;
  await placeWith(page, () => {
    storedDuringRequest = page.stored();
    return created(41);
  });

  assert.equal(page.requests.length, 1);
  const key = page.lastKey();
  assert.match(key, UUID);
  assert.equal(page.requests[0].url, "/api/orders");
  assert.equal(page.requests[0].headers["Content-Type"], "application/json");
  assert.equal(storedDuringRequest.state, "sending");
  assert.equal(storedDuringRequest.requestId, key);
});

test("a successful order marks the attempt done and clears the cart", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => created(42));

  const stored = page.stored();
  assert.equal(stored.state, "done");
  assert.equal(stored.orderNumber, "42");
  assert.equal(stored.requestId, page.lastKey());
  assert.equal(page.cart().length, 0, "cart cleared");
  assert.equal(page.message(), "Order #42 placed successfully.");
  assert.equal(page.elements.err.success, true);
});

test("a timeout, a network error, a 5xx, a 503 or a malformed success keeps the same key", async () => {
  const failures = [
    ["timeout", (page) => placeAndTimeOut(page)],
    ["network", (page) => placeWith(page, () => Promise.reject(new TypeError("Failed to fetch")))],
    ["500", (page) => placeWith(page, () => response(500, { error: "Order could not be created." }))],
    ["503", (page) => placeWith(page, () => response(503, { error: "busy", code: "ORDER_SERVICE_BUSY" }))],
    ["502 html", (page) => placeWith(page, () => response(502, new SyntaxError("Unexpected token <")))],
    ["201 without number", (page) => placeWith(page, () => response(201, { order: {} }))],
    ["201 unreadable", (page) => placeWith(page, () => response(201, new SyntaxError("bad json")))],
  ];
  for (const [name, fail] of failures) {
    const page = openPage();
    page.setCart(CART_A);
    await fail(page);
    const firstKey = page.lastKey();
    assert.equal(page.stored().state, "uncertain", name);
    assert.equal(page.stored().requestId, firstKey, name);
    assert.equal(page.uncertain(), true, name);
    assert.equal(page.cart().length, 2, `${name}: cart unchanged`);
    assert.match(page.message(), /will not be ordered twice/, name);

    await placeWith(page, () => created(43, true));
    assert.equal(page.lastKey(), firstKey, `${name}: retry reuses the key`);
    assert.equal(page.confirms.length, 0, `${name}: no confirmation for a same-cart retry`);
    assert.equal(page.stored().state, "done", name);
    assert.equal(page.uncertain(), false, `${name}: the retry resolved the uncertainty`);
    assert.match(page.message(), /^Order #43 is confirmed\. It had already been placed, so it was not ordered twice\.$/);
  }
});

test("the same items rebuilt in another order still reuse the key", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(500, {}));
  const firstKey = page.lastKey();
  page.setCart(CART_A_REBUILT);
  await placeWith(page, () => created(44, true));
  assert.equal(page.lastKey(), firstKey);
  assert.equal(page.confirms.length, 0);
});

test("editing customer details after an uncertain attempt does not create another key", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(503, {}));
  const firstKey = page.lastKey();
  page.elements.cn.value = "Another Name";
  page.elements.cnote.value = "Changed notes";
  page.elements.ct.value = "9:00 AM";
  await placeWith(page, () => created(45, true));
  assert.equal(page.lastKey(), firstKey);
  assert.equal(page.confirms.length, 0);
  assert.equal(page.requests[1].body.customer.name, "Another Name", "the server sees the new details");
});

test("refresh after an uncertain attempt restores it, and a same-cart retry uses the original key", async () => {
  const storage = createStorage();
  const first = openPage({ storage });
  first.setCart(CART_A);
  await placeAndTimeOut(first);
  const originalKey = first.lastKey();

  const refreshed = openPage({ storage }); // cart is empty after a refresh
  assert.equal(refreshed.uncertain(), true);
  assert.match(refreshed.message(), /may already have been placed/);
  assert.match(refreshed.message(), /will not be ordered twice/);
  assert.equal(refreshed.stored().requestId, originalKey);

  refreshed.setCart(CART_A_REBUILT);
  await placeWith(refreshed, () => created(46, true));
  assert.equal(refreshed.lastKey(), originalKey);
  assert.equal(refreshed.confirms.length, 0);
  assert.equal(refreshed.stored().state, "done");
  assert.equal(refreshed.uncertain(), false);
});

test("refresh while a request is still sending restores it as uncertain with the same key", async () => {
  const storage = createStorage();
  const first = openPage({ storage });
  first.setCart(CART_A);
  first.respondWith(timeout);
  first.placeOrder(); // the tab is refreshed before any answer
  await Promise.resolve();
  const originalKey = first.lastKey();
  assert.equal(JSON.parse(storage.getItem(STORAGE_KEY)).state, "sending");

  const refreshed = openPage({ storage });
  assert.equal(refreshed.stored().state, "uncertain");
  assert.equal(refreshed.uncertain(), true);
  refreshed.setCart(CART_A);
  await placeWith(refreshed, () => created(47, true));
  assert.equal(refreshed.lastKey(), originalKey);
});

test("a different cart after an uncertain attempt needs confirmation; cancelling sends nothing", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(500, {}));
  const firstKey = page.lastKey();

  page.setCart(CART_B);
  page.answerConfirm(false);
  await placeWith(page, () => created(48));
  assert.equal(page.requests.length, 1, "nothing sent");
  assert.equal(page.confirms.length, 1);
  assert.match(page.confirms[0], /may already have been placed\. Place these items as a separate new order\?/);
  assert.equal(page.stored().requestId, firstKey, "the uncertain attempt is kept");
  assert.equal(page.stored().state, "uncertain");

  page.answerConfirm(true);
  await placeWith(page, () => created(48));
  assert.equal(page.requests.length, 2);
  assert.notEqual(page.lastKey(), firstKey, "a confirmed separate order gets a new key");
  assert.equal(page.uncertain(), true, "the earlier attempt is still unconfirmed");
  assert.match(page.message(), /Order #48 was confirmed, but an earlier order attempt is still unconfirmed/);
});

test("a 409 keeps the key, records the existing order and needs confirmation for a new order", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(500, {}));
  const firstKey = page.lastKey();
  page.elements.cnote.value = "Different notes";
  await placeWith(page, () => response(409, {
    error: "Order #49 was already placed from this checkout.",
    code: "ORDER_ALREADY_PLACED",
    order: { orderNumber: "49" },
  }));

  assert.equal(page.lastKey(), firstKey);
  assert.deepEqual(
    { state: page.stored().state, requestId: page.stored().requestId, orderNumber: page.stored().orderNumber },
    { state: "exists", requestId: firstKey, orderNumber: "49" }
  );
  assert.match(page.message(), /Order #49 was already placed from this checkout/);
  assert.equal(page.cart().length, 2, "cart unchanged");
  assert.equal(page.uncertain(), false, "the earlier attempt is now known to exist");

  for (const cart of [CART_A, CART_B]) {
    page.answerConfirm(false);
    page.setCart(cart);
    const before = page.requests.length;
    await placeWith(page, () => created(50));
    assert.equal(page.requests.length, before, "cancel sends nothing");
    assert.match(page.confirms.at(-1), /Order #49 was already placed from this checkout\. Place a separate new order\?/);
    assert.equal(page.stored().requestId, firstKey);
  }

  page.answerConfirm(true);
  await placeWith(page, () => created(50));
  assert.notEqual(page.lastKey(), firstKey);
  assert.equal(page.stored().state, "done");
});

test("a 409 without the expected body is treated as uncertain and keeps the key", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(409, { error: "Conflict" }));
  const firstKey = page.lastKey();
  assert.equal(page.stored().state, "uncertain");
  await placeWith(page, () => created(51, true));
  assert.equal(page.lastKey(), firstKey);
});

test("an identical cart soon after a completed order needs confirmation", async () => {
  const start = 1_800_000_000_000;
  const page = openPage({ now: start });
  page.setCart(CART_A);
  await placeWith(page, () => created(52));
  const firstKey = page.lastKey();

  page.setCart(CART_A_REBUILT);
  page.answerConfirm(false);
  await placeWith(page, () => created(53));
  assert.equal(page.requests.length, 1, "cancel sends nothing");
  assert.match(page.confirms.at(-1), /You already placed order #52 with these items\. Place another identical order\?/);

  page.answerConfirm(true);
  await placeWith(page, () => created(53));
  assert.equal(page.requests.length, 2);
  assert.notEqual(page.lastKey(), firstKey);

  // A different cart after a completed order needs no confirmation.
  const confirmsBefore = page.confirms.length;
  page.setCart(CART_B);
  await placeWith(page, () => created(54));
  assert.equal(page.confirms.length, confirmsBefore);
  assert.equal(page.requests.length, 3);

  // After two hours the same cart is a normal new order.
  page.setNow(start + TWO_HOURS + 1);
  page.setCart(CART_B);
  await placeWith(page, () => created(55));
  assert.equal(page.confirms.length, confirmsBefore);
  assert.equal(page.requests.length, 4);
  assert.equal(new Set(page.requests.map((r) => r.headers["Idempotency-Key"])).size, 4);
});

test("a 400 on a new attempt is a definite rejection; the next attempt gets a new key", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(400, { error: "At least one order item is required.", code: "INVALID_ORDER" }));
  const firstKey = page.lastKey();
  assert.equal(page.stored().state, "rejected");
  assert.equal(page.uncertain(), false);
  assert.match(page.message(), /^Order was rejected\. At least one order item is required\. Your cart is unchanged\.$/);

  await placeWith(page, () => created(56));
  assert.notEqual(page.lastKey(), firstKey);
  assert.equal(page.confirms.length, 0);
});

test("a 400 on a retried attempt keeps it open, because the first request may have succeeded", async () => {
  const page = openPage();
  page.setCart(CART_A);
  await placeWith(page, () => response(504, {}));
  const firstKey = page.lastKey();
  await placeWith(page, () => response(400, { error: "Name is too long." }));
  assert.equal(page.stored().state, "uncertain");
  assert.equal(page.stored().requestId, firstKey);
  await placeWith(page, () => created(57, true));
  assert.equal(page.lastKey(), firstKey);
});

test("a double click sends only one request", async () => {
  const page = openPage();
  page.setCart(CART_A);
  let release;
  page.respondWith(() => new Promise((resolve) => { release = () => resolve(created(58)); }));
  const first = page.placeOrder();
  const second = page.placeOrder();
  await Promise.resolve();
  assert.equal(page.requests.length, 1);
  assert.equal(page.elements.apiOrderButton.disabled, true);
  release();
  await Promise.all([first, second]);
  assert.equal(page.requests.length, 1);
  assert.equal(page.elements.apiOrderButton.disabled, false);
});

test("sessionStorage never holds customer details", async () => {
  const storage = createStorage();
  const page = openPage({ storage });
  page.elements.ot.value = "Home delivery";
  page.elements.ca.value = CUSTOMER.address;
  page.setCart(CART_A);
  await placeWith(page, () => response(500, {}));
  await placeWith(page, () => response(409, { code: "ORDER_ALREADY_PLACED", order: { orderNumber: "59" } }));
  page.answerConfirm(true);
  await placeWith(page, () => created(60));

  assert.deepEqual([...storage.data.keys()], [STORAGE_KEY], "one key only");
  const raw = storage.getItem(STORAGE_KEY);
  for (const value of [CUSTOMER.name, CUSTOMER.phone, CUSTOMER.address, CUSTOMER.notes, "8:30 AM"]) {
    assert.ok(!raw.includes(value), `storage contains ${value}`);
  }
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["cartSignature", "orderNumber", "requestId", "state", "updatedAt"]);
});

test("without sessionStorage the key is kept in memory and the customer is told about the limit", async () => {
  const page = openPage({ storageUnavailable: true });
  page.setCart(CART_A);
  await placeWith(page, () => Promise.reject(new TypeError("Failed to fetch")));
  const firstKey = page.lastKey();
  assert.match(page.message(), /This browser is not saving the attempt, so keep this page open: after a refresh, ordering again could create a duplicate\./);
  assert.doesNotMatch(page.message(), /refresh.*safe/i);

  await placeWith(page, () => created(61, true));
  assert.equal(page.lastKey(), firstKey, "same key while the page stays open");

  // A refresh in this browser starts with nothing stored.
  const refreshed = openPage({ storageUnavailable: true });
  assert.equal(refreshed.uncertain(), false);
  assert.equal(refreshed.message(), "");
});

test("if saving to sessionStorage fails, the page falls back to memory without losing the key", async () => {
  const storage = createStorage();
  const page = openPage({ storage });
  storage.setItem = () => { throw new Error("QuotaExceededError"); };
  page.setCart(CART_A);
  await placeWith(page, () => response(500, {}));
  const firstKey = page.lastKey();
  assert.match(page.message(), /not saving the attempt/);
  await placeWith(page, () => created(62, true));
  assert.equal(page.lastKey(), firstKey);
});

test("without crypto.randomUUID a version-4 UUID is made from getRandomValues", async () => {
  const page = openPage({ randomUUID: false });
  page.setCart(CART_A);
  await placeWith(page, () => created(63));
  assert.match(page.lastKey(), UUID);
});

test("a stored record that is not a valid attempt is ignored", async () => {
  for (const raw of [
    "not json",
    JSON.stringify({ requestId: "x", cartSignature: "[]", state: "uncertain", updatedAt: 1 }),
    JSON.stringify({ requestId: "00000000-0000-4000-8000-000000000009", cartSignature: "[]", state: "lost", updatedAt: 1 }),
    JSON.stringify({ requestId: "00000000-0000-4000-8000-000000000009", cartSignature: "[]", state: "done", updatedAt: 1, orderNumber: "<b>" }),
  ]) {
    const storage = createStorage();
    storage.setItem(STORAGE_KEY, raw);
    const page = openPage({ storage });
    assert.equal(page.uncertain(), false);
    page.setCart(CART_A);
    await placeWith(page, () => created(64));
    assert.equal(page.confirms.length, 0);
  }
});

test("after a refresh a recent completed order is shown", async () => {
  const storage = createStorage();
  const first = openPage({ storage });
  first.setCart(CART_A);
  await placeWith(first, () => created(65));
  const refreshed = openPage({ storage });
  assert.equal(refreshed.message(), "Your last order from this tab was #65.");
  assert.equal(refreshed.uncertain(), false);
});

test("the restore runs on page load and the WhatsApp flow is unchanged", () => {
  assert.ok(html.includes("drawMenu();upCart();restoreCheckoutAttempt();"));
  assert.ok(html.includes("headers:{'Content-Type':'application/json','Idempotency-Key':attempt.requestId}"));
  const whatsapp = html.slice(html.indexOf("function placeOrderOnWhatsApp(){"), html.indexOf("function showP("));
  assert.doesNotMatch(whatsapp, /Idempotency|checkoutAttempt|sessionStorage/);
  assert.match(whatsapp, /if\(checkoutUncertain&&!window\.confirm\(/);
});
