import { badge, clear, errorState, h, loadingState, notice, sectionHeader } from "./dom.mjs";
import { MISSING, ORDER_STATUS_LABELS, formatLongDate, formatRupees, formatTime } from "./format.mjs";

const STATUSES = Object.keys(ORDER_STATUS_LABELS);

function card(title, value, caption, tone) {
  return h("article", { class: `stat-card${tone ? ` stat-card-${tone}` : ""}` },
    h("h3", { class: "stat-title", text: title }),
    h("p", { class: "stat-value", text: value }),
    caption ? h("p", { class: "stat-caption", text: caption }) : null);
}

function count(value) {
  return Number.isSafeInteger(value) ? String(value) : MISSING;
}

export function createOverviewSection({ api }) {
  const element = h("section", { class: "dash-section", "aria-labelledby": "overview-title" });
  let requestId = 0;

  function render(data) {
    const { today, allDates } = data;
    const valueText = today.orderValueComplete ? formatRupees(today.orderValuePaise) : "Not available";
    clear(element).append(
      sectionHeader("Overview", `${formatLongDate(data.asOf)} · India time · updated ${formatTime(data.asOf)}`, load),
      h("div", { class: "stat-grid" },
        card("Today's orders", count(today.orderCount), "Placed today, all statuses"),
        card("Pending", count(allDates.statusCounts.pending), "Waiting to be confirmed · all dates", "pending"),
        card("Preparing", count(allDates.statusCounts.preparing), "In the kitchen · all dates", "preparing"),
        card("Completed today", count(today.statusCounts && today.statusCounts.completed), "Finished orders placed today", "completed"),
        card("Order value today", valueText, "Excludes cancelled orders. Not payments received.", "value")),
      today.limitation ? notice(today.limitation, "warning") : null,
      notice(today.orderValueNote),
      today.statusCounts
        ? h("div", { class: "status-breakdown" },
          h("h3", { text: "Today by status" }),
          h("ul", { class: "status-list" }, STATUSES.map((status) =>
            h("li", null, badge("order", status, ORDER_STATUS_LABELS[status]), h("strong", { text: count(today.statusCounts[status]) })))))
        : null,
    );
    element.querySelector("h2").id = "overview-title";
  }

  async function load() {
    const current = ++requestId;
    clear(element).append(sectionHeader("Overview", null, null), loadingState("Loading overview…"));
    element.querySelector("h2").id = "overview-title";
    try {
      const data = await api.get("/api/admin/overview");
      if (current === requestId) render(data);
    } catch (error) {
      if (current !== requestId) return;
      clear(element).append(sectionHeader("Overview", null, null), errorState(error.message, load));
      element.querySelector("h2").id = "overview-title";
    }
  }

  return {
    id: "overview",
    element,
    load,
    reset() {
      requestId += 1;
      clear(element);
    },
  };
}
