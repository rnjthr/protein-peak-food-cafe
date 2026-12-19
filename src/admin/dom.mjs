// Small DOM helpers for the admin dashboard. Text is always inserted as text
// (textContent / text nodes), never parsed as HTML, so order data such as
// names or notes cannot inject markup.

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
  append(element, children);
  return element;
}

export function append(element, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return element;
}

export function clear(element) {
  element.replaceChildren();
  return element;
}

export function loadingState(text = "Loading…") {
  return h("div", { class: "state state-loading", role: "status" },
    h("span", { class: "spinner", "aria-hidden": "true" }),
    h("span", { text }));
}

export function errorState(message, onRetry) {
  return h("div", { class: "state state-error", role: "alert" },
    h("p", { text: message }),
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

// Coloured status pill, e.g. badge("order", "preparing", "Preparing").
export function badge(kind, value, text) {
  const safeValue = /^[a-z_]+$/.test(String(value)) ? value : "unknown";
  return h("span", { class: `badge badge-${kind} badge-${kind}-${safeValue}`, text });
}

// columns: [{ label, cell(row) -> Node|string, class? }]
export function dataTable(columns, rows, { caption } = {}) {
  return h("div", { class: "table-wrap" },
    h("table", { class: "data-table" },
      caption ? h("caption", { class: "visually-hidden", text: caption }) : null,
      h("thead", null, h("tr", null, columns.map((column) => h("th", { scope: "col", class: column.class, text: column.label })))),
      h("tbody", null, rows.map((row) => h("tr", null, columns.map((column) =>
        h("td", { class: column.class, dataset: { label: column.label } }, column.cell(row))))))));
}

export function pager({ page, totalPages, total, noun, onChange }) {
  return h("nav", { class: "pager", "aria-label": `${noun} pages` },
    h("button", { type: "button", class: "btn btn-secondary", disabled: page <= 1, onclick: () => onChange(page - 1), text: "Previous" }),
    h("span", { class: "pager-status", text: `Page ${page} of ${totalPages} · ${total} ${noun}` }),
    h("button", { type: "button", class: "btn btn-secondary", disabled: page >= totalPages, onclick: () => onChange(page + 1), text: "Next" }));
}

export function sectionHeader(title, subtitle, onRefresh) {
  return h("header", { class: "section-header" },
    h("div", null,
      h("h2", { text: title }),
      subtitle ? h("p", { class: "section-subtitle", text: subtitle }) : null),
    onRefresh ? h("button", { type: "button", class: "btn btn-secondary", onclick: onRefresh, text: "Refresh" }) : null);
}

export function selectField(labelText, name, options, value) {
  return h("label", { class: "field" },
    h("span", { text: labelText }),
    h("select", { name },
      options.map(([optionValue, optionLabel]) =>
        h("option", { value: optionValue, selected: optionValue === value, text: optionLabel }))));
}

export function inputField(labelText, name, { type = "text", value = "", placeholder, maxlength } = {}) {
  return h("label", { class: "field" },
    h("span", { text: labelText }),
    h("input", { type, name, value, placeholder, maxlength, autocomplete: "off" }));
}
