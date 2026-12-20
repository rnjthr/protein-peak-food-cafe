// Orders: search, status and date filters, table and pagination.
// Uses GET /api/admin/orders. Select an order to open its detail.
import {
  badge,
  dataTable,
  emptyState,
  errorState,
  filterToolbar,
  fill,
  h,
  inputField,
  loadingState,
  notice,
  pageHeader,
  pager,
  selectField,
  warningBadge,
} from "./dom.mjs";
import { checkOrderIntegrity } from "./integrity.mjs";
import {
  FULFILLMENT_LABELS,
  MISSING,
  ORDER_STATUS_LABELS,
  formatDateTime,
  formatRupees,
  itemsSummary,
  label,
  totalQuantity,
} from "./format.mjs";

const PAGE_SIZE = 20;
const EMPTY_FILTERS = Object.freeze({ q: "", status: "", from: "", to: "" });

// Order number button, plus a warning badge when the order's complete item
// data does not add up. An unverifiable page is explained once, above the table.
export function orderNumberCell(order, itemsComplete, openOrder) {
  const check = checkOrderIntegrity(order, { itemsComplete });
  return h("div", { class: "order-cell" },
    h("button", { type: "button", class: "link-button", onclick: () => openOrder(order.id), "aria-label": `View order ${order.order_number}`, text: `#${order.order_number}` }),
    check.warning && check.status !== "unverified" ? warningBadge(check.badge, check.title) : null);
}

export function createOrdersSection({ api, openOrder }) {
  const orderCell = (order, itemsComplete) => orderNumberCell(order, itemsComplete, openOrder);
  let filters = { ...EMPTY_FILTERS };
  let page = 1;
  let requestId = 0;

  const header = pageHeader({
    id: "orders-title",
    title: "Orders",
    subtitle: "All orders, newest first. Select an order to see its details.",
    onRefresh: () => load(),
  });
  const toolbar = filterToolbar({
    fields: [
      inputField("Search", "q", { placeholder: "Order #, phone or name", maxlength: 50, className: "field-search" }),
      selectField("Status", "status", [["", "All statuses"], ...Object.entries(ORDER_STATUS_LABELS)], ""),
      inputField("From", "from", { type: "date" }),
      inputField("To", "to", { type: "date" }),
    ],
    onApply: (values) => {
      filters = { ...EMPTY_FILTERS, ...values };
      page = 1;
      load();
    },
    onClear: () => {
      filters = { ...EMPTY_FILTERS };
      page = 1;
      load();
    },
  });
  const body = h("div", { class: "panel-body panel-body-flush", "aria-live": "polite" });
  const footer = h("footer", { class: "panel-footer" });
  const element = h("section", { class: "dash-section", "aria-labelledby": "orders-title" },
    header.element,
    h("div", { class: "panel" }, toolbar, body, footer));

  function goTo(nextPage) {
    page = nextPage;
    load();
  }

  function render(data) {
    header.setMeta(`${data.total} ${data.total === 1 ? "order" : "orders"}`);
    if (data.orders.length === 0) {
      const filtered = Object.values(filters).some(Boolean);
      fill(body, emptyState(
        filtered ? "No orders match these filters." : "No orders yet.",
        filtered ? "Try clearing the filters or choosing other dates." : "New orders will appear here."
      ));
      fill(footer, data.total > 0 ? pager({ ...data, noun: "orders", onChange: goTo }) : null);
      return;
    }
    fill(body,
      data.itemsComplete ? null : notice("Unable to verify item totals on this page: it has too many items to list. Open an order to see and check its items.", "warning"),
      dataTable([
        { label: "Order", cell: (o) => orderCell(o, data.itemsComplete) },
        { label: "Customer", cell: (o) => o.customer_name || MISSING },
        { label: "Phone", class: "col-nowrap", cell: (o) => o.customer_phone || MISSING },
        { label: "Items", class: "col-wide", cell: (o) => itemsSummary(o.items) || MISSING },
        { label: "Qty", class: "col-number", cell: (o) => String(totalQuantity(o.items) ?? MISSING) },
        { label: "Total", class: "col-number", cell: (o) => formatRupees(o.total_paise) },
        { label: "Type", cell: (o) => label(FULFILLMENT_LABELS, o.fulfillment_type) },
        { label: "Preferred time", cell: (o) => o.preferred_time || MISSING },
        { label: "Status", cell: (o) => badge("order", o.order_status, label(ORDER_STATUS_LABELS, o.order_status)) },
        { label: "Created", class: "col-nowrap", cell: (o) => formatDateTime(o.created_at) },
      ], data.orders, { caption: "Orders", onRowClick: (o) => openOrder(o.id) }));
    fill(footer, pager({ ...data, noun: "orders", onChange: goTo }));
  }

  async function load() {
    const current = ++requestId;
    header.setMeta("Loading…");
    fill(body, loadingState("Loading orders…"));
    fill(footer);
    try {
      const data = await api.get("/api/admin/orders", { ...filters, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current !== requestId) return;
      header.setMeta("");
      fill(body, errorState(error.message, load));
    }
  }

  return {
    id: "orders",
    element,
    load,
    focus: () => header.heading.focus(),
    reset() {
      requestId += 1;
      toolbar.reset();
      filters = { ...EMPTY_FILTERS };
      page = 1;
      fill(body);
      fill(footer);
    },
  };
}
