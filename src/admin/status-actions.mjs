// Which status changes the order dialog offers. This only decides which
// buttons to show: public.admin_update_order_status() enforces the same rules
// (migration 20261222120000) and has the final word.
import { ORDER_STATUS_LABELS } from "./format.mjs";

// The one forward step from each open status.
export const NEXT_STATUS = Object.freeze({
  pending: "confirmed",
  confirmed: "preparing",
  preparing: "ready",
  ready: "completed",
});

export const FINAL_STATUSES = Object.freeze(["completed", "cancelled"]);
export const CANCELLED = "cancelled";
export const REASON_MIN_LENGTH = 3;
export const REASON_MAX_LENGTH = 500;

// Integrity results under which the database allows only cancellation.
export const CANCEL_ONLY_INTEGRITY = Object.freeze(["missing_items", "mismatch", "invalid_items"]);

// { kind: "open", next, nextLabel } | { kind: "final" } | { kind: "unknown" }
export function statusActions(status) {
  if (Object.hasOwn(NEXT_STATUS, status)) {
    const next = NEXT_STATUS[status];
    return { kind: "open", next, nextLabel: `Mark as ${ORDER_STATUS_LABELS[next]}` };
  }
  if (FINAL_STATUSES.includes(status)) return { kind: "final" };
  return { kind: "unknown" };
}

// Length in characters (code points), as the database counts it, after
// trimming surrounding white space.
export function reasonLength(text) {
  return [...String(text ?? "").trim()].length;
}

export function isValidReason(text) {
  const length = reasonLength(text);
  return length >= REASON_MIN_LENGTH && length <= REASON_MAX_LENGTH;
}
