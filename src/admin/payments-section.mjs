// Payments (read-only): the payment details saved with each order, kept
// apart from individual payment records. Uses GET /api/admin/payments.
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
} from "./dom.mjs";
import {
  MISSING,
  ORDER_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
  formatDateTime,
  formatRupees,
  label,
  paymentRecordText,
} from "./format.mjs";

const PAGE_SIZE = 20;
const EMPTY_FILTERS = Object.freeze({ paymentStatus: "", paymentMethod: "", from: "", to: "" });

export const PAYMENTS_EXPLANATION =
  "Order payment status is the status saved with each order at checkout. Payment records are "
  + "individual payments, and none are created automatically yet. Online payment (Razorpay) is "
  + "not integrated, so no order is marked paid automatically and pending amounts are not money received.";

export function createPaymentsSection({ api, openOrder }) {
  let filters = { ...EMPTY_FILTERS };
  let page = 1;
  let requestId = 0;

  const header = pageHeader({
    id: "payments-title",
    title: "Payments",
    subtitle: "Payment details for each order, newest first. Read-only.",
    onRefresh: () => load(),
  });
  const toolbar = filterToolbar({
    fields: [
      selectField("Payment status", "paymentStatus", [["", "All statuses"], ...Object.entries(PAYMENT_STATUS_LABELS)], ""),
      selectField("Method", "paymentMethod", [["", "All methods"], ...Object.entries(PAYMENT_METHOD_LABELS)], ""),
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
  const element = h("section", { class: "dash-section", "aria-labelledby": "payments-title" },
    header.element,
    h("div", { class: "panel" },
      h("div", { class: "panel-intro" }, notice(PAYMENTS_EXPLANATION)),
      toolbar,
      body,
      footer));

  function recordsCell(entry) {
    if (entry.paymentRecords === null) return h("span", { class: "muted", text: "Not available" });
    if (entry.paymentRecords.length === 0) return h("span", { class: "muted no-records", text: "No payment records" });
    return h("ul", { class: "plain-list" }, entry.paymentRecords.map((record) =>
      h("li", { text: paymentRecordText(record) })));
  }

  function goTo(nextPage) {
    page = nextPage;
    load();
  }

  function render(data) {
    header.setMeta(`${data.total} ${data.total === 1 ? "order" : "orders"}`);
    if (data.payments.length === 0) {
      fill(body, emptyState(
        Object.values(filters).some(Boolean) ? "No orders match these filters." : "No orders yet.",
        null
      ));
      fill(footer, data.total > 0 ? pager({ ...data, noun: "orders", onChange: goTo }) : null);
      return;
    }
    fill(body,
      data.paymentRecordsComplete ? null : notice("Payment records are too many to list on this page. Open an order to see them.", "warning"),
      dataTable([
        { label: "Order", cell: (p) => h("button", { type: "button", class: "link-button", onclick: () => openOrder(p.order_id), "aria-label": `View order ${p.order_number}`, text: `#${p.order_number}` }) },
        { label: "Customer", cell: (p) => p.customer_name || MISSING },
        { label: "Method", cell: (p) => label(PAYMENT_METHOD_LABELS, p.orderPayment.method) },
        { label: "Order payment status", cell: (p) => badge("payment", p.orderPayment.status, label(PAYMENT_STATUS_LABELS, p.orderPayment.status)) },
        { label: "Amount", class: "col-number", cell: (p) => formatRupees(p.orderPayment.amount_paise) },
        { label: "Payment records", class: "col-wide", cell: recordsCell },
        { label: "Order status", cell: (p) => badge("order", p.order_status, label(ORDER_STATUS_LABELS, p.order_status)) },
        { label: "Created", class: "col-nowrap", cell: (p) => formatDateTime(p.created_at) },
      ], data.payments, { caption: "Payments", onRowClick: (p) => openOrder(p.order_id) }));
    fill(footer, pager({ ...data, noun: "orders", onChange: goTo }));
  }

  async function load() {
    const current = ++requestId;
    header.setMeta("Loading…");
    fill(body, loadingState("Loading payments…"));
    fill(footer);
    try {
      const data = await api.get("/api/admin/payments", { ...filters, page, pageSize: PAGE_SIZE });
      if (current === requestId) render(data);
    } catch (error) {
      if (current !== requestId) return;
      header.setMeta("");
      fill(body, errorState(error.message, load));
    }
  }

  return {
    id: "payments",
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
