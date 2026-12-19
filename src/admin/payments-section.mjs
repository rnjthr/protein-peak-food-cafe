import {
  badge,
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
  selectField,
} from "./dom.mjs";
import {
  MISSING,
  ORDER_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
  formatRupees,
  formatDateTime,
  label,
  paymentRecordText,
} from "./format.mjs";

const PAGE_SIZE = 20;
const NOTE =
  "Order payment status is what checkout saved with each order. Payment records are individual payments; "
  + "none are created automatically yet. Online payment (Razorpay) is not integrated, so “Paid” is never set automatically.";

export function createPaymentsSection({ api, openOrder }) {
  const element = h("section", { class: "dash-section", "aria-labelledby": "payments-title" });
  const filters = { paymentStatus: "", paymentMethod: "", from: "", to: "" };
  let page = 1;
  let requestId = 0;

  const form = h("form", { class: "filters", onsubmit: (event) => {
    event.preventDefault();
    const data = new FormData(form);
    for (const key of Object.keys(filters)) filters[key] = String(data.get(key) || "").trim();
    page = 1;
    load();
  } },
  selectField("Payment status", "paymentStatus", [["", "All"], ...Object.entries(PAYMENT_STATUS_LABELS)], ""),
  selectField("Method", "paymentMethod", [["", "All"], ...Object.entries(PAYMENT_METHOD_LABELS)], ""),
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
  element.append(sectionHeader("Payments", "Read-only · newest orders first", () => load()), notice(NOTE), form, results);
  element.querySelector("h2").id = "payments-title";

  function recordsCell(entry) {
    if (entry.paymentRecords === null) return h("span", { class: "muted", text: "Not available" });
    if (entry.paymentRecords.length === 0) return h("span", { class: "muted", text: "No payment records" });
    return h("ul", { class: "plain-list" }, entry.paymentRecords.map((record) =>
      h("li", { text: paymentRecordText(record) })));
  }

  function render(data) {
    clear(results);
    if (data.payments.length === 0) {
      results.append(emptyState(
        Object.values(filters).some(Boolean) ? "No orders match these filters." : "No orders yet.",
        null
      ));
      return;
    }
    results.append(
      data.paymentRecordsComplete ? null : notice("Payment records are too many to list on this page. Open an order to see them.", "warning"),
      dataTable([
        { label: "Order", cell: (p) => h("button", { type: "button", class: "link-button", onclick: () => openOrder(p.order_id), "aria-label": `View order ${p.order_number}`, text: `#${p.order_number}` }) },
        { label: "Customer", cell: (p) => p.customer_name || MISSING },
        { label: "Method", cell: (p) => label(PAYMENT_METHOD_LABELS, p.orderPayment.method) },
        { label: "Order payment status", cell: (p) => badge("payment", p.orderPayment.status, label(PAYMENT_STATUS_LABELS, p.orderPayment.status)) },
        { label: "Amount", class: "col-number", cell: (p) => formatRupees(p.orderPayment.amount_paise) },
        { label: "Payment records", class: "col-wide", cell: recordsCell },
        { label: "Order status", cell: (p) => badge("order", p.order_status, label(ORDER_STATUS_LABELS, p.order_status)) },
        { label: "Created", cell: (p) => formatDateTime(p.created_at) },
      ], data.payments, { caption: "Payments" }),
      pager({ ...data, noun: "orders", onChange: (next) => { page = next; load(); } }),
    );
  }

  async function load() {
    const current = ++requestId;
    clear(results).append(loadingState("Loading payments…"));
    try {
      const data = await api.get("/api/admin/payments", { ...filters, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current === requestId) clear(results).append(errorState(error.message, load));
    }
  }

  return {
    id: "payments",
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
