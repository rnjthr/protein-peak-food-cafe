// Read-only order queries shared by the admin API endpoints. Every function
// takes the user-scoped Supabase client returned by requireAdmin(), so the
// existing row-level security policies decide what can be read. Nothing here
// inserts, updates, deletes or calls a database function.
const {
  DATABASE_PAGE_SIZE,
  QueryValidationError,
  assertResult,
  kolkataDateRange,
} = require("./admin-api");

// Columns verified against the schema (supabase/staging/001_baseline.sql and
// the guest-order migration, which added preferred_time and customer_notes).
const ORDER_COLUMNS = [
  "id",
  "order_number",
  "customer_id",
  "customer_name",
  "customer_phone",
  "fulfillment_type",
  "delivery_address",
  "preferred_time",
  "customer_notes",
  "subtotal_paise",
  "total_paise",
  "payment_method",
  "payment_status",
  "order_status",
  "created_at",
  "updated_at",
].join(",");

// order_items has no product_id column: the canonical item name is stored.
const ORDER_ITEM_COLUMNS = [
  "id",
  "order_id",
  "item_name",
  "quantity",
  "unit_price_paise",
  "customisations",
  "created_at",
].join(",");

const PAYMENT_COLUMNS = [
  "id",
  "order_id",
  "provider",
  "provider_order_id",
  "provider_payment_id",
  "payment_method",
  "status",
  "amount_paise",
  "created_at",
  "updated_at",
].join(",");

const MAX_ORDER_NUMBER_DIGITS = 15;

// Applies an inclusive Asia/Kolkata date range to orders.created_at.
function applyDateRange(query, from, to) {
  const { start, end } = kolkataDateRange(from, to);
  let filtered = query;
  if (start) filtered = filtered.gte("created_at", start.toISOString());
  if (end) filtered = filtered.lt("created_at", end.toISOString());
  return filtered;
}

// Search by order number or phone digits, or by part of the customer name.
// The value has already passed searchParam(): only letters, digits, spaces
// and . ' - can appear, so it cannot alter the filter syntax.
function applySearch(query, search) {
  if (!search) return query;
  if (/^[0-9]+$/.test(search)) {
    if (search.length > MAX_ORDER_NUMBER_DIGITS) {
      throw new QueryValidationError("Search numbers may have at most 15 digits.");
    }
    return query.or(`order_number.eq.${search},customer_phone.like.*${search}*`);
  }
  return query.ilike("customer_name", `%${search}%`);
}

// Loads rows of a child table for a page of orders in one request, in a
// stable order. Resolves { complete, byOrderId }; complete is false when the
// page has more child rows than one database page, in which case no partial
// data is returned.
async function loadChildRows(supabase, table, columns, orderIds, stage) {
  const byOrderId = new Map(orderIds.map((id) => [id, []]));
  if (orderIds.length === 0) return { complete: true, byOrderId };
  const result = assertResult(
    await supabase
      .from(table)
      .select(columns, { count: "exact" })
      .in("order_id", orderIds)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(0, DATABASE_PAGE_SIZE - 1),
    stage
  );
  if (!Array.isArray(result.data) || !Number.isSafeInteger(result.count)) {
    return { complete: false, byOrderId: new Map() };
  }
  if (result.count !== result.data.length) {
    return { complete: false, byOrderId: new Map() };
  }
  for (const row of result.data) {
    if (byOrderId.has(row.order_id)) byOrderId.get(row.order_id).push(row);
  }
  return { complete: true, byOrderId };
}

function toItem(row) {
  return {
    id: row.id,
    item_name: row.item_name,
    quantity: row.quantity,
    unit_price_paise: row.unit_price_paise,
    customisations:
      row.customisations && typeof row.customisations === "object" && !Array.isArray(row.customisations)
        ? row.customisations
        : {},
  };
}

function toPaymentRecord(row) {
  return {
    id: row.id,
    provider: row.provider,
    provider_order_id: row.provider_order_id,
    provider_payment_id: row.provider_payment_id,
    payment_method: row.payment_method,
    status: row.status,
    amount_paise: row.amount_paise,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

module.exports = {
  ORDER_COLUMNS,
  ORDER_ITEM_COLUMNS,
  PAYMENT_COLUMNS,
  applyDateRange,
  applySearch,
  loadChildRows,
  toItem,
  toPaymentRecord,
};
