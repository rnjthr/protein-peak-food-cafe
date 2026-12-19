// GET /api/admin/payments (admin only, read-only)
// The order-level payment fields (orders.payment_method, payment_status,
// total_paise) for a page of orders, plus any individual records in the
// payments table. These are different things: the order-level status is what
// checkout stored; a payment record is a single payment attempt. No code
// creates payment records yet, and Razorpay is not integrated.
//
// Query: page (1+), pageSize (1-50, default 20), paymentStatus,
// paymentMethod, from, to (YYYY-MM-DD, Asia/Kolkata, inclusive).
const {
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  createAdminGetHandler,
  dateParam,
  enumParam,
  integerParam,
  pageInfo,
  readPage,
} = require("../../lib/admin-api");
const {
  PAYMENT_COLUMNS,
  applyDateRange,
  loadChildRows,
  toPaymentRecord,
} = require("../../lib/admin-orders");

const PAYMENT_ORDER_COLUMNS =
  "id,order_number,customer_name,fulfillment_type,payment_method,payment_status,total_paise,order_status,created_at";

const querySpec = {
  page: integerParam({ min: 1, max: 100000, fallback: 1 }),
  pageSize: integerParam({ min: 1, max: 50, fallback: 20 }),
  paymentStatus: enumParam(PAYMENT_STATUSES),
  paymentMethod: enumParam(PAYMENT_METHODS),
  from: dateParam,
  to: dateParam,
};

async function listPayments({ supabase, params }) {
  const { page, pageSize, paymentStatus, paymentMethod, from, to } = params;
  const offset = (page - 1) * pageSize;

  const filtered = (query) => {
    let next = paymentStatus ? query.eq("payment_status", paymentStatus) : query;
    if (paymentMethod) next = next.eq("payment_method", paymentMethod);
    return applyDateRange(next, from, to);
  };

  const { rows, total } = await readPage(
    () => filtered(supabase.from("orders").select(PAYMENT_ORDER_COLUMNS, { count: "exact" }))
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + pageSize - 1),
    (select) => filtered(select(supabase.from("orders"))),
    "payments_orders"
  );

  const records = await loadChildRows(
    supabase,
    "payments",
    PAYMENT_COLUMNS,
    rows.map((row) => row.id),
    "payments_records"
  );

  return {
    razorpayIntegrated: false,
    note: "Order payment status is stored with each order at checkout. "
      + "Payment records are individual payments; none are created automatically yet.",
    payments: rows.map((row) => ({
      order_id: row.id,
      order_number: row.order_number,
      customer_name: row.customer_name,
      fulfillment_type: row.fulfillment_type,
      order_status: row.order_status,
      created_at: row.created_at,
      orderPayment: {
        method: row.payment_method,
        status: row.payment_status,
        amount_paise: row.total_paise,
      },
      paymentRecords: records.complete
        ? (records.byOrderId.get(row.id) || []).map(toPaymentRecord)
        : null,
    })),
    paymentRecordsComplete: records.complete,
    filters: {
      paymentStatus: paymentStatus || null,
      paymentMethod: paymentMethod || null,
      from: from || null,
      to: to || null,
    },
    ...pageInfo(page, pageSize, total),
  };
}

function createPaymentsHandler(authorize, clock) {
  return createAdminGetHandler({ querySpec, handle: listPayments }, authorize, clock);
}

module.exports = createPaymentsHandler();
module.exports.createPaymentsHandler = createPaymentsHandler;
