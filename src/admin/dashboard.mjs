// The read-only admin dashboard shown after the server confirms admin access.
// Sections are independent modules; add a section by adding it to SECTIONS.
import { createCustomersSection } from "./customers-section.mjs";
import { createOrderDetail } from "./order-detail.mjs";
import { createOrdersSection } from "./orders-section.mjs";
import { createOverviewSection } from "./overview-section.mjs";
import { createPaymentsSection } from "./payments-section.mjs";

const SECTIONS = [
  createOverviewSection,
  createOrdersSection,
  createCustomersSection,
  createPaymentsSection,
];

// root: element the sections render into; nav: element with
// <button data-section="..."> children; userLabel: element for the email.
export function createDashboard({ root, nav, userLabel, api }) {
  let userId = null;
  let sections = null;
  let detail = null;
  let activeId = "overview";
  const loaded = new Set();

  const navButtons = [...nav.querySelectorAll("button[data-section]")];
  for (const button of navButtons) {
    button.addEventListener("click", () => activate(button.dataset.section));
  }

  function mount() {
    detail = createOrderDetail({ api, host: root });
    const context = { api, openOrder: (id) => detail.open(id) };
    sections = new Map(SECTIONS.map((create) => {
      const section = create(context);
      section.element.hidden = true;
      root.append(section.element);
      return [section.id, section];
    }));
  }

  function activate(id) {
    if (!sections || !sections.has(id)) return;
    activeId = id;
    for (const [sectionId, section] of sections) section.element.hidden = sectionId !== id;
    for (const button of navButtons) {
      if (button.dataset.section === id) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    if (!loaded.has(id)) {
      loaded.add(id);
      sections.get(id).load();
    }
  }

  // Removes every piece of customer data from the page.
  function destroy() {
    if (detail) detail.close();
    if (sections) for (const section of sections.values()) section.reset();
    root.replaceChildren();
    userLabel.textContent = "";
    sections = null;
    detail = null;
    userId = null;
    activeId = "overview";
    loaded.clear();
  }

  return {
    // Called each time admin access is confirmed. The same user keeps the
    // current view (for example after a token refresh); a different user gets
    // a fresh dashboard with no data from the previous one.
    show(user) {
      if (sections && user && user.id === userId) return;
      destroy();
      userId = user ? user.id : null;
      userLabel.textContent = (user && user.email) || "Administrator";
      mount();
      activate(activeId);
    },
    destroy,
  };
}
