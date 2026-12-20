// Read-only order integrity check: stored items versus stored subtotal.
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../src/admin/integrity.mjs");
const loadFormat = () => import("../src/admin/format.mjs");

const item = (fields = {}) => ({ item_name: "Royal Harvest Oat", quantity: 1, unit_price_paise: 12900, customisations: {}, ...fields });
const order = (subtotal, items) => ({ subtotal_paise: subtotal, total_paise: subtotal, items });
const complete = { itemsComplete: true };

function assertNoBadText(check) {
  for (const value of Object.values(check)) {
    if (typeof value === "string") assert.doesNotMatch(value, /\bnull\b|\bundefined\b|NaN/);
  }
}

test("matching item total and subtotal: consistent, no warning", async () => {
  const { checkOrderIntegrity } = await load();
  // Order #3 shape: 1 × Peanut Banana Oats at ₹99, subtotal ₹99.
  const check = checkOrderIntegrity(order(9900, [item({ item_name: "Peanut Banana Oats", unit_price_paise: 9900 })]), complete);
  assert.equal(check.status, "ok");
  assert.equal(check.warning, false);
  assert.equal(check.itemTotalPaise, 9900);
  assert.equal(check.subtotalPaise, 9900);
  assert.equal(check.differencePaise, 0);
  // Several items and quantities that add up exactly.
  const many = checkOrderIntegrity(order(2 * 17900 + 3 * 4900, [
    item({ quantity: 2, unit_price_paise: 17900 }),
    item({ quantity: 3, unit_price_paise: 4900 }),
  ]), complete);
  assert.equal(many.status, "ok");
});

test("item total greater than subtotal: mismatch with both amounts and the difference", async () => {
  const { checkOrderIntegrity } = await load();
  // Order #1 shape: subtotal ₹59, items Nutri Fusion ₹59 + Royal Harvest Oat ₹129.
  const check = checkOrderIntegrity(order(5900, [
    item({ item_name: "Nutri Fusion", unit_price_paise: 5900 }),
    item({ item_name: "Royal Harvest Oat", unit_price_paise: 12900 }),
  ]), complete);
  assert.equal(check.status, "mismatch");
  assert.equal(check.warning, true);
  assert.equal(check.title, "Item total does not match order subtotal");
  assert.equal(check.subtotalPaise, 5900);
  assert.equal(check.itemTotalPaise, 18800);
  assert.equal(check.differencePaise, 12900);
  assert.equal(check.itemCount, 2);
});

test("item total lower than subtotal: mismatch with a negative difference", async () => {
  const { checkOrderIntegrity } = await load();
  const check = checkOrderIntegrity(order(18800, [item({ unit_price_paise: 5900 })]), complete);
  assert.equal(check.status, "mismatch");
  assert.equal(check.itemTotalPaise, 5900);
  assert.equal(check.differencePaise, -12900);
});

test("order with no stored items, confirmed complete: No items stored", async () => {
  const { checkOrderIntegrity } = await load();
  // Order #2 shape: subtotal ₹129 and zero item records.
  const check = checkOrderIntegrity(order(12900, []), complete);
  assert.equal(check.status, "missing_items");
  assert.equal(check.title, "No items stored");
  assert.equal(check.subtotalPaise, 12900);
  assert.equal(check.itemTotalPaise, null, "no calculated total is invented");
  assert.equal(check.itemCount, 0);
});

test("incomplete or failed item loading is never reported as missing items or a mismatch", async () => {
  const { checkOrderIntegrity } = await load();
  for (const [items, options] of [
    [null, { itemsComplete: false }], // page had too many items: API returns null
    [[], { itemsComplete: false }], // empty list, but the query was incomplete
    [[item()], { itemsComplete: false }],
    [[], {}], // completeness unknown
    [undefined, complete], // no items field at all
  ]) {
    const check = checkOrderIntegrity(order(12900, items), options);
    assert.equal(check.status, "unverified", JSON.stringify({ items, options }));
    assert.equal(check.title, "Unable to verify item totals");
    assert.equal(check.itemTotalPaise, null);
    assert.equal(check.differencePaise, null);
  }
  // An unusable stored subtotal cannot be compared either.
  for (const subtotal of [null, undefined, -1, 1.5, "12900", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(checkOrderIntegrity(order(subtotal, [item()]), complete).status, "unverified");
  }
  assert.equal(checkOrderIntegrity(null, complete).status, "unverified");
});

test("missing item names do not block the check and never show as null", async () => {
  const { checkOrderIntegrity } = await load();
  const { itemsSummary } = await loadFormat();
  const items = [item({ item_name: null }), item({ item_name: undefined, unit_price_paise: 5900 })];
  const check = checkOrderIntegrity(order(18800, items), complete);
  assert.equal(check.status, "ok");
  assert.equal(itemsSummary(items), "1 × —, 1 × —");
});

test("invalid quantities are never totalled", async () => {
  const { checkOrderIntegrity } = await load();
  for (const quantity of [null, undefined, 0, -1, 1.5, "1", Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const check = checkOrderIntegrity(order(12900, [item({ quantity })]), complete);
    assert.equal(check.status, "invalid_items", String(quantity));
    assert.equal(check.title, "Unable to verify item totals");
    assert.equal(check.itemTotalPaise, null);
    assert.equal(check.differencePaise, null);
    assertNoBadText(check);
  }
});

test("invalid unit prices are never totalled", async () => {
  const { checkOrderIntegrity } = await load();
  for (const unit_price_paise of [null, undefined, -100, 12.5, "12900", Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    const check = checkOrderIntegrity(order(12900, [item({ unit_price_paise })]), complete);
    assert.equal(check.status, "invalid_items", String(unit_price_paise));
    assert.equal(check.itemTotalPaise, null);
  }
  assert.equal(checkOrderIntegrity(order(12900, [null]), complete).status, "invalid_items");
});

test("sums use exact integer arithmetic, and totals beyond safe range are not reported", async () => {
  const { checkOrderIntegrity } = await load();
  // 0.1 + 0.2 style errors cannot occur: these paise values add exactly.
  const exact = checkOrderIntegrity(order(30, [item({ unit_price_paise: 10 }), item({ unit_price_paise: 20 })]), complete);
  assert.equal(exact.status, "ok");
  // Each line is safe but the product overflows a safe Number: not reported as a figure.
  const huge = checkOrderIntegrity(order(1, [item({ quantity: 2147483647, unit_price_paise: 9007199254740 })]), complete);
  assert.equal(huge.status, "invalid_items");
  assert.equal(huge.itemTotalPaise, null);
});

test("amounts are formatted as rupees with two decimals", async () => {
  const { formatRupees } = await loadFormat();
  assert.equal(formatRupees(5900), "₹59.00");
  assert.equal(formatRupees(12900), "₹129.00");
  assert.equal(formatRupees(18800), "₹188.00");
  assert.equal(formatRupees(9900), "₹99.00");
  assert.equal(formatRupees(123456789), "₹12,34,567.89");
});

test("the integrity check never changes the order it is given", async () => {
  const { checkOrderIntegrity } = await load();
  const input = order(5900, [item({ unit_price_paise: 5900 }), item()]);
  const before = structuredClone(input);
  checkOrderIntegrity(input, complete);
  assert.deepEqual(input, before);
});
