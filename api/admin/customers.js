// GET /api/admin/customers (admin only, read-only)
// Guest orders have customer_id = NULL, so customers are derived from the
// orders table, grouped by the exact stored customer_phone. Differently
// formatted numbers (for example 9876543210 and 919876543210) are NOT merged.
// Orders without a phone number form their own group.
//
// The database API cannot group or sum rows here, so the orders are read in
// pages and grouped on the server. Above MAX_AGGREGATE_ROWS orders, no
// figures are returned rather than incomplete ones.
//
// Query: page (1+), pageSize (1-50, default 20), q (part of a name or phone).
const {
  MAX_AGGREGATE_ROWS,
  createAdminGetHandler,
  integerParam,
  pageInfo,
  readAllRows,
  searchParam,
  sumPaise,
} = require("../../lib/admin-api");

const RECENT_ORDERS_PER_CUSTOMER = 10;
const CUSTOMER_ORDER_COLUMNS =
  "id,order_number,customer_id,customer_name,customer_phone,total_paise,order_status,created_at";

const querySpec = {
  page: integerParam({ min: 1, max: 100000, fallback: 1 }),
  pageSize: integerParam({ min: 1, max: 50, fallback: 20 }),
  q: searchParam,
};

function groupKey(phone) {
  return typeof phone === "string" && phone.trim() !== "" ? phone : null;
}

function buildCustomers(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = groupKey(row.customer_phone);
    const mapKey = key === null ? "\u0000no-phone" : key;
    if (!groups.has(mapKey)) groups.set(mapKey, { phone: key, orders: [] });
    groups.get(mapKey).orders.push(row);
  }

  const customers = [];
  for (const { phone, orders } of groups.values()) {
    // Newest first; the read order is created_at ascending.
    orders.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    const latest = orders[0];
    const names = [...new Set(orders.map((order) => order.customer_name).filter(Boolean))];
    const active = orders.filter((order) => order.order_status !== "cancelled");
    customers.push({
      phone,
      hasPhone: phone !== null,
      name: latest.customer_name || null,
      otherNames: names.filter((name) => name !== latest.customer_name),
      orderCount: orders.length,
      cancelledOrderCount: orders.length - active.length,
      orderValuePaise: sumPaise(active.map((order) => order.total_paise)),
      latestOrderAt: latest.created_at,
      firstOrderAt: orders[orders.length - 1].created_at,
      linkedAccount: orders.some((order) => order.customer_id !== null),
      recentOrders: orders.slice(0, RECENT_ORDERS_PER_CUSTOMER).map((order) => ({
        id: order.id,
        order_number: order.order_number,
        order_status: order.order_status,
        total_paise: order.total_paise,
        created_at: order.created_at,
      })),
      moreOrderCount: Math.max(0, orders.length - RECENT_ORDERS_PER_CUSTOMER),
    });
  }

  customers.sort((a, b) => {
    if (a.hasPhone !== b.hasPhone) return a.hasPhone ? -1 : 1;
    return a.latestOrderAt < b.latestOrderAt ? 1 : a.latestOrderAt > b.latestOrderAt ? -1 : 0;
  });
  return customers;
}

function matchesSearch(customer, search) {
  if (!search) return true;
  const term = search.toLocaleLowerCase("en-IN");
  if (/^[0-9]+$/.test(search) && customer.phone && customer.phone.includes(search)) return true;
  return [customer.name, ...customer.otherNames]
    .some((name) => typeof name === "string" && name.toLocaleLowerCase("en-IN").includes(term));
}

async function listCustomers({ supabase, params, now }) {
  const { page, pageSize, q } = params;
  const asOf = now.toISOString();

  const read = await readAllRows(
    (from, to) => supabase
      .from("orders")
      .select(CUSTOMER_ORDER_COLUMNS, { count: "exact" })
      .lte("created_at", asOf)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
    "customers_orders"
  );

  const grouping = {
    method: "exact_phone",
    note: "Customers are grouped by the phone number exactly as stored. "
      + "Numbers written differently are listed separately.",
  };

  if (!read.complete) {
    return {
      complete: false,
      limitation:
        `Customer figures are not shown because they would need more than ${MAX_AGGREGATE_ROWS} `
        + "orders to be read, or orders changed while they were being read.",
      grouping,
      customers: [],
      ...pageInfo(page, pageSize, 0),
    };
  }

  const matching = buildCustomers(read.rows).filter((customer) => matchesSearch(customer, q));
  const offset = (page - 1) * pageSize;
  return {
    complete: true,
    limitation: null,
    grouping,
    asOf,
    customers: matching.slice(offset, offset + pageSize),
    ...pageInfo(page, pageSize, matching.length),
  };
}

function createCustomersHandler(authorize, clock) {
  return createAdminGetHandler({ querySpec, handle: listCustomers }, authorize, clock);
}

module.exports = createCustomersHandler();
module.exports.createCustomersHandler = createCustomersHandler;
module.exports.buildCustomers = buildCustomers;
