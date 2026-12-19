// Keeps the website menu, the server catalogue and the SQL guest-order RPC
// charging the same prices. Approved add-on price: Honey and Chocolate Syrup
// are ₹15 (1500 paise) each.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { ADDONS, PRODUCTS, buildGuestOrder } = require("../lib/order-catalog");

const ROOT = path.join(__dirname, "..");
const APPROVED_SWEETENER_ADDON_PAISE = 1500;

function readWebsiteCatalogue() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const groups = html.match(/const G=(\{[\s\S]*?\n\});/);
  const menu = html.match(/const M=(\[[\s\S]*?\n\]);/);
  assert.ok(groups, "index.html option groups (const G) not found");
  assert.ok(menu, "index.html menu (const M) not found");
  // Both are plain object literals; evaluate them in an empty sandbox.
  const G = vm.runInNewContext(`(${groups[1]})`, Object.create(null));
  const M = vm.runInNewContext(`(${menu[1]})`, Object.create(null));
  return { G, M };
}

function readLatestGuestOrderSql() {
  const dir = path.join(ROOT, "supabase", "migrations");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
  let latest = null;
  for (const name of files) {
    const sql = fs.readFileSync(path.join(dir, name), "utf8");
    if (/CREATE OR REPLACE FUNCTION public\.create_guest_order\(/.test(sql)) {
      latest = { name, sql };
    }
  }
  assert.ok(latest, "no migration defines public.create_guest_order");
  return latest;
}

function sqlAddonPrices(sql) {
  const block = sql.match(/v_addon_price := CASE v_addon_name([\s\S]*?)ELSE NULL/);
  assert.ok(block, "add-on price CASE not found in the guest-order RPC");
  const prices = {};
  for (const [, name, paise] of block[1].matchAll(/WHEN '([^']+)' THEN (\d+)/g)) {
    prices[name] = Number(paise);
  }
  return prices;
}

function sqlProductPrices(sql) {
  const block = sql.match(/FROM \(\s*VALUES([\s\S]*?)\) AS catalogue\(/);
  assert.ok(block, "product catalogue VALUES not found in the guest-order RPC");
  const products = {};
  for (const [, id, name, paise] of block[1].matchAll(
    /\('([^']+)'(?:::text)?, '([^']+)'(?:::text)?, (\d+)(?:::bigint)?\)/g
  )) {
    products[id] = { name, basePricePaise: Number(paise) };
  }
  return products;
}

test("Honey and Chocolate Syrup add-ons are ₹15 on the website, server and SQL", () => {
  const { G } = readWebsiteCatalogue();
  const website = Object.fromEntries(G.addons.o.map(([name, rupees]) => [name, rupees * 100]));
  const { sql } = readLatestGuestOrderSql();
  const database = sqlAddonPrices(sql);

  for (const name of ["Honey", "Chocolate Syrup"]) {
    assert.equal(website[name], APPROVED_SWEETENER_ADDON_PAISE, `website ${name}`);
    assert.equal(ADDONS[name], APPROVED_SWEETENER_ADDON_PAISE, `server ${name}`);
    assert.equal(database[name], APPROVED_SWEETENER_ADDON_PAISE, `SQL ${name}`);
  }
});

test("every add-on has the same price on the website, server and SQL", () => {
  const { G } = readWebsiteCatalogue();
  const website = Object.fromEntries(G.addons.o.map(([name, rupees]) => [name, rupees * 100]));
  const database = sqlAddonPrices(readLatestGuestOrderSql().sql);

  assert.deepEqual(website, { ...ADDONS });
  assert.deepEqual(database, { ...ADDONS });
});

test("every orderable product has the same name and base price everywhere", () => {
  const { M } = readWebsiteCatalogue();
  const database = sqlProductPrices(readLatestGuestOrderSql().sql);
  const website = {};
  for (const category of M) {
    if (category.comingSoon) continue;
    for (const item of category.items) {
      website[item.id] = { name: item.n, basePricePaise: item.p * 100 };
    }
  }

  const server = Object.fromEntries(
    Object.entries(PRODUCTS).map(([id, product]) => [
      id,
      { name: product.name, basePricePaise: product.basePricePaise },
    ])
  );
  assert.deepEqual(website, server);
  assert.deepEqual(database, server);
});

test("Fruit Fusion spread and sweetener choices stay free on the website and server", () => {
  const { G } = readWebsiteCatalogue();
  for (const group of ["spread", "sweetener"]) {
    for (const [name, rupees] of G[group].o) {
      assert.equal(rupees, 0, `website ${group} ${name}`);
    }
  }
  const order = buildGuestOrder({
    customer: { name: "Sam", phone: "9876543210" },
    fulfillment: { type: "pickup" },
    items: [
      { productId: "o3", quantity: 1, options: { spread: "Chocolate Butter", sweetener: "Chocolate Syrup" } },
    ],
  });
  assert.equal(order.items[0].unitPricePaise, PRODUCTS.o3.basePricePaise);
});

test("client-submitted prices cannot lower the Honey or Chocolate Syrup charge", () => {
  const order = buildGuestOrder({
    customer: { name: "Sam", phone: "9876543210" },
    fulfillment: { type: "pickup" },
    subtotalPaise: 1,
    totalPaise: 1,
    items: [
      {
        productId: "b1",
        quantity: 2,
        price: 5,
        unitPricePaise: 500,
        lineTotalPaise: 1000,
        options: { addons: ["Honey", "Chocolate Syrup"] },
      },
    ],
  });
  // ₹49 base + ₹15 + ₹15 = ₹79 each, ×2.
  assert.equal(order.items[0].unitPricePaise, 7900);
  assert.equal(order.items[0].lineTotalPaise, 15800);
  assert.equal(order.subtotalPaise, 15800);
  assert.equal(order.totalPaise, 15800);
});

test("prices smuggled into item options are rejected, not used", () => {
  assert.throws(
    () =>
      buildGuestOrder({
        customer: { name: "Sam", phone: "9876543210" },
        fulfillment: { type: "pickup" },
        items: [
          {
            productId: "b1",
            quantity: 1,
            options: {
              addons: ["Honey", "Chocolate Syrup"],
              addonPrices: { Honey: 500, "Chocolate Syrup": 500 },
            },
          },
        ],
      }),
    { name: "OrderValidationError", code: "INVALID_CUSTOMISATION" }
  );
});

test("the SQL RPC prices items only from its own catalogue, never from client prices", () => {
  const { sql } = readLatestGuestOrderSql();
  const itemFields = new Set(
    [...sql.matchAll(/v_item\s*(?:->>|->|#>>|#>)\s*'([a-z_]+)'/g)].map((match) => match[1])
  );
  assert.deepEqual([...itemFields].sort(), ["customisations", "product_id", "quantity"]);
  assert.match(sql, /v_expected_unit_price := v_base_price::numeric \+ v_addon_total;/);
  assert.match(sql, /'unit_price_paise', v_expected_unit_price::bigint/);
  assert.match(sql, /FROM pg_catalog\.jsonb_array_elements\(v_validated_items\) AS entry\(item\);/);
});
