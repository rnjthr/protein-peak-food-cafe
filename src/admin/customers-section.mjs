import {
  clear,
  dataTable,
  emptyState,
  errorState,
  h,
  inputField,
  loadingState,
  notice,
  pager,
  sectionHeader,
} from "./dom.mjs";
import { MISSING, formatDateTime, formatRupees } from "./format.mjs";

const PAGE_SIZE = 20;

export function createCustomersSection({ api, openOrder }) {
  const element = h("section", { class: "dash-section", "aria-labelledby": "customers-title" });
  let search = "";
  let page = 1;
  let requestId = 0;

  const form = h("form", { class: "filters", role: "search", onsubmit: (event) => {
    event.preventDefault();
    search = String(new FormData(form).get("q") || "").trim();
    page = 1;
    load();
  } },
  inputField("Search", "q", { placeholder: "Name or phone", maxlength: 50 }),
  h("div", { class: "filter-actions" },
    h("button", { type: "submit", class: "btn", text: "Search" }),
    h("button", { type: "button", class: "btn btn-secondary", text: "Clear", onclick: () => {
      form.reset();
      search = "";
      page = 1;
      load();
    } })));

  const results = h("div", { class: "section-body", "aria-live": "polite" });
  element.append(sectionHeader("Customers", "From orders · grouped by phone number as stored", () => load()), form, results);
  element.querySelector("h2").id = "customers-title";

  function customerCell(customer) {
    return h("div", { class: "cell-stack" },
      h("strong", { text: customer.name || MISSING }),
      customer.otherNames.length ? h("span", { class: "muted", text: `Also: ${customer.otherNames.join(", ")}` }) : null,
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
      customer.moreOrderCount > 0 ? h("span", { class: "muted", text: `+${customer.moreOrderCount} more` }) : null);
  }

  function render(data) {
    clear(results);
    if (!data.complete) {
      results.append(notice(data.limitation, "warning"));
      return;
    }
    results.append(notice(data.grouping.note));
    if (data.customers.length === 0) {
      results.append(emptyState(
        search ? "No customers match this search." : "No customers yet.",
        search ? "Try another name or phone number." : "Customers appear after their first order."
      ));
      return;
    }
    results.append(
      dataTable([
        { label: "Customer", cell: customerCell },
        { label: "Phone", cell: (c) => (c.hasPhone ? c.phone : "No phone number") },
        { label: "Orders", class: "col-number", cell: (c) => (c.cancelledOrderCount ? `${c.orderCount} (${c.cancelledOrderCount} cancelled)` : String(c.orderCount)) },
        { label: "Latest order", cell: (c) => formatDateTime(c.latestOrderAt) },
        { label: "Order value", class: "col-number", cell: (c) => formatRupees(c.orderValuePaise) },
        { label: "Related orders", class: "col-wide", cell: relatedOrders },
      ], data.customers, { caption: "Customers" }),
      pager({ ...data, noun: "customers", onChange: (next) => { page = next; load(); } }),
    );
  }

  async function load() {
    const current = ++requestId;
    clear(results).append(loadingState("Loading customers…"));
    try {
      const data = await api.get("/api/admin/customers", { q: search, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current === requestId) clear(results).append(errorState(error.message, load));
    }
  }

  return {
    id: "customers",
    element,
    load,
    reset() {
      requestId += 1;
      form.reset();
      search = "";
      page = 1;
      clear(results);
    },
  };
}
