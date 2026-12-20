// Read-only check that an order's stored items add up to its stored subtotal.
//
// The stored orders.total_paise / subtotal_paise stay authoritative: this only
// reports a discrepancy, it never replaces a stored amount. Sums use BigInt, so
// no floating-point arithmetic or overflow can produce a misleading figure.
//
// checkOrderIntegrity(order, { itemsComplete }) returns one of:
//   { status: "ok", ... }          items complete, at least one, totals match
//   { status: "missing_items" }    items complete and there are none
//   { status: "mismatch", ... }    items complete, totals differ
//   { status: "invalid_items" }    an item has an unusable quantity or price
//   { status: "unverified" }       items not (all) loaded, or subtotal unusable
// Every result has title and explanation strings; amounts are safe integers
// in paise or null.

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export const INTEGRITY_TEXT = Object.freeze({
  missing_items: {
    badge: "No items",
    title: "No items stored",
    explanation: "This order has a subtotal but no item records. The stored order total is shown unchanged.",
  },
  mismatch: {
    badge: "Total mismatch",
    title: "Item total does not match order subtotal",
    explanation: "The stored items add up to a different amount from the stored order subtotal. The stored order total is shown unchanged.",
  },
  invalid_items: {
    badge: "Item data invalid",
    title: "Unable to verify item totals",
    explanation: "At least one item has a missing or invalid quantity or unit price, so the items cannot be added up.",
  },
  unverified: {
    badge: "Unverified",
    title: "Unable to verify item totals",
    explanation: "Not all item records could be loaded, so the item total cannot be checked. This does not mean items are missing.",
  },
  ok: { badge: "", title: "", explanation: "" },
});

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function toSafeNumber(big) {
  const absolute = big < 0n ? -big : big;
  return absolute <= MAX_SAFE ? Number(big) : null;
}

function result(status, fields = {}) {
  return {
    status,
    warning: status !== "ok",
    subtotalPaise: null,
    itemTotalPaise: null,
    differencePaise: null,
    itemCount: null,
    ...fields,
    ...INTEGRITY_TEXT[status],
  };
}

// itemsComplete: whether the server confirmed every item record was read.
// For the orders list it is the page-level flag; for the detail, the order's.
export function checkOrderIntegrity(order, { itemsComplete } = {}) {
  const items = order ? order.items : null;
  const subtotal = order ? order.subtotal_paise : null;
  // Rule D: an incomplete or failed item query proves nothing about items.
  if (itemsComplete !== true || !Array.isArray(items)) {
    return result("unverified", { subtotalPaise: isNonNegativeSafeInteger(subtotal) ? subtotal : null });
  }

  if (!isNonNegativeSafeInteger(subtotal)) return result("unverified", { itemCount: items.length });

  // Rule A: a confirmed-complete query with zero rows.
  if (items.length === 0) {
    return result("missing_items", { subtotalPaise: subtotal, itemCount: 0 });
  }

  // Rule E: never total unusable fields. A missing name does not affect amounts.
  let itemTotal = 0n;
  for (const item of items) {
    const quantity = item ? item.quantity : null;
    const unitPrice = item ? item.unit_price_paise : null;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || !isNonNegativeSafeInteger(unitPrice)) {
      return result("invalid_items", { subtotalPaise: subtotal, itemCount: items.length });
    }
    itemTotal += BigInt(quantity) * BigInt(unitPrice);
  }

  const itemTotalPaise = toSafeNumber(itemTotal);
  if (itemTotalPaise === null) {
    return result("invalid_items", { subtotalPaise: subtotal, itemCount: items.length });
  }

  // Rules B and C.
  if (itemTotal === BigInt(subtotal)) {
    return result("ok", { subtotalPaise: subtotal, itemTotalPaise, differencePaise: 0, itemCount: items.length });
  }
  return result("mismatch", {
    subtotalPaise: subtotal,
    itemTotalPaise,
    // Positive when the items add up to more than the stored subtotal.
    differencePaise: toSafeNumber(itemTotal - BigInt(subtotal)),
    itemCount: items.length,
  });
}
