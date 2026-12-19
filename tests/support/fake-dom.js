// Minimal DOM for rendering the admin dashboard modules in Node tests.
// It implements only what the dashboard uses. Like a real browser,
// Element.append() and replaceChildren() turn null/undefined into the text
// "null"/"undefined", so tests catch that bug class.

class FakeNode {
  constructor() {
    this.childNodes = [];
    this.parentNode = null;
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild(node) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }

  append(...items) {
    for (const item of items) {
      this.appendChild(item instanceof FakeNode ? item : new FakeText(String(item)));
    }
  }

  replaceChildren(...items) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this.append(...items);
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value !== "") this.appendChild(new FakeText(String(value)));
  }
}

class FakeText extends FakeNode {
  constructor(data) {
    super();
    this.data = data;
  }

  get textContent() {
    return this.data;
  }
}

function parseCompound(selector) {
  const parts = { tag: null, id: null, classes: [], attrs: [] };
  const pattern = /([a-zA-Z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g;
  let match;
  while ((match = pattern.exec(selector))) {
    if (match[1]) parts.tag = match[1].toLowerCase();
    else if (match[2]) parts.id = match[2];
    else if (match[3]) parts.classes.push(match[3]);
    else parts.attrs.push({ name: match[4], value: match[5] });
  }
  return parts;
}

function matchesCompound(element, parts) {
  if (parts.tag && element.tagName.toLowerCase() !== parts.tag) return false;
  if (parts.id && element.getAttribute("id") !== parts.id) return false;
  const classes = (element.getAttribute("class") || "").split(/\s+/);
  if (!parts.classes.every((name) => classes.includes(name))) return false;
  return parts.attrs.every(({ name, value }) =>
    element.hasAttribute(name) && (value === undefined || element.getAttribute(name) === value));
}

function matchesSelector(element, selector) {
  return selector.split(",").some((alternative) => {
    const chain = alternative.trim().split(/\s+/).map(parseCompound);
    if (!matchesCompound(element, chain[chain.length - 1])) return false;
    let ancestor = element.parentNode;
    for (let index = chain.length - 2; index >= 0; index -= 1) {
      while (ancestor && !(ancestor instanceof FakeElement && matchesCompound(ancestor, chain[index]))) {
        ancestor = ancestor.parentNode;
      }
      if (!ancestor) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  });
}

class FakeElement extends FakeNode {
  constructor(tagName, document) {
    super();
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = document;
    this.attributes = new Map();
    this.listeners = new Map();
    this._value = undefined;
    const element = this;
    this.dataset = new Proxy({}, {
      get: (_, key) => element.getAttribute(`data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`) ?? undefined,
      set: (_, key, value) => {
        element.setAttribute(`data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(value));
        return true;
      },
    });
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }

  get id() { return this.getAttribute("id") || ""; }
  set id(value) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") || ""; }
  set className(value) { this.setAttribute("class", value); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(value) { if (value) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
  get disabled() { return this.hasAttribute("disabled"); }
  get open() { return this.hasAttribute("open"); }

  get classList() {
    const element = this;
    const list = () => element.className.split(/\s+/).filter(Boolean);
    const api = {
      contains: (name) => list().includes(name),
      add: (name) => { if (!list().includes(name)) element.className = [...list(), name].join(" "); },
      remove: (name) => { element.className = list().filter((n) => n !== name).join(" "); },
      toggle: (name, force) => {
        const on = force === undefined ? !list().includes(name) : force;
        if (on) api.add(name); else api.remove(name);
        return on;
      },
    };
    return api;
  }

  get value() {
    if (this.tagName === "SELECT") {
      const options = this.querySelectorAll("option");
      const selected = options.find((option) => option._selected) || options.find((option) => option.hasAttribute("selected")) || options[0];
      return selected ? selected.getAttribute("value") ?? selected.textContent : "";
    }
    return this._value !== undefined ? this._value : (this.getAttribute("value") || "");
  }

  set value(value) {
    if (this.tagName === "SELECT") {
      for (const option of this.querySelectorAll("option")) option._selected = option.getAttribute("value") === value;
    } else {
      this._value = String(value);
    }
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatchEvent(event) {
    event.target = event.target || this;
    let node = this;
    while (node) {
      for (const listener of (node.listeners && node.listeners.get(event.type)) || []) listener.call(node, event);
      if (!event.bubbles) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent(makeEvent("click", true));
    if (this.tagName === "BUTTON" && (this.getAttribute("type") || "submit") === "submit") {
      const form = this.closest("form");
      if (form) form.dispatchEvent(makeEvent("submit", true));
    }
  }

  focus() { this.ownerDocument.activeElement = this; }

  closest(selector) {
    let node = this;
    while (node instanceof FakeElement) {
      if (matchesSelector(node, selector)) return node;
      node = node.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matchesSelector(child, selector)) found.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  reset() {
    for (const field of this.querySelectorAll("input, select")) {
      if (field.tagName === "SELECT") for (const option of field.querySelectorAll("option")) option._selected = false;
      else field._value = undefined;
    }
  }

  showModal() { this.setAttribute("open", ""); }

  close() {
    if (!this.open) return;
    this.removeAttribute("open");
    this.dispatchEvent(makeEvent("close", false));
  }
}

function makeEvent(type, bubbles) {
  return {
    type,
    bubbles,
    target: null,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

// Visible text of an element, skipping anything inside [hidden] elements.
function visibleText(node) {
  if (node instanceof FakeText) return node.data;
  if (node instanceof FakeElement && node.hidden) return "";
  return node.childNodes.map(visibleText).join(" ");
}

function installFakeDom() {
  const document = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag, document),
    createTextNode: (text) => new FakeText(String(text)),
  };
  document.body = new FakeElement("body", document);
  globalThis.document = document;
  globalThis.Node = FakeNode;
  return document;
}

module.exports = { FakeElement, FakeNode, FakeText, installFakeDom, visibleText };
