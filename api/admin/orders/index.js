// GET /api/admin/orders (admin only, read-only)
// Paginated orders, newest first, with optional status, date and search
// filters. Each order includes its items when they fit in one request.
//
// Query: page (1+), pageSize (1-50, default 20), status, from, to
// (YYYY-MM-DD, Asia/Kolkata, inclusive), q (order number, phone digits or name).
const {
  ORDER_STATUSES,
  createAdminGetHandler,
  dateParam,
  enumParam,
  integerParam,
  pageInfo,
  readPage,
  searchParam,
} = require("../../../lib/admin-api");
const {
  ORDER_COLUMNS,
  ORDER_ITEM_COLUMNS,
  applyDateRange,
  applySearch,
  loadChildRows,
  toItem,
} = require("../../../lib/admin-orders");

const querySpec = {
  page: integerParam({ min: 1, max: 100000, fallback: 1 }),
  pageSize: integerParam({ min: 1, max: 50, fallback: 20 }),
  status: enumParam(ORDER_STATUSES),
  from: dateParam,
  to: dateParam,
  q: searchParam,
};

async function listOrders({ supabase, params }) {
  const { page, pageSize, status, from, to, q } = params;
  const offset = (page - 1) * pageSize;

  const filtered = (query) => {
    let next = status ? query.eq("order_status", status) : query;
    next = applyDateRange(next, from, to);
    return applySearch(next, q);
  };

  const { rows, total } = await readPage(
    () => filtered(supabase.from("orders").select(ORDER_COLUMNS, { count: "exact" }))
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + pageSize - 1),
    (select) => filtered(select(supabase.from("orders"))),
    "orders_list"
  );

  const items = await loadChildRows(
    supabase,
    "order_items",
    ORDER_ITEM_COLUMNS,
    rows.map((row) => row.id),
    "orders_list_items"
  );

  const orders = rows.map((row) => ({
    ...row,
    items: items.complete ? (items.byOrderId.get(row.id) || []).map(toItem) : null,
  }));

  return {
    orders,
    itemsComplete: items.complete,
    filters: { status: status || null, from: from || null, to: to || null, q: q || null },
    ...pageInfo(page, pageSize, total),
  };
}

function createOrdersHandler(authorize, clock) {
  return createAdminGetHandler({ querySpec, handle: listOrders }, authorize, clock);
}

module.exports = createOrdersHandler();
module.exports.createOrdersHandler = createOrdersHandler;
