// GET /api/admin/orders/:id (admin only, read-only)
// One order with all of its items and any payment records. Items and
// payments are read with separate queries on order_id (no embedded relation
// is assumed).
const {
  NotFoundError,
  assertResult,
  createAdminGetHandler,
  readAllRows,
  uuidParam,
} = require("../../../lib/admin-api");
const {
  ORDER_COLUMNS,
  ORDER_ITEM_COLUMNS,
  PAYMENT_COLUMNS,
  toItem,
  toPaymentRecord,
} = require("../../../lib/admin-orders");

// Vercel passes the [id] path segment as req.query.id.
const querySpec = { id: uuidParam };

function readChildren(supabase, table, columns, orderId, stage) {
  return readAllRows(
    (from, to) => supabase
      .from(table)
      .select(columns, { count: "exact" })
      .eq("order_id", orderId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
    stage
  );
}

async function orderDetail({ supabase, params }) {
  const result = assertResult(
    await supabase.from("orders").select(ORDER_COLUMNS).eq("id", params.id).maybeSingle(),
    "order_detail"
  );
  if (!result.data) throw new NotFoundError("Order not found.");

  const [items, payments] = await Promise.all([
    readChildren(supabase, "order_items", ORDER_ITEM_COLUMNS, params.id, "order_detail_items"),
    readChildren(supabase, "payments", PAYMENT_COLUMNS, params.id, "order_detail_payments"),
  ]);

  return {
    order: {
      ...result.data,
      items: items.complete ? items.rows.map(toItem) : null,
      itemsComplete: items.complete,
      paymentRecords: payments.complete ? payments.rows.map(toPaymentRecord) : null,
      paymentRecordsComplete: payments.complete,
    },
  };
}

function createOrderDetailHandler(authorize, clock) {
  return createAdminGetHandler({ querySpec, handle: orderDetail }, authorize, clock);
}

module.exports = createOrderDetailHandler();
module.exports.createOrderDetailHandler = createOrderDetailHandler;
