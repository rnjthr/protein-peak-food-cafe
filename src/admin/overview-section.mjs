// Overview: today's summary, status counts and the five latest orders.
// Uses GET /api/admin/overview and GET /api/admin/orders (first page of 5).
import {
  badge,
  dataTable,
  emptyState,
  errorState,
  fill,
  h,
  loadingState,
  notice,
  pageHeader,
} from "./dom.mjs";
import {
  MISSING,
  ORDER_STATUS_LABELS,
  formatDateTime,
  formatLongDate,
  formatRupees,
  formatTime,
  itemsSummary,
  label,
} from "./format.mjs";
import { orderNumberCell } from "./orders-section.mjs";

const STATUSES = Object.keys(ORDER_STATUS_LABELS);
const RECENT_ORDER_COUNT = 5;

function count(value) {
  return Number.isSafeInteger(value) ? String(value) : MISSING;
}

function statCard({ title, value, caption, tone }) {
  return h("article", { class: `stat-card stat-card-${tone}` },
    h("p", { class: "stat-title", text: title }),
    h("p", { class: "stat-value", text: value }),
    h("p", { class: "stat-caption", text: caption }));
}

export function createOverviewSection({ api, openOrder, navigate }) {
  const header = pageHeader({
    id: "overview-title",
    title: "Overview",
    subtitle: "Today in India time",
    onRefresh: () => load(),
  });
  const cards = h("div", { class: "stat-grid", "aria-live": "polite" });
  const statusBody = h("div", { class: "panel-body" });
  const recentBody = h("div", { class: "panel-body panel-body-flush" });

  const element = h("section", { class: "dash-section", "aria-labelledby": "overview-title" },
    header.element,
    cards,
    h("div", { class: "overview-grid" },
      h("section", { class: "panel", "aria-labelledby": "overview-status-title" },
        h("header", { class: "panel-header" },
          h("h3", { id: "overview-status-title", class: "panel-title", text: "Today's orders by status" })),
        statusBody),
      h("section", { class: "panel", "aria-labelledby": "overview-recent-title" },
        h("header", { class: "panel-header" },
          h("h3", { id: "overview-recent-title", class: "panel-title", text: "Recent orders" }),
          h("button", {
            type: "button",
            class: "btn btn-ghost btn-small view-all-orders",
            onclick: () => navigate("orders"),
            text: "View all orders",
          })),
        recentBody)));

  let requestId = 0;

  function renderSummary(data) {
    const { today, allDates } = data;
    header.setSubtitle(`${formatLongDate(data.asOf)} · India time`);
    header.setMeta(`Updated ${formatTime(data.asOf)}`);
    fill(cards,
      statCard({ title: "Today's orders", value: count(today.orderCount), caption: "Placed today, any status", tone: "neutral" }),
      statCard({ title: "Pending orders", value: count(allDates.statusCounts.pending), caption: "Awaiting confirmation · all dates", tone: "pending" }),
      statCard({ title: "Preparing orders", value: count(allDates.statusCounts.preparing), caption: "In the kitchen · all dates", tone: "preparing" }),
      statCard({ title: "Completed today", value: count(today.statusCounts && today.statusCounts.completed), caption: "Placed and completed today", tone: "completed" }),
      statCard({
        title: "Order value today",
        value: today.orderValueComplete ? formatRupees(today.orderValuePaise) : "Not available",
        caption: "Excludes cancelled · not payments received",
        tone: "value",
      }));
    // Only a real limitation from the server is shown; nothing when it is null.
    if (typeof today.limitation === "string" && today.limitation !== "") {
      cards.appendChild(notice(today.limitation, "warning"));
    }

    if (!today.statusCounts) {
      fill(statusBody, notice("Status counts are not available.", "warning"));
      return;
    }
    fill(statusBody, h("ul", { class: "status-summary" }, STATUSES.map((status) =>
      h("li", { class: "status-summary-row" },
        badge("order", status, ORDER_STATUS_LABELS[status]),
        h("strong", { class: "status-summary-count", text: count(today.statusCounts[status]) })))));
  }

  function renderRecent(data) {
    if (data.orders.length === 0) {
      fill(recentBody, emptyState("No orders yet.", "The latest orders will appear here."));
      return;
    }
    // Warnings use the items already in this response; no extra requests.
    fill(recentBody, dataTable([
      { label: "Order", cell: (o) => orderNumberCell(o, data.itemsComplete, openOrder) },
      { label: "Customer", cell: (o) => o.customer_name || MISSING },
      { label: "Items", class: "col-wide", cell: (o) => itemsSummary(o.items) || MISSING },
      { label: "Amount", class: "col-number", cell: (o) => formatRupees(o.total_paise) },
      { label: "Status", cell: (o) => badge("order", o.order_status, label(ORDER_STATUS_LABELS, o.order_status)) },
      { label: "Created", cell: (o) => formatDateTime(o.created_at) },
    ], data.orders, { caption: "Recent orders", onRowClick: (o) => openOrder(o.id) }));
  }

  async function load() {
    const current = ++requestId;
    header.setMeta("Loading…");
    fill(cards, loadingState("Loading summary…"));
    fill(statusBody, loadingState("Loading…"));
    fill(recentBody, loadingState("Loading recent orders…"));

    const [summary, recent] = await Promise.allSettled([
      api.get("/api/admin/overview"),
      api.get("/api/admin/orders", { page: 1, pageSize: RECENT_ORDER_COUNT }),
    ]);
    if (current !== requestId) return;

    if (summary.status === "fulfilled") {
      renderSummary(summary.value);
    } else {
      header.setMeta("");
      fill(cards, errorState(summary.reason.message, load));
      fill(statusBody, emptyState("Not available", "The summary could not be loaded."));
    }
    if (recent.status === "fulfilled") renderRecent(recent.value);
    else fill(recentBody, errorState(recent.reason.message, load));
  }

  return {
    id: "overview",
    element,
    load,
    focus: () => header.heading.focus(),
    reset() {
      requestId += 1;
      fill(cards);
      fill(statusBody);
      fill(recentBody);
    },
  };
}
