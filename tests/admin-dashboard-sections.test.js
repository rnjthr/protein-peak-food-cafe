// Renders the real dashboard modules in a minimal DOM: section navigation,
// overview contents, recent orders, the order dialog, and the "null" fix.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installFakeDom, visibleText } = require("./support/fake-dom");

const ROOT = path.join(__dirname, "..");
const document = installFakeDom();
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function orderRow(n, fields = {}) {
  return {
    id: id(n),
    order_number: n,
    customer_id: null,
    customer_name: `Customer ${n}`,
    customer_phone: `90000000${String(n).padStart(2, "0")}`,
    fulfillment_type: "pickup",
    delivery_address: null,
    preferred_time: null,
    customer_notes: null,
    subtotal_paise: 14700,
    total_paise: 14700,
    payment_method: "cash_on_pickup",
    payment_status: "cash_due",
    order_status: "pending",
    created_at: "2026-12-19T03:00:00.000Z",
    updated_at: "2026-12-19T03:00:00.000Z",
    items: [{ id: id(500 + n), item_name: "Egg Power Bowl", quantity: 1, unit_price_paise: 14700, customisations: { addons: [] } }],
    ...fields,
  };
}

function fixtures(overrides = {}) {
  return {
    "/api/admin/overview": {
      ok: true,
      date: "2026-12-19",
      timeZone: "Asia/Kolkata",
      asOf: "2026-12-19T12:00:00.000Z",
      today: {
        orderCount: 3,
        statusCounts: { pending: 1, confirmed: 0, preparing: 1, ready: 0, completed: 0, cancelled: 1 },
        orderValuePaise: 48700,
        orderValueComplete: true,
        orderValueNote: "Order value is the total of today's orders that are not cancelled.",
        limitation: null,
      },
      allDates: { statusCounts: { pending: 1, confirmed: 0, preparing: 1, ready: 1, completed: 1, cancelled: 1 } },
    },
    "/api/admin/orders": (params) => {
      const all = Array.from({ length: 7 }, (_, index) => orderRow(7 - index));
      const pageSize = Number(params.pageSize);
      return { ok: true, orders: all.slice(0, pageSize), itemsComplete: true, page: 1, pageSize, total: all.length, totalPages: Math.ceil(all.length / pageSize), filters: {} };
    },
    "/api/admin/customers": {
      ok: true, complete: true, limitation: null,
      grouping: { method: "exact_phone", note: "Grouped by phone." },
      customers: [{ phone: "9000000001", hasPhone: true, name: "Asha", otherNames: [], orderCount: 2, cancelledOrderCount: 0, orderValuePaise: 29400, latestOrderAt: "2026-12-19T03:00:00.000Z", firstOrderAt: "2026-12-18T03:00:00.000Z", linkedAccount: false, recentOrders: [{ id: id(2), order_number: 2, order_status: "pending", total_paise: 14700, created_at: "2026-12-19T03:00:00.000Z" }], moreOrderCount: 0 }],
      page: 1, pageSize: 20, total: 1, totalPages: 1,
    },
    "/api/admin/payments": {
      ok: true, razorpayIntegrated: false, note: "",
      payments: [{ order_id: id(1), order_number: 1, customer_name: "Asha", fulfillment_type: "pickup", order_status: "completed", created_at: "2026-12-18T03:00:00.000Z", orderPayment: { method: "cash_on_pickup", status: "cash_due", amount_paise: 14700 }, paymentRecords: [] }],
      paymentRecordsComplete: true, filters: {}, page: 1, pageSize: 20, total: 1, totalPages: 1,
    },
    [`/api/admin/orders/${id(2)}`]: { ok: true, order: { ...orderRow(2), paymentRecords: [], paymentRecordsComplete: true, itemsComplete: true } },
    ...overrides,
  };
}

function fakeApi(responses = fixtures()) {
  const calls = [];
  return {
    calls,
    async get(pathname, params = {}) {
      calls.push({ path: pathname, params });
      const response = responses[pathname];
      if (response instanceof Error) throw response;
      if (response === undefined) throw new Error(`no fixture for ${pathname}`);
      return typeof response === "function" ? response(params) : response;
    },
  };
}

const flush = async () => {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function mountDashboard(api = fakeApi()) {
  const { createDashboard } = await import("../src/admin/dashboard.mjs");
  const root = document.createElement("div");
  const nav = document.createElement("nav");
  for (const section of ["overview", "orders", "customers", "payments"]) {
    const button = document.createElement("button");
    button.dataset.section = section;
    button.textContent = section;
    nav.appendChild(button);
  }
  const userLabel = document.createElement("span");
  const dashboard = createDashboard({ root, nav, userLabel, api });
  dashboard.show({ id: id(900), email: "owner@example.invalid" });
  await flush();
  const navButton = (name) => nav.querySelector(`button[data-section="${name}"]`);
  const visibleSections = () => root.querySelectorAll(".dash-section").filter((section) => !section.hidden);
  return { api, dashboard, root, nav, userLabel, navButton, visibleSections };
}

test("after authorization, only the Overview section is created and visible", async () => {
  const { api, dashboard, root, navButton, visibleSections, userLabel } = await mountDashboard();
  assert.equal(dashboard.activeSection(), "overview");
  assert.equal(root.querySelectorAll(".dash-section").length, 1, "other sections are not rendered yet");
  assert.equal(visibleSections().length, 1);
  assert.equal(visibleSections()[0].dataset.sectionId, "overview");
  assert.equal(navButton("overview").getAttribute("aria-current"), "page");
  assert.equal(navButton("orders").getAttribute("aria-current"), null);
  assert.equal(userLabel.textContent, "owner@example.invalid");
  assert.equal(userLabel.title, "owner@example.invalid", "full email available when the label is truncated");
  assert.deepEqual(api.calls.map((c) => c.path).sort(), ["/api/admin/orders", "/api/admin/overview"]);
  assert.equal(api.calls.find((c) => c.path === "/api/admin/orders").params.pageSize, 5);
});

test("navigation shows exactly one section at a time and keeps each section's state", async () => {
  const { api, dashboard, root, navButton, visibleSections } = await mountDashboard();
  for (const name of ["orders", "customers", "payments", "overview", "orders"]) {
    navButton(name).click();
    await flush();
    assert.equal(dashboard.activeSection(), name);
    const visible = visibleSections();
    assert.equal(visible.length, 1, `only ${name} visible`);
    assert.equal(visible[0].dataset.sectionId, name);
    for (const other of ["overview", "orders", "customers", "payments"]) {
      assert.equal(navButton(other).getAttribute("aria-current"), other === name ? "page" : null);
    }
  }
  assert.equal(root.querySelectorAll(".dash-section").length, 4);
  // Each section loaded once: switching back does not reload it.
  const counts = api.calls.reduce((map, c) => map.set(c.path, (map.get(c.path) || 0) + 1), new Map());
  assert.equal(counts.get("/api/admin/overview"), 1);
  assert.equal(counts.get("/api/admin/customers"), 1);
  assert.equal(counts.get("/api/admin/payments"), 1);
  assert.equal(counts.get("/api/admin/orders"), 2, "overview recent orders + Orders section");
  // Only the visible section's single Refresh button is showing.
  const refreshButtons = root.querySelectorAll("button.btn-refresh").filter((button) => !button.closest(".dash-section").hidden);
  assert.equal(refreshButtons.length, 1);
});

test("overview holds only header, cards, status summary and recent orders", async () => {
  const { root } = await mountDashboard();
  const overview = root.querySelector('section[data-section-id="overview"]');
  assert.equal(overview.querySelectorAll("form").length, 0, "no search or filter forms");
  assert.equal(overview.querySelectorAll("button.btn-refresh").length, 1);
  const titles = overview.querySelectorAll(".page-title, .panel-title").map((el) => el.textContent);
  assert.deepEqual(titles, ["Overview", "Today's orders by status", "Recent orders"]);
  assert.deepEqual(overview.querySelectorAll(".stat-title").map((el) => el.textContent), [
    "Today's orders", "Pending orders", "Preparing orders", "Completed today", "Order value today",
  ]);
  const values = overview.querySelectorAll(".stat-value").map((el) => el.textContent);
  assert.deepEqual(values, ["3", "1", "1", "0", "₹487.00"]);
  assert.equal(overview.querySelectorAll(".status-summary-row").length, 6);
  const text = visibleText(overview);
  for (const status of ["Pending", "Confirmed", "Preparing", "Ready", "Completed", "Cancelled"]) {
    assert.match(text, new RegExp(status));
  }
  assert.doesNotMatch(text, /Payment records|Related orders|Grouped by phone/);
  assert.match(overview.querySelector(".page-meta").textContent, /^Updated /);
});

test("the literal null under the summary cards is gone, and real limitations still show", async () => {
  // The browser's own append() writes null as text; the fake DOM does the same.
  const probe = document.createElement("div");
  probe.append("a", null);
  assert.equal(probe.textContent, "anull", "native append stringifies null");

  const { root } = await mountDashboard();
  const overview = root.querySelector('section[data-section-id="overview"]');
  assert.doesNotMatch(visibleText(overview), /\bnull\b|\bundefined\b/);
  assert.equal(overview.querySelectorAll(".stat-grid .notice").length, 0);

  const limited = fixtures();
  limited["/api/admin/overview"] = structuredClone(limited["/api/admin/overview"]);
  limited["/api/admin/overview"].today.limitation = "Today's order value is not shown because it would need more than 5000 orders to be read.";
  limited["/api/admin/overview"].today.orderValueComplete = false;
  limited["/api/admin/overview"].today.orderValuePaise = null;
  const withLimit = await mountDashboard(fakeApi(limited));
  const text = visibleText(withLimit.root);
  assert.match(text, /would need more than 5000 orders/);
  assert.match(text, /Not available/);
  assert.doesNotMatch(text, /\bnull\b/);
});

test("no section renders a literal null or undefined", async () => {
  const { root, navButton } = await mountDashboard();
  for (const name of ["orders", "customers", "payments"]) {
    navButton(name).click();
    await flush();
    const section = root.querySelector(`section[data-section-id="${name}"]`);
    assert.doesNotMatch(visibleText(section), /\bnull\b|\bundefined\b/, name);
  }
  const payments = root.querySelector('section[data-section-id="payments"]');
  assert.match(visibleText(payments), /No payment records/);
  assert.equal(payments.querySelectorAll(".panel-intro .notice").length, 1, "one explanation");
});

test("recent orders lists the five latest and View all opens the Orders section", async () => {
  const { root, dashboard, visibleSections } = await mountDashboard();
  const overview = root.querySelector('section[data-section-id="overview"]');
  const rows = overview.querySelectorAll(".data-table tbody tr");
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((row) => row.querySelector("button.link-button").textContent), ["#7", "#6", "#5", "#4", "#3"]);
  assert.match(visibleText(rows[0]), /₹147\.00/);
  assert.match(visibleText(rows[0]), /1 × Egg Power Bowl/);

  overview.querySelector("button.view-all-orders").click();
  await flush();
  assert.equal(dashboard.activeSection(), "orders");
  assert.equal(visibleSections()[0].dataset.sectionId, "orders");
});

test("recent orders shows an empty state when there are no orders", async () => {
  const responses = fixtures({
    "/api/admin/orders": { ok: true, orders: [], itemsComplete: true, page: 1, pageSize: 5, total: 0, totalPages: 1 },
  });
  const { root } = await mountDashboard(fakeApi(responses));
  assert.match(visibleText(root), /No orders yet\./);
});

test("opening an order keeps the current section, and closing returns to it", async () => {
  const { api, root, navButton, dashboard } = await mountDashboard();
  navButton("customers").click();
  await flush();
  const chip = root.querySelector('section[data-section-id="customers"] button.chip');
  chip.click();
  await flush();
  const dialog = root.querySelector("dialog.order-dialog");
  assert.equal(dialog.open, true);
  assert.ok(api.calls.some((c) => c.path === `/api/admin/orders/${id(2)}`));
  assert.match(visibleText(dialog), /Order #2/);
  assert.equal(dashboard.activeSection(), "customers");
  dialog.querySelector(".dialog-header button").click();
  assert.equal(dialog.open, false);
  assert.equal(dashboard.activeSection(), "customers");
  assert.equal(root.querySelector('section[data-section-id="customers"]').hidden, false);
});

test("every dashboard API endpoint is connected", async () => {
  const { api, root, navButton } = await mountDashboard();
  for (const name of ["orders", "customers", "payments"]) {
    navButton(name).click();
    await flush();
  }
  root.querySelector('section[data-section-id="customers"] button.chip').click();
  await flush();
  const paths = new Set(api.calls.map((c) => c.path));
  for (const endpoint of ["/api/admin/overview", "/api/admin/orders", "/api/admin/customers", "/api/admin/payments", `/api/admin/orders/${id(2)}`]) {
    assert.ok(paths.has(endpoint), endpoint);
  }
});

test("errors show a message with Try again, and retry reloads", async () => {
  const responses = fixtures({ "/api/admin/overview": new Error("Could not load data. Please try again.") });
  const api = fakeApi(responses);
  const { root } = await mountDashboard(api);
  const error = root.querySelector(".stat-grid .state-error");
  assert.ok(error, "error state shown, not hidden");
  assert.match(visibleText(error), /Could not load data/);
  const before = api.calls.length;
  error.querySelector("button").click();
  await flush();
  assert.ok(api.calls.length > before);
});

test("orders filters are sent to the API and Clear resets them", async () => {
  const { api, root, navButton } = await mountDashboard();
  navButton("orders").click();
  await flush();
  const orders = root.querySelector('section[data-section-id="orders"]');
  orders.querySelector('input[name="q"]').value = "Asha";
  orders.querySelector('select[name="status"]').value = "preparing";
  orders.querySelector('button[type="submit"]').click();
  await flush();
  const last = api.calls.filter((c) => c.path === "/api/admin/orders").at(-1);
  assert.equal(last.params.q, "Asha");
  assert.equal(last.params.status, "preparing");
  assert.equal(last.params.page, 1);
  orders.querySelector(".toolbar .btn-ghost").click();
  await flush();
  const cleared = api.calls.filter((c) => c.path === "/api/admin/orders").at(-1);
  assert.equal(cleared.params.q, "");
  assert.equal(cleared.params.status, "");
});

test("every section switch hides the other three, and filters survive switching away and back", async () => {
  const { root, navButton, dashboard } = await mountDashboard();
  const all = ["overview", "orders", "customers", "payments"];
  const titles = { overview: "Overview", orders: "Orders", customers: "Customers", payments: "Payments" };
  for (const name of [...all, ...all.slice().reverse()]) {
    navButton(name).click();
    await flush();
    assert.equal(dashboard.activeSection(), name);
    for (const other of all) {
      const section = root.querySelector(`section[data-section-id="${other}"]`);
      if (section) assert.equal(section.hidden, other !== name, `${other} hidden while ${name} is active`);
    }
    // Only the active section's heading is visible on the page.
    const headings = root.querySelectorAll(".page-title").filter((title) => !title.closest(".dash-section").hidden);
    assert.deepEqual(headings.map((title) => title.textContent), [titles[name]]);
  }
  const orders = root.querySelector('section[data-section-id="orders"]');
  orders.querySelector('input[name="q"]').value = "Asha";
  orders.querySelector('select[name="status"]').value = "preparing";
  navButton("payments").click();
  await flush();
  navButton("orders").click();
  await flush();
  assert.equal(orders.querySelector('input[name="q"]').value, "Asha");
  assert.equal(orders.querySelector('select[name="status"]').value, "preparing");
});

test("no section or the order dialog shows null or undefined when optional data is absent", async () => {
  const sparse = (n) => orderRow(n, {
    customer_name: null, customer_phone: null, preferred_time: null, customer_notes: null,
    delivery_address: null, fulfillment_type: "delivery", items: null,
  });
  const responses = fixtures({
    "/api/admin/overview": {
      ok: true, date: "2026-12-19", timeZone: "Asia/Kolkata", asOf: "2026-12-19T12:00:00.000Z",
      today: { orderCount: 0, statusCounts: {}, orderValuePaise: null, orderValueComplete: false, orderValueNote: null, limitation: null },
      allDates: { statusCounts: {} },
    },
    "/api/admin/orders": { ok: true, orders: [sparse(2), orderRow(3, { items: [] })], itemsComplete: false, page: 1, pageSize: 20, total: 2, totalPages: 1, filters: {} },
    "/api/admin/customers": {
      ok: true, complete: true, limitation: null, grouping: { method: "exact_phone", note: null },
      customers: [{ phone: null, hasPhone: false, name: null, otherNames: [], orderCount: 1, cancelledOrderCount: 0, orderValuePaise: null, latestOrderAt: null, firstOrderAt: null, linkedAccount: false, recentOrders: [], moreOrderCount: 0 }],
      page: 1, pageSize: 20, total: 1, totalPages: 1,
    },
    "/api/admin/payments": {
      ok: true, razorpayIntegrated: false, note: null,
      payments: [{ order_id: id(2), order_number: 2, customer_name: null, fulfillment_type: null, order_status: null, created_at: null, orderPayment: { method: null, status: null, amount_paise: null }, paymentRecords: null }],
      paymentRecordsComplete: false, filters: {}, page: 1, pageSize: 20, total: 1, totalPages: 1,
    },
    [`/api/admin/orders/${id(2)}`]: { ok: true, order: { ...sparse(2), items: [{ id: id(9), item_name: null, quantity: null, unit_price_paise: null, customisations: null }], itemsComplete: true, paymentRecords: null, paymentRecordsComplete: false } },
  });
  const { root, navButton } = await mountDashboard(fakeApi(responses));
  for (const name of ["overview", "orders", "customers", "payments"]) {
    navButton(name).click();
    await flush();
    const section = root.querySelector(`section[data-section-id="${name}"]`);
    assert.doesNotMatch(visibleText(section), /\bnull\b|\bundefined\b|NaN/, name);
  }
  // Payments is active; then check Orders while it is visible. Real limitations still show.
  assert.doesNotMatch(visibleText(root.querySelector('section[data-section-id="payments"]')), /\bnull\b/);
  navButton("orders").click();
  await flush();
  const orders = root.querySelector('section[data-section-id="orders"]');
  assert.match(visibleText(orders), /too many items to list/);
  assert.match(visibleText(orders), /No items stored/);
  orders.querySelector("button.link-button").click();
  await flush();
  const dialog = root.querySelector("dialog.order-dialog");
  assert.equal(dialog.open, true);
  assert.doesNotMatch(visibleText(dialog), /\bnull\b|\bundefined\b|NaN/);
  assert.match(visibleText(dialog), /Payment records could not all be loaded/);
});

test("order #2 shows Royal Harvest Oat, quantity 1 and ₹129 in the table and the dialog", async () => {
  const ORDER_TWO = "8f3c2a71-5d4e-4b9a-9c1f-0a2b3c4d5e6f";
  const two = orderRow(2, {
    id: ORDER_TWO, customer_name: "POP STAGING TEST", subtotal_paise: 12900, total_paise: 12900,
    items: [{ id: id(701), item_name: "Royal Harvest Oat", quantity: 1, unit_price_paise: 12900, customisations: { addons: [] } }],
  });
  const responses = fixtures({
    "/api/admin/orders": { ok: true, orders: [two], itemsComplete: true, page: 1, pageSize: 20, total: 1, totalPages: 1, filters: {} },
    [`/api/admin/orders/${ORDER_TWO}`]: { ok: true, order: { ...two, itemsComplete: true, paymentRecords: [], paymentRecordsComplete: true } },
  });
  const { api, root, navButton } = await mountDashboard(fakeApi(responses));
  navButton("orders").click();
  await flush();
  const row = root.querySelector('section[data-section-id="orders"] .data-table tbody tr');
  const cells = row.querySelectorAll("td").map((cell) => visibleText(cell).trim());
  assert.equal(cells[0], "#2");
  assert.equal(cells[1], "POP STAGING TEST");
  assert.equal(cells[3], "1 × Royal Harvest Oat");
  assert.equal(cells[4], "1");
  assert.equal(cells[5], "₹129.00");

  row.querySelector("button.link-button").click();
  await flush();
  assert.ok(api.calls.some((c) => c.path === `/api/admin/orders/${ORDER_TWO}`), "detail fetched by UUID");
  const dialog = root.querySelector("dialog.order-dialog");
  const itemCells = dialog.querySelector(".data-table tbody tr").querySelectorAll("td").map((cell) => visibleText(cell).trim());
  assert.match(itemCells[0], /Royal Harvest Oat/);
  assert.deepEqual(itemCells.slice(1), ["1", "₹129.00", "₹129.00"]);
  assert.match(visibleText(dialog), /Total\s+₹129\.00/);
});

// Shaped like the STAGING findings; the warnings are calculated, not stored.
function integrityFixtures({ itemsComplete = true } = {}) {
  const line = (n, name, price) => ({ id: id(800 + n), item_name: name, quantity: 1, unit_price_paise: price, customisations: { addons: [] } });
  const one = orderRow(1, { subtotal_paise: 5900, total_paise: 5900, items: [line(1, "Nutri Fusion", 5900), line(2, "Royal Harvest Oat", 12900)] });
  const two = orderRow(2, { subtotal_paise: 12900, total_paise: 12900, items: [] });
  const three = orderRow(3, { subtotal_paise: 9900, total_paise: 9900, items: [line(3, "Peanut Banana Oats", 9900)] });
  const list = [three, two, one].map((o) => (itemsComplete ? o : { ...o, items: null }));
  const detail = (o) => ({ ok: true, order: { ...o, itemsComplete: true, paymentRecords: [], paymentRecordsComplete: true } });
  return fixtures({
    "/api/admin/orders": { ok: true, orders: list, itemsComplete, page: 1, pageSize: 20, total: 3, totalPages: 1, filters: {} },
    [`/api/admin/orders/${id(1)}`]: detail(one),
    [`/api/admin/orders/${id(2)}`]: detail(two),
    [`/api/admin/orders/${id(3)}`]: detail(three),
  });
}

function rowFor(section, orderNumber) {
  return section.querySelectorAll(".data-table tbody tr")
    .find((row) => row.querySelector("button.link-button").textContent === `#${orderNumber}`);
}

test("orders table flags mismatched and item-less orders, keeps stored totals, and leaves consistent orders alone", async () => {
  const { root, navButton } = await mountDashboard(fakeApi(integrityFixtures()));
  navButton("orders").click();
  await flush();
  const section = root.querySelector('section[data-section-id="orders"]');
  const badgeText = (n) => rowFor(section, n).querySelectorAll(".integrity-badge").map((b) => visibleText(b).replace(/\s+/g, " ").trim());
  assert.deepEqual(badgeText(1), ["! Total mismatch"]);
  assert.deepEqual(badgeText(2), ["! No items"]);
  assert.deepEqual(badgeText(3), [], "no false warning on a consistent order");
  const one = rowFor(section, 1).querySelector(".integrity-badge");
  assert.equal(one.getAttribute("title"), "Item total does not match order subtotal");
  assert.match(one.getAttribute("aria-label"), /^Warning: Total mismatch\./);
  // The stored order total stays authoritative in the Total column.
  const totalCell = (n) => visibleText(rowFor(section, n).querySelectorAll("td")[5]).trim();
  assert.equal(totalCell(1), "₹59.00");
  assert.equal(totalCell(2), "₹129.00");
  assert.equal(totalCell(3), "₹99.00");
  assert.match(visibleText(rowFor(section, 2)), /No items stored/);
  assert.doesNotMatch(visibleText(section), /\bnull\b|\bundefined\b|NaN/);
});

test("an incomplete orders page says totals cannot be verified and flags no order", async () => {
  const { root, navButton } = await mountDashboard(fakeApi(integrityFixtures({ itemsComplete: false })));
  navButton("orders").click();
  await flush();
  const section = root.querySelector('section[data-section-id="orders"]');
  assert.match(visibleText(section), /Unable to verify item totals on this page/);
  assert.equal(section.querySelectorAll(".integrity-badge").length, 0, "never reported as missing items or a mismatch");
  assert.doesNotMatch(visibleText(section), /No items stored|Total mismatch/);
});

test("order dialog shows the integrity warning with stored subtotal, item total and difference", async () => {
  const { root, navButton } = await mountDashboard(fakeApi(integrityFixtures()));
  navButton("orders").click();
  await flush();
  const section = root.querySelector('section[data-section-id="orders"]');
  const dialog = root.querySelector("dialog.order-dialog");
  const open = async (n) => {
    rowFor(section, n).querySelector("button.link-button").click();
    await flush();
    return dialog.querySelector(".integrity-alert");
  };
  const detailPairs = (alert) => {
    const terms = alert.querySelectorAll("dt").map((dt) => dt.textContent);
    const values = alert.querySelectorAll("dd").map((dd) => visibleText(dd).trim());
    return Object.fromEntries(terms.map((term, index) => [term, values[index]]));
  };

  const mismatch = await open(1);
  assert.ok(mismatch, "order #1 shows an alert");
  assert.match(visibleText(mismatch), /Item total does not match order subtotal/);
  assert.deepEqual(detailPairs(mismatch), {
    "Stored order subtotal": "₹59.00",
    "Calculated item total": "₹188.00",
    Difference: "₹129.00 more than the subtotal",
    "Item records": "2",
  });
  // The order's own Total line still shows the stored total.
  assert.match(visibleText(dialog), /Total\s+₹59\.00/);

  const missing = await open(2);
  assert.ok(missing, "order #2 shows an alert");
  assert.match(visibleText(missing), /No items stored/);
  assert.deepEqual(detailPairs(missing), { "Stored order subtotal": "₹129.00", "Item records": "0" });
  assert.match(visibleText(dialog), /No items are stored for this order/);

  assert.equal(await open(3), null, "consistent order #3 has no alert");
  assert.match(visibleText(dialog), /Peanut Banana Oats/);
  assert.doesNotMatch(visibleText(dialog), /\bnull\b|\bundefined\b|NaN/);
});

test("order dialog says totals cannot be verified when its items could not all be loaded", async () => {
  const responses = integrityFixtures();
  responses[`/api/admin/orders/${id(2)}`] = { ok: true, order: { ...responses[`/api/admin/orders/${id(2)}`].order, items: null, itemsComplete: false } };
  const { root, navButton } = await mountDashboard(fakeApi(responses));
  navButton("orders").click();
  await flush();
  rowFor(root.querySelector('section[data-section-id="orders"]'), 2).querySelector("button.link-button").click();
  await flush();
  const alert = root.querySelector("dialog.order-dialog .integrity-alert");
  assert.match(visibleText(alert), /Unable to verify item totals/);
  assert.doesNotMatch(visibleText(alert), /No items stored|does not match/);
  assert.equal(alert.querySelectorAll("dd").length, 1, "only the stored subtotal");
});

test("overview recent orders flag inconsistent orders from data already loaded, with no extra requests", async () => {
  const api = fakeApi(integrityFixtures());
  const { root } = await mountDashboard(api);
  const overview = root.querySelector('section[data-section-id="overview"]');
  assert.equal(rowFor(overview, 1).querySelectorAll(".integrity-badge").length, 1);
  assert.equal(rowFor(overview, 2).querySelectorAll(".integrity-badge").length, 1);
  assert.equal(rowFor(overview, 3).querySelectorAll(".integrity-badge").length, 0);
  assert.equal(api.calls.filter((c) => c.path.startsWith("/api/admin/orders/")).length, 0, "no per-order requests");
  assert.deepEqual(api.calls.map((c) => c.path).sort(), ["/api/admin/orders", "/api/admin/overview"]);

  const incomplete = await mountDashboard(fakeApi(integrityFixtures({ itemsComplete: false })));
  assert.equal(incomplete.root.querySelectorAll(".integrity-badge").length, 0);
});

test("signing out clears all dashboard content; a new admin starts on Overview", async () => {
  const { dashboard, root, userLabel, navButton } = await mountDashboard();
  navButton("payments").click();
  await flush();
  dashboard.destroy();
  assert.equal(root.childNodes.length, 0);
  assert.equal(userLabel.textContent, "");
  assert.equal(userLabel.title, "");
  assert.equal(dashboard.activeSection(), null);
  dashboard.show({ id: id(901), email: "second@example.invalid" });
  await flush();
  assert.equal(dashboard.activeSection(), "overview");
  assert.equal(root.querySelectorAll(".dash-section").length, 1);
});

test("responsive layout rules and the hidden-attribute fix are present", () => {
  const html = fs.readFileSync(path.join(ROOT, "admin.html"), "utf8");
  assert.match(html, /\[hidden\] \{ display: none !important; \}/, "hidden sections stay hidden");
  for (const query of ["max-width: 1279px", "max-width: 1100px", "max-width: 860px", "max-width: 640px"]) {
    assert.ok(html.includes(`@media (${query})`), query);
  }
  for (const rule of [".stat-grid", ".overview-grid", ".data-table td::before", ".toolbar", ".order-dialog", ".dash-nav"]) {
    assert.ok(html.includes(rule), rule);
  }
  assert.match(html, /\.dashboard \{ display: grid; grid-template-columns: 15\.5rem minmax\(0, 1fr\);/);
  for (const name of ["overview", "orders", "customers", "payments"]) {
    assert.match(html, new RegExp(`data-section="${name}"><svg[^>]*aria-hidden="true"`), `${name} has an icon`);
  }
});

test("compact navigation shows all four sections and long emails truncate", () => {
  const html = fs.readFileSync(path.join(ROOT, "admin.html"), "utf8");
  const tablet = html.slice(html.indexOf("@media (max-width: 860px)"), html.indexOf("@media (max-width: 640px)"));
  assert.match(tablet, /\.dash-nav \{[^}]*display: grid; grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/,
    "four equal nav columns at tablet and phone widths");
  assert.doesNotMatch(tablet, /\.dash-nav \{[^}]*overflow-x: auto/, "nav no longer hides sections off-screen");
  assert.match(html, /\.dash-user \{[^}]*text-overflow: ellipsis; white-space: nowrap;/, "sidebar email truncates on one line");
  assert.doesNotMatch(html, /\.dash-user \{[^}]*display: none/, "email is never removed from the page");
});

test("section modules add children only through the null-safe helpers", () => {
  const dir = path.join(ROOT, "src", "admin");
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith(".mjs") && file !== "dom.mjs")) {
    const source = fs.readFileSync(path.join(dir, name), "utf8");
    assert.doesNotMatch(source, /\.append\(|\.replaceChildren\([^)]/, `${name} must use append()/fill() from dom.mjs`);
  }
});
