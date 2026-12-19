// Customers derived from orders, grouped by the phone number exactly as
// stored. Uses GET /api/admin/customers.
import {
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
} from "./dom.mjs";
import { MISSING, formatDateTime, formatRupees } from "./format.mjs";

const PAGE_SIZE = 20;

export function createCustomersSection({ api, openOrder }) {
  let search = "";
  let page = 1;
  let requestId = 0;

  const header = pageHeader({
    id: "customers-title",
    title: "Customers",
    subtitle: "Built from orders and grouped by phone number exactly as stored. Numbers written differently are listed separately.",
    onRefresh: () => load(),
  });
  const toolbar = filterToolbar({
    fields: [inputField("Search", "q", { placeholder: "Name or phone", maxlength: 50, className: "field-search" })],
    applyText: "Search",
    onApply: (values) => {
      search = values.q || "";
      page = 1;
      load();
    },
    onClear: () => {
      search = "";
      page = 1;
      load();
    },
  });
  const body = h("div", { class: "panel-body panel-body-flush", "aria-live": "polite" });
  const footer = h("footer", { class: "panel-footer" });
  const element = h("section", { class: "dash-section", "aria-labelledby": "customers-title" },
    header.element,
    h("div", { class: "panel" }, toolbar, body, footer));

  function customerCell(customer) {
    return h("div", { class: "cell-stack" },
      h("strong", { text: customer.name || MISSING }),
      customer.otherNames.length ? h("span", { class: "muted small", text: `Also: ${customer.otherNames.join(", ")}` }) : null,
      customer.linkedAccount ? h("span", { class: "tag", text: "Has account" }) : null);
  }

  function relatedOrders(customer) {
    return h("div", { class: "chip-row" },
      customer.recentOrders.map((order) => h("button", {
        type: "button",
        class: "chip",
        onclick: () => openOrder(order.id),
        "aria-label": `View order ${order.order_number}`,
        text: `#${order.order_number}`,
      })),
      customer.moreOrderCount > 0 ? h("span", { class: "muted small", text: `+${customer.moreOrderCount} more` }) : null);
  }

  function render(data) {
    if (!data.complete) {
      header.setMeta("");
      fill(body, notice(data.limitation, "warning"));
      fill(footer);
      return;
    }
    header.setMeta(`${data.total} ${data.total === 1 ? "customer" : "customers"}`);
    if (data.customers.length === 0) {
      fill(body, emptyState(
        search ? "No customers match this search." : "No customers yet.",
        search ? "Try another name or phone number." : "Customers appear after their first order."
      ));
      fill(footer, data.total > 0 ? pager({ ...data, noun: "customers", onChange: goTo }) : null);
      return;
    }
    fill(body, dataTable([
      { label: "Customer", cell: customerCell },
      { label: "Phone", class: "col-nowrap", cell: (c) => (c.hasPhone ? c.phone : "No phone number") },
      { label: "Orders", class: "col-number", cell: (c) => (c.cancelledOrderCount ? `${c.orderCount} (${c.cancelledOrderCount} cancelled)` : String(c.orderCount)) },
      { label: "Order value", class: "col-number", cell: (c) => formatRupees(c.orderValuePaise) },
      { label: "Latest order", class: "col-nowrap", cell: (c) => formatDateTime(c.latestOrderAt) },
      { label: "Related orders", class: "col-wide", cell: relatedOrders },
    ], data.customers, { caption: "Customers" }));
    fill(footer, pager({ ...data, noun: "customers", onChange: goTo }));
  }

  function goTo(nextPage) {
    page = nextPage;
    load();
  }

  async function load() {
    const current = ++requestId;
    header.setMeta("Loading…");
    fill(body, loadingState("Loading customers…"));
    fill(footer);
    try {
      const data = await api.get("/api/admin/customers", { q: search, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current !== requestId) return;
      header.setMeta("");
      fill(body, errorState(error.message, load));
    }
  }

  return {
    id: "customers",
    element,
    load,
    focus: () => header.heading.focus(),
    reset() {
      requestId += 1;
      toolbar.reset();
      search = "";
      page = 1;
      fill(body);
      fill(footer);
    },
  };
}
