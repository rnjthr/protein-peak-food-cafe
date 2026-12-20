// Small DOM helpers for the admin dashboard.
//
// Text is always inserted as text (textContent / text nodes), never parsed as
// HTML, so order data such as names or notes cannot inject markup.
//
// Always add children through append() or fill() below, never through the
// browser's Element.append(): that turns null or undefined into the literal
// text "null"/"undefined", which is how a stray "null" once appeared on the
// overview. These helpers skip empty values instead.

export function append(element, ...children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false || child === "") continue;
    element.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

// Replaces all children of element.
export function fill(element, ...children) {
  element.replaceChildren();
  return append(element, ...children);
}

export function h(tag, props, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") element.className = value;
    else if (key === "text") element.textContent = String(value);
    else if (key === "dataset") Object.assign(element.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") {
      element.addEventListener(key.slice(2).toLowerCase(), value);
    } else element.setAttribute(key, value === true ? "" : String(value));
  }
  return append(element, ...children);
}

export function loadingState(text = "Loading…") {
  return h("div", { class: "state state-loading", role: "status" },
    h("span", { class: "spinner", "aria-hidden": "true" }),
    h("span", { text }));
}

export function errorState(message, onRetry) {
  return h("div", { class: "state state-error", role: "alert" },
    h("p", { class: "state-title", text: "Something went wrong" }),
    h("p", { class: "state-detail", text: message }),
    onRetry ? h("button", { type: "button", class: "btn btn-secondary", onclick: onRetry, text: "Try again" }) : null);
}

export function emptyState(title, detail) {
  return h("div", { class: "state state-empty" },
    h("p", { class: "state-title", text: title }),
    detail ? h("p", { class: "state-detail", text: detail }) : null);
}

export function notice(text, tone = "info") {
  return h("p", { class: `notice notice-${tone}`, text });
}

// Status pill with a coloured dot, e.g. badge("order", "preparing", "Preparing").
export function badge(kind, value, text) {
  const safeValue = /^[a-z_]+$/.test(String(value)) ? value : "unknown";
  return h("span", { class: `badge badge-${kind} badge-${kind}-${safeValue}` },
    h("span", { class: "badge-dot", "aria-hidden": "true" }),
    h("span", { text }));
}

// Small amber marker for a data-integrity warning, e.g. beside an order number.
// The explanation is the tooltip and part of the accessible name.
export function warningBadge(text, explanation) {
  return h("span", {
    class: "integrity-badge",
    title: explanation || null,
    "aria-label": explanation ? `Warning: ${text}. ${explanation}` : `Warning: ${text}`,
  },
  h("span", { class: "integrity-badge-icon", "aria-hidden": "true", text: "!" }),
  h("span", { text }));
}

// columns: [{ label, cell(row) -> Node|string, class? }]
// onRowClick(row): optional mouse shortcut; every row must also contain a
// button for keyboard users.
export function dataTable(columns, rows, { caption, onRowClick } = {}) {
  return h("div", { class: "table-wrap" },
    h("table", { class: "data-table" },
      caption ? h("caption", { class: "visually-hidden", text: caption }) : null,
      h("thead", null, h("tr", null, columns.map((column) =>
        h("th", { scope: "col", class: column.class, text: column.label })))),
      h("tbody", null, rows.map((row) => h("tr", {
        class: onRowClick ? "row-clickable" : null,
        onclick: onRowClick
          ? (event) => {
            if (event.target && event.target.closest && event.target.closest("button")) return;
            onRowClick(row);
          }
          : null,
      }, columns.map((column) =>
        h("td", { class: column.class, dataset: { label: column.label } }, column.cell(row))))))));
}

export function pager({ page, totalPages, total, noun, onChange }) {
  return h("nav", { class: "pager", "aria-label": `${noun} pages` },
    h("span", { class: "pager-status", text: `${total} ${noun} · page ${page} of ${totalPages}` }),
    h("div", { class: "pager-buttons" },
      h("button", { type: "button", class: "btn btn-secondary btn-small", disabled: page <= 1, onclick: () => onChange(page - 1), text: "Previous" }),
      h("button", { type: "button", class: "btn btn-secondary btn-small", disabled: page >= totalPages, onclick: () => onChange(page + 1), text: "Next" })));
}

// Page header with title, description and one Refresh button. meta shows a
// short status such as a count or "Updated 5:30 pm".
export function pageHeader({ id, title, subtitle, onRefresh }) {
  const meta = h("span", { class: "page-meta", "aria-live": "polite" });
  const heading = h("h2", { id, class: "page-title", tabindex: "-1", text: title });
  const element = h("header", { class: "page-header" },
    h("div", { class: "page-heading" },
      heading,
      subtitle ? h("p", { class: "page-subtitle", text: subtitle }) : null),
    h("div", { class: "page-actions" },
      meta,
      onRefresh ? h("button", { type: "button", class: "btn btn-secondary btn-refresh", onclick: onRefresh, text: "Refresh" }) : null));
  return {
    element,
    heading,
    setMeta(text) { meta.textContent = text || ""; },
    setSubtitle(text) {
      const subtitleElement = element.querySelector(".page-subtitle");
      if (subtitleElement) subtitleElement.textContent = text || "";
    },
  };
}

export function selectField(labelText, name, options, value) {
  return h("label", { class: "field" },
    h("span", { class: "field-label", text: labelText }),
    h("select", { name },
      options.map(([optionValue, optionLabel]) =>
        h("option", { value: optionValue, selected: optionValue === value, text: optionLabel }))));
}

export function inputField(labelText, name, { type = "text", value = "", placeholder, maxlength, className } = {}) {
  return h("label", { class: `field${className ? ` ${className}` : ""}` },
    h("span", { class: "field-label", text: labelText }),
    h("input", { type, name, value, placeholder, maxlength, autocomplete: "off" }));
}

// Filter toolbar: fields plus Apply/Clear. onApply(values) receives the form
// values (trimmed strings); onClear resets the form first.
export function filterToolbar({ fields, onApply, onClear, applyText = "Apply" }) {
  const form = h("form", { class: "toolbar", role: "search" });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const values = {};
    for (const field of form.querySelectorAll("input[name], select[name]")) {
      values[field.getAttribute("name")] = String(field.value || "").trim();
    }
    onApply(values);
  });
  append(form,
    fields,
    h("div", { class: "toolbar-actions" },
      h("button", { type: "submit", class: "btn", text: applyText }),
      h("button", { type: "button", class: "btn btn-ghost", text: "Clear", onclick: () => {
        form.reset();
        onClear();
      } })));
  return form;
}
