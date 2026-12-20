// Display formatting for the admin dashboard. Amounts are stored as integer
// paise; formatRupees() is the one place they are turned into rupees.

const RUPEE_GROUPING = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const DATE_TIME = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});
const DATE_ONLY = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const TIME_ONLY = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export const MISSING = "—";
export const NO_ITEMS = "No items stored";

// 500 -> "₹5.00", 12900 -> "₹129.00", 1234567 -> "₹12,345.67".
// Uses integer arithmetic only, so no rounding can creep in.
export function formatRupees(paise) {
  if (!Number.isSafeInteger(paise)) return MISSING;
  const sign = paise < 0 ? "-" : "";
  const absolute = Math.abs(paise);
  const rupees = Math.floor(absolute / 100);
  const remainder = String(absolute % 100).padStart(2, "0");
  return `${sign}₹${RUPEE_GROUPING.format(rupees)}.${remainder}`;
}

// Line total in paise (quantity × unit price), or null if it is not a safe
// whole number. Format the result with formatRupees().
export function lineTotalPaise(quantity, unitPricePaise) {
  if (!Number.isSafeInteger(quantity) || !Number.isSafeInteger(unitPricePaise)) return null;
  const total = quantity * unitPricePaise;
  return Number.isSafeInteger(total) ? total : null;
}

function validDate(value) {
  if (typeof value !== "string" || value === "") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Times are always shown in India time, whatever the browser's time zone.
export function formatDateTime(value) {
  const date = validDate(value);
  return date ? DATE_TIME.format(date) : MISSING;
}

export function formatLongDate(value) {
  const date = validDate(value);
  return date ? DATE_ONLY.format(date) : MISSING;
}

export function formatTime(value) {
  const date = validDate(value);
  return date ? TIME_ONLY.format(date) : MISSING;
}

export const ORDER_STATUS_LABELS = Object.freeze({
  pending: "Pending",
  confirmed: "Confirmed",
  preparing: "Preparing",
  ready: "Ready",
  completed: "Completed",
  cancelled: "Cancelled",
});

export const PAYMENT_STATUS_LABELS = Object.freeze({
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  refunded: "Refunded",
  cash_due: "Cash due",
});

// Order-level methods (orders.payment_method).
export const PAYMENT_METHOD_LABELS = Object.freeze({
  online: "Online",
  cash_on_pickup: "Cash on pickup",
});

// Payment-record methods (payments.payment_method).
export const PAYMENT_RECORD_METHOD_LABELS = Object.freeze({
  upi: "UPI",
  card: "Card",
  cash_on_pickup: "Cash on pickup",
});

export const FULFILLMENT_LABELS = Object.freeze({
  pickup: "Pickup",
  delivery: "Delivery",
});

export function label(labels, value) {
  return Object.hasOwn(labels, value) ? labels[value] : (value ? String(value) : MISSING);
}

const CUSTOMISATION_LABELS = { addons: "Add-ons", spread: "Spread", sweetener: "Sweetener" };

function customisationLabel(key) {
  if (Object.hasOwn(CUSTOMISATION_LABELS, key)) return CUSTOMISATION_LABELS[key];
  const words = String(key).replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// { addons: ["Honey"], spread: "Peanut butter" } ->
// ["Add-ons: Honey", "Spread: Peanut butter"]. Empty or unexpected values are skipped.
export function describeCustomisations(customisations) {
  if (!customisations || typeof customisations !== "object" || Array.isArray(customisations)) return [];
  const lines = [];
  for (const [key, value] of Object.entries(customisations)) {
    if (Array.isArray(value)) {
      const names = value.filter((entry) => typeof entry === "string" && entry !== "");
      if (names.length > 0) lines.push(`${customisationLabel(key)}: ${names.join(", ")}`);
    } else if (typeof value === "string" && value !== "") {
      lines.push(`${customisationLabel(key)}: ${value}`);
    }
  }
  return lines;
}

// "2 × Fruit Fusion Oats, 1 × Chickpea Delight"
export function itemsSummary(items) {
  if (!Array.isArray(items)) return null;
  // An order with no stored items says so, instead of a blank cell.
  if (items.length === 0) return NO_ITEMS;
  // Missing fields show as "—", never as the text "null" or "undefined".
  return items.map((item) => `${itemQuantity(item)} × ${item.item_name || MISSING}`).join(", ");
}

// An item's quantity as text, or "—" when it is not a whole number.
export function itemQuantity(item) {
  return item && Number.isSafeInteger(item.quantity) ? String(item.quantity) : MISSING;
}

export function totalQuantity(items) {
  // No stored items: the quantity is unknown, not 0.
  if (!Array.isArray(items) || items.length === 0) return null;
  let total = 0;
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity)) return null;
    total += item.quantity;
  }
  return total;
}

// "UPI · Pending · ₹358.00" for one row of the payments table.
export function paymentRecordText(record) {
  return [
    label(PAYMENT_RECORD_METHOD_LABELS, record.payment_method),
    label(PAYMENT_STATUS_LABELS, record.status),
    formatRupees(record.amount_paise),
  ].join(" · ");
}
