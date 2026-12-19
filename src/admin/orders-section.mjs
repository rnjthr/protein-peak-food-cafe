import {
  badge,
  clear,
  dataTable,
  emptyState,
  errorState,
  h,
  inputField,
  loadingState,
  pager,
  sectionHeader,
  selectField,
} from "./dom.mjs";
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

export function createOrdersSection({ api, openOrder }) {
  const element = h("section", { class: "dash-section", "aria-labelledby": "orders-title" });
  const filters = { q: "", status: "", from: "", to: "" };
  let page = 1;
  let requestId = 0;

  const form = h("form", { class: "filters", role: "search", onsubmit: (event) => {
    event.preventDefault();
    const data = new FormData(form);
    for (const key of Object.keys(filters)) filters[key] = String(data.get(key) || "").trim();
    page = 1;
    load();
  } },
  inputField("Search", "q", { placeholder: "Order #, phone or name", maxlength: 50 }),
  selectField("Status", "status", [["", "All statuses"], ...Object.entries(ORDER_STATUS_LABELS)], ""),
  inputField("From", "from", { type: "date" }),
  inputField("To", "to", { type: "date" }),
  h("div", { class: "filter-actions" },
    h("button", { type: "submit", class: "btn", text: "Apply" }),
    h("button", { type: "button", class: "btn btn-secondary", text: "Clear", onclick: () => {
      form.reset();
      for (const key of Object.keys(filters)) filters[key] = "";
      page = 1;
      load();
    } })));

  const results = h("div", { class: "section-body", "aria-live": "polite" });
  element.append(sectionHeader("Orders", "Newest first · read-only", () => load()), form, results);
  element.querySelector("h2").id = "orders-title";

  function orderButton(order) {
    return h("button", {
      type: "button",
      class: "link-button",
      onclick: () => openOrder(order.id),
      "aria-label": `View order ${order.order_number}`,
      text: `#${order.order_number}`,
    });
  }

  function render(data) {
    if (data.orders.length === 0) {
      const filtered = Object.values(filters).some(Boolean);
      clear(results).append(emptyState(
        filtered ? "No orders match these filters." : "No orders yet.",
        filtered ? "Try clearing the filters or choosing other dates." : "New orders will appear here."
      ));
      if (data.total > 0) results.append(pager({ ...data, noun: "orders", onChange: goTo }));
      return;
    }
    const table = dataTable([
      { label: "Order", cell: orderButton },
      { label: "Customer", cell: (o) => o.customer_name || MISSING },
      { label: "Phone", cell: (o) => o.customer_phone || MISSING },
      { label: "Items", class: "col-wide", cell: (o) => itemsSummary(o.items) ?? "Not available" },
      { label: "Qty", class: "col-number", cell: (o) => String(totalQuantity(o.items) ?? MISSING) },
      { label: "Total", class: "col-number", cell: (o) => formatRupees(o.total_paise) },
      { label: "Type", cell: (o) => label(FULFILLMENT_LABELS, o.fulfillment_type) },
      { label: "Preferred time", cell: (o) => o.preferred_time || MISSING },
      { label: "Status", cell: (o) => badge("order", o.order_status, label(ORDER_STATUS_LABELS, o.order_status)) },
      { label: "Created", cell: (o) => formatDateTime(o.created_at) },
    ], data.orders, { caption: "Orders" });
    clear(results).append(
      data.itemsComplete ? null : h("p", { class: "notice notice-warning", text: "Items are too many to list on this page. Open an order to see its items." }),
      table,
      pager({ ...data, noun: "orders", onChange: goTo }),
    );
  }

  function goTo(nextPage) {
    page = nextPage;
    load();
  }

  async function load() {
    const current = ++requestId;
    clear(results).append(loadingState("Loading orders…"));
    try {
      const data = await api.get("/api/admin/orders", { ...filters, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current === requestId) clear(results).append(errorState(error.message, load));
    }
  }

  return {
    id: "orders",
    element,
    load,
    reset() {
      requestId += 1;
      form.reset();
      for (const key of Object.keys(filters)) filters[key] = "";
      page = 1;
      clear(results);
    },
  };
}
