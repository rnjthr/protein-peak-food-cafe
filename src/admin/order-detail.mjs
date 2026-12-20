import { append, badge, dataTable, errorState, fill, h, loadingState, notice } from "./dom.mjs";
import {
  FULFILLMENT_LABELS,
  MISSING,
  ORDER_STATUS_LABELS,
  PAYMENT_METHOD_LABELS,
  PAYMENT_STATUS_LABELS,
  describeCustomisations,
  formatDateTime,
  formatRupees,
  itemQuantity,
  label,
  lineTotalPaise,
  paymentRecordText,
} from "./format.mjs";
import { checkOrderIntegrity } from "./integrity.mjs";

// Prominent integrity warning; nothing for a consistent order. The stored
// subtotal and total are shown as stored, never replaced by the item total.
export function integrityAlert(check) {
  if (!check.warning) return null;
  const difference = check.differencePaise;
  return h("section", { class: `integrity-alert integrity-${check.status}`, "aria-labelledby": "integrity-alert-title" },
    h("p", { id: "integrity-alert-title", class: "integrity-alert-title" },
      h("span", { class: "integrity-badge-icon", "aria-hidden": "true", text: "!" }),
      h("strong", { text: check.title })),
    h("p", { class: "integrity-alert-detail", text: check.explanation }),
    detailList([
      check.subtotalPaise !== null ? ["Stored order subtotal", formatRupees(check.subtotalPaise)] : null,
      check.itemTotalPaise !== null ? ["Calculated item total", formatRupees(check.itemTotalPaise)] : null,
      check.status === "mismatch" && difference !== null
        ? ["Difference", `${formatRupees(Math.abs(difference))} ${difference > 0 ? "more" : "less"} than the subtotal`]
        : null,
      check.itemCount !== null && check.status !== "unverified" ? ["Item records", String(check.itemCount)] : null,
    ]));
}

function detailList(entries) {
  return h("dl", { class: "detail-list" }, entries
    .filter(Boolean)
    .map(([term, value]) => [h("dt", { text: term }), h("dd", null, value)]));
}

// Read-only order detail in a modal dialog.
export function createOrderDetail({ api, host }) {
  const body = h("div", { class: "dialog-body", "aria-live": "polite" });
  const title = h("h2", { id: "order-dialog-title", text: "Order" });
  const dialog = h("dialog", { class: "order-dialog", "aria-labelledby": "order-dialog-title" },
    h("header", { class: "dialog-header" },
      title,
      h("button", { type: "button", class: "btn btn-secondary", text: "Close", onclick: () => dialog.close() })),
    body);
  append(host, dialog);

  let requestId = 0;
  let returnFocus = null;
  dialog.addEventListener("close", () => {
    requestId += 1;
    fill(body);
    if (returnFocus && typeof returnFocus.focus === "function") returnFocus.focus();
    returnFocus = null;
  });

  function itemsTable(items) {
    return dataTable([
      { label: "Item", class: "col-wide", cell: (item) => h("div", { class: "cell-stack" },
        h("strong", { text: item.item_name || MISSING }),
        describeCustomisations(item.customisations).map((line) => h("span", { class: "muted", text: line }))) },
      { label: "Qty", class: "col-number", cell: (item) => itemQuantity(item) },
      { label: "Unit price", class: "col-number", cell: (item) => formatRupees(item.unit_price_paise) },
      { label: "Line total", class: "col-number", cell: (item) => formatRupees(lineTotalPaise(item.quantity, item.unit_price_paise)) },
    ], items, { caption: "Items" });
  }

  function render(order) {
    title.textContent = `Order #${order.order_number}`;
    const delivery = order.fulfillment_type === "delivery";
    fill(body,
      h("div", { class: "dialog-status" },
        badge("order", order.order_status, label(ORDER_STATUS_LABELS, order.order_status)),
        h("span", { class: "muted", text: `Placed ${formatDateTime(order.created_at)}` })),
      integrityAlert(checkOrderIntegrity(order, { itemsComplete: order.itemsComplete })),
      h("div", { class: "detail-grid" },
        h("section", null,
          h("h3", { text: "Customer" }),
          detailList([
            ["Name", order.customer_name || MISSING],
            ["Phone", order.customer_phone || MISSING],
            ["Account", order.customer_id ? "Linked customer account" : "Guest order"],
          ])),
        h("section", null,
          h("h3", { text: "Fulfilment" }),
          detailList([
            ["Type", label(FULFILLMENT_LABELS, order.fulfillment_type)],
            delivery ? ["Delivery address", order.delivery_address || MISSING] : null,
            ["Preferred time", order.preferred_time || MISSING],
            ["Notes", order.customer_notes || "None"],
          ]))),
      h("section", null,
        h("h3", { text: "Items" }),
        order.items === null
          ? notice("This order has too many items to show.", "warning")
          : order.items.length === 0
            ? notice("No items are stored for this order.", "warning")
            : itemsTable(order.items),
        detailList([
          ["Subtotal", formatRupees(order.subtotal_paise)],
          ["Total", h("strong", { text: formatRupees(order.total_paise) })],
        ])),
      h("section", null,
        h("h3", { text: "Payment" }),
        detailList([
          ["Method", label(PAYMENT_METHOD_LABELS, order.payment_method)],
          ["Order payment status", badge("payment", order.payment_status, label(PAYMENT_STATUS_LABELS, order.payment_status))],
        ]),
        h("h4", { text: "Payment records" }),
        order.paymentRecords === null
          ? notice("Payment records could not all be loaded.", "warning")
          : order.paymentRecords.length === 0
            ? h("p", { class: "muted", text: "No payment records. Online payment is not integrated yet." })
            : h("ul", { class: "plain-list" }, order.paymentRecords.map((record) =>
              h("li", { text: `${paymentRecordText(record)} · ${formatDateTime(record.created_at)}` })))),
      h("p", { class: "muted small", text: `Last updated ${formatDateTime(order.updated_at)}. Status changes are not available in this version.` }),
    );
  }

  async function load(orderId) {
    const current = ++requestId;
    title.textContent = "Order";
    fill(body, loadingState("Loading order…"));
    try {
      const data = await api.get(`/api/admin/orders/${encodeURIComponent(orderId)}`);
      if (current === requestId) render(data.order);
    } catch (error) {
      if (current === requestId) fill(body, errorState(error.message, () => load(orderId)));
    }
  }

  return {
    open(orderId) {
      returnFocus = document.activeElement;
      if (!dialog.open) dialog.showModal();
      load(orderId);
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
