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
import {
  CANCELLED,
  CANCEL_ONLY_INTEGRITY,
  REASON_MAX_LENGTH,
  REASON_MIN_LENGTH,
  isValidReason,
  reasonLength,
  statusActions,
} from "./status-actions.mjs";

const ORDER_STATUS_PATH = "/api/admin/order-status";
// Errors after which the order on screen may be out of date.
const RELOAD_STATUSES = new Set([0, 404, 409, 500, 502, 503, 504]);

function setDisabled(element, disabled) {
  if (disabled) element.setAttribute("disabled", "");
  else element.removeAttribute("disabled");
}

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

// Order detail in a modal dialog. An open order can be moved one step forward
// or cancelled with a reason; onOrderChanged() runs after the server may
// have changed an order, so the lists behind the dialog can reload.
export function createOrderDetail({ api, host, onOrderChanged = () => {} }) {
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

  // The "Change status" area. Each render gets its own busy flag, so one
  // click sends at most one request until the outcome is known.
  function statusPanel(order, check, flash) {
    const actions = statusActions(order.order_status);
    if (actions.kind === "unknown") return null;
    const statusLabel = label(ORDER_STATUS_LABELS, order.order_status);
    const heading = h("h3", { id: "status-change-title", tabindex: "-1", text: "Change status" });
    const message = h("div", { class: "status-change-message", "aria-live": "polite" },
      flash ? notice(flash) : null);
    const section = h("section", { class: "status-change", "aria-labelledby": "status-change-title" }, heading, message);

    if (actions.kind === "final") {
      return append(section, h("p", { class: "muted", text: `This order is ${statusLabel} and can no longer change.` }));
    }

    const loadId = requestId;
    let busy = false;
    const cancelOnly = CANCEL_ONLY_INTEGRITY.includes(check.status);
    const nextButton = h("button", { type: "button", class: "btn", text: actions.nextLabel, disabled: cancelOnly });
    const cancelButton = h("button", { type: "button", class: "btn btn-secondary", text: "Cancel order…" });
    const reasonInput = h("textarea", {
      id: "cancel-reason",
      name: "reason",
      rows: "3",
      maxlength: String(REASON_MAX_LENGTH),
      "aria-describedby": "cancel-reason-hint",
    });
    const counter = h("span", { id: "cancel-reason-hint", class: "muted small" });
    const confirmButton = h("button", { type: "submit", class: "btn btn-danger", text: "Confirm cancellation", disabled: true });
    const keepButton = h("button", { type: "button", class: "btn btn-ghost", text: "Keep order" });
    const cancelForm = h("form", { class: "cancel-form", hidden: true },
      h("label", { class: "field-label", for: "cancel-reason", text: "Reason for cancellation" }),
      reasonInput,
      counter,
      h("div", { class: "status-change-buttons" }, confirmButton, keepButton));
    const buttons = h("div", { class: "status-change-buttons" }, nextButton, cancelButton);

    function updateReason() {
      const length = reasonLength(reasonInput.value);
      counter.textContent = `${length} / ${REASON_MAX_LENGTH} characters (at least ${REASON_MIN_LENGTH})`;
      setDisabled(confirmButton, busy || !isValidReason(reasonInput.value));
    }

    function setBusy(value) {
      busy = value;
      section.setAttribute("aria-busy", value ? "true" : "false");
      setDisabled(nextButton, value || cancelOnly);
      setDisabled(cancelButton, value);
      setDisabled(keepButton, value);
      setDisabled(reasonInput, value);
      nextButton.textContent = value && cancelForm.hidden ? "Updating…" : actions.nextLabel;
      confirmButton.textContent = value && !cancelForm.hidden ? "Cancelling…" : "Confirm cancellation";
      updateReason();
    }

    function showError(error) {
      const status = error && typeof error.status === "number" ? error.status : 0;
      const text = error && typeof error.message === "string" && error.message
        ? error.message
        : "Could not confirm the change. Reload the order to see its current status.";
      fill(message,
        h("div", { class: "status-change-error", role: "alert" },
          h("p", { class: "notice notice-warning", text }),
          RELOAD_STATUSES.has(status)
            ? h("button", { type: "button", class: "btn btn-secondary btn-small", text: "Reload order", onclick: () => load(order.id) })
            : null));
    }

    async function submit(newStatus, reason) {
      if (busy) return;
      setBusy(true);
      fill(message);
      const payload = { orderId: order.id, expectedStatus: order.order_status, newStatus };
      if (newStatus === CANCELLED) payload.reason = reason;
      try {
        const result = await api.post(ORDER_STATUS_PATH, payload);
        onOrderChanged();
        if (loadId !== requestId) return;
        const updated = result && result.order && result.order.orderStatus;
        load(order.id, {
          flash: `Order #${order.order_number} is now ${label(ORDER_STATUS_LABELS, updated || newStatus)}.`,
        });
      } catch (error) {
        const status = error && typeof error.status === "number" ? error.status : 0;
        if (RELOAD_STATUSES.has(status)) onOrderChanged();
        if (loadId !== requestId) return;
        setBusy(false);
        showError(error);
      }
    }

    nextButton.addEventListener("click", () => submit(actions.next, null));
    cancelButton.addEventListener("click", () => {
      if (busy) return;
      cancelForm.hidden = false;
      buttons.hidden = true;
      updateReason();
      if (typeof reasonInput.focus === "function") reasonInput.focus();
    });
    keepButton.addEventListener("click", () => {
      if (busy) return;
      cancelForm.hidden = true;
      buttons.hidden = false;
      fill(message);
      if (typeof cancelButton.focus === "function") cancelButton.focus();
    });
    reasonInput.addEventListener("input", updateReason);
    cancelForm.addEventListener("submit", (event) => {
      event.preventDefault();
      if (busy || !isValidReason(reasonInput.value)) return;
      submit(CANCELLED, reasonInput.value);
    });

    updateReason();
    return append(section,
      cancelOnly ? notice("Only cancellation is allowed until the items are corrected.", "warning") : null,
      buttons,
      cancelForm);
  }

  function render(order, flash = null) {
    title.textContent = `Order #${order.order_number}`;
    const delivery = order.fulfillment_type === "delivery";
    const check = checkOrderIntegrity(order, { itemsComplete: order.itemsComplete });
    const panel = statusPanel(order, check, flash);
    fill(body,
      h("div", { class: "dialog-status" },
        badge("order", order.order_status, label(ORDER_STATUS_LABELS, order.order_status)),
        h("span", { class: "muted", text: `Placed ${formatDateTime(order.created_at)}` })),
      integrityAlert(check),
      panel,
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
      h("p", { class: "muted small", text: `Last updated ${formatDateTime(order.updated_at)}.` }),
    );
    if (flash) {
      const heading = body.querySelector("#status-change-title");
      if (heading && typeof heading.focus === "function") heading.focus();
    }
  }

  async function load(orderId, { flash = null } = {}) {
    const current = ++requestId;
    title.textContent = "Order";
    fill(body, loadingState("Loading order…"));
    try {
      const data = await api.get(`/api/admin/orders/${encodeURIComponent(orderId)}`);
      if (current === requestId) render(data.order, flash);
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
