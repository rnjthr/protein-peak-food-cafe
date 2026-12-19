// GET /api/admin/overview (admin only, read-only)
// Today's order counts and order value (Asia/Kolkata day, by created_at),
// plus order counts by status across all dates.
const {
  MAX_AGGREGATE_ROWS,
  ORDER_STATUSES,
  countRows,
  createAdminGetHandler,
  kolkataDate,
  kolkataDayStart,
  readAllRows,
  sumPaise,
} = require("../../lib/admin-api");

const DAY_MS = 24 * 60 * 60 * 1000;

const ORDER_VALUE_NOTE =
  "Order value is the total of today's orders that are not cancelled. "
  + "It is not money collected: an order is not paid just because it exists.";

function emptyStatusCounts() {
  return Object.fromEntries(ORDER_STATUSES.map((status) => [status, 0]));
}

async function overview({ supabase, now }) {
  const date = kolkataDate(now);
  const dayStart = kolkataDayStart(date).toISOString();
  const dayEnd = new Date(kolkataDayStart(date).getTime() + DAY_MS).toISOString();
  // Upper bound: orders created after this request started are not counted,
  // so every number below describes the same moment.
  const asOf = now.toISOString();

  const todayQuery = (columns, options) => supabase
    .from("orders")
    .select(columns, options)
    .gte("created_at", dayStart)
    .lt("created_at", dayEnd)
    .lte("created_at", asOf);

  const [todayRows, ...allDateCounts] = await Promise.all([
    readAllRows(
      (from, to) => todayQuery("id,order_status,total_paise", { count: "exact" })
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
      "overview_today"
    ),
    ...ORDER_STATUSES.map((status) => countRows(
      (select) => select(supabase.from("orders")).eq("order_status", status).lte("created_at", asOf),
      "overview_status_count"
    )),
  ]);

  const allDates = { statusCounts: emptyStatusCounts() };
  ORDER_STATUSES.forEach((status, index) => {
    allDates.statusCounts[status] = allDateCounts[index];
  });

  const today = {
    orderCount: null,
    statusCounts: null,
    orderValuePaise: null,
    orderValueComplete: false,
    orderValueNote: ORDER_VALUE_NOTE,
    limitation: null,
  };

  if (todayRows.complete) {
    const statusCounts = emptyStatusCounts();
    for (const row of todayRows.rows) {
      if (Object.hasOwn(statusCounts, row.order_status)) statusCounts[row.order_status] += 1;
    }
    const value = sumPaise(
      todayRows.rows.filter((row) => row.order_status !== "cancelled").map((row) => row.total_paise)
    );
    today.orderCount = todayRows.rows.length;
    today.statusCounts = statusCounts;
    today.orderValuePaise = value;
    today.orderValueComplete = value !== null;
    if (value === null) {
      today.limitation = "Order value could not be calculated reliably from the stored amounts.";
    }
  } else {
    // Too many rows to add up safely (or the data changed while reading):
    // report exact counts only and no order value.
    const counts = await Promise.all(ORDER_STATUSES.map((status) => countRows(
      (select) => select(supabase.from("orders"))
        .gte("created_at", dayStart)
        .lt("created_at", dayEnd)
        .lte("created_at", asOf)
        .eq("order_status", status),
      "overview_today_status_count"
    )));
    today.statusCounts = emptyStatusCounts();
    ORDER_STATUSES.forEach((status, index) => {
      today.statusCounts[status] = counts[index];
    });
    today.orderCount = counts.reduce((sum, count) => sum + count, 0);
    today.limitation =
      `Today's order value is not shown because it would need more than ${MAX_AGGREGATE_ROWS} `
      + "orders to be read, or orders changed while it was being calculated. Counts are exact.";
  }

  return { date, timeZone: "Asia/Kolkata", asOf, today, allDates };
}

function createOverviewHandler(authorize, clock) {
  return createAdminGetHandler({ querySpec: {}, handle: overview }, authorize, clock);
}

module.exports = createOverviewHandler();
module.exports.createOverviewHandler = createOverviewHandler;
