// The admin dashboard shown after the server confirms admin access. It only
// reads, except for order status changes made from the order dialog.
//
// One section is visible at a time. A section is created and loaded the first
// time it is opened, then kept (hidden) so its filters and page survive
// switching away and back. Opening an order detail is an overlay and does not
// change the active section. Add a section by adding it to SECTION_FACTORIES
// and giving it a sidebar button with the same data-section value.
import { createCustomersSection } from "./customers-section.mjs";
import { createOrderDetail } from "./order-detail.mjs";
import { createOrdersSection } from "./orders-section.mjs";
import { createOverviewSection } from "./overview-section.mjs";
import { createPaymentsSection } from "./payments-section.mjs";

export const SECTION_FACTORIES = Object.freeze({
  overview: createOverviewSection,
  orders: createOrdersSection,
  customers: createCustomersSection,
  payments: createPaymentsSection,
});

export const DEFAULT_SECTION = "overview";

// root: element the sections render into; nav: element with
// <button data-section="..."> children; userLabel: element for the email.
export function createDashboard({ root, nav, userLabel, api }) {
  let userId = null;
  let mounted = false;
  let detail = null;
  let activeId = DEFAULT_SECTION;
  const sections = new Map();

  const navButtons = [...nav.querySelectorAll("button[data-section]")];
  for (const button of navButtons) {
    button.addEventListener("click", () => {
      navigate(button.dataset.section, { focus: true });
    });
  }

  const context = {
    api,
    openOrder: (orderId) => detail && detail.open(orderId),
    navigate: (sectionId) => navigate(sectionId, { focus: true }),
  };

  function section(id) {
    if (!sections.has(id)) {
      const created = SECTION_FACTORIES[id](context);
      created.element.hidden = true;
      created.element.dataset.sectionId = id;
      root.appendChild(created.element);
      sections.set(id, created);
      created.load();
    }
    return sections.get(id);
  }

  function navigate(id, { focus = false } = {}) {
    if (!mounted || !Object.hasOwn(SECTION_FACTORIES, id)) return;
    activeId = id;
    const current = section(id);
    for (const [sectionId, other] of sections) other.element.hidden = sectionId !== id;
    for (const button of navButtons) {
      if (button.dataset.section === id) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
    if (focus && current.focus) current.focus();
  }

  // After an order status change: reload every section already opened, so
  // lists, counts and badges show the new status. Filters and pages are kept.
  function reloadSections() {
    if (!mounted) return;
    for (const created of sections.values()) created.load();
  }

  // Removes every piece of customer data from the page.
  function destroy() {
    if (detail) detail.close();
    for (const created of sections.values()) created.reset();
    sections.clear();
    root.replaceChildren();
    userLabel.textContent = "";
    userLabel.title = "";
    for (const button of navButtons) button.removeAttribute("aria-current");
    detail = null;
    mounted = false;
    userId = null;
    activeId = DEFAULT_SECTION;
  }

  return {
    // Called each time admin access is confirmed. The same user keeps the
    // current section and its state (for example after a token refresh); a
    // different user gets a fresh dashboard with no data from the previous one.
    show(user) {
      if (mounted && user && user.id === userId) return;
      destroy();
      userId = user ? user.id : null;
      userLabel.textContent = (user && user.email) || "Administrator";
      // The label may be truncated with an ellipsis; expose the full value on hover.
      userLabel.title = userLabel.textContent;
      detail = createOrderDetail({ api, host: root, onOrderChanged: reloadSections });
      mounted = true;
      navigate(DEFAULT_SECTION);
    },
    navigate: (id) => navigate(id, { focus: true }),
    activeSection: () => (mounted ? activeId : null),
    destroy,
  };
}
