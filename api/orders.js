const { createHash } = require("node:crypto");
const {
  OrderValidationError,
  buildGuestOrder,
} = require("../lib/order-catalog");
const {
  SupabaseConfigurationError,
} = require("../lib/supabase");
const {
  createSupabaseAdminClient,
} = require("../lib/supabase-admin");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const MAX_BIGINT_VALUE = "9223372036854775807";
const IDEMPOTENCY_HEADER = "idempotency-key";
// Version prefix of the canonical request form. Change it (never the form
// under the same prefix) if the fingerprinted fields ever change.
const FINGERPRINT_VERSION = "pop.guest-order.v1";
const ORDER_STATUSES = new Set([
  "pending", "confirmed", "preparing", "ready", "completed", "cancelled",
]);
const PAYMENT_METHODS = new Set(["cash_on_pickup", "online"]);
const PAYMENT_STATUSES = new Set(["cash_due", "pending", "paid", "failed", "refunded"]);
// Database errors that mean "nothing was created, try again shortly":
// 55P03 another request with the same key held the lock too long;
// 23505 the request-id primary key stopped a concurrent duplicate.
const RETRYABLE_DATABASE_ERRORS = new Set(["55P03", "23505"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeBigint(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0;
  }
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    return false;
  }
  return value.length < MAX_BIGINT_VALUE.length
    || (value.length === MAX_BIGINT_VALUE.length && value <= MAX_BIGINT_VALUE);
}

function isValidOrderRow(value) {
  return isRecord(value)
    && typeof value.order_id === "string"
    && UUID_PATTERN.test(value.order_id)
    && isNonNegativeBigint(value.order_number)
    && isNonNegativeBigint(value.subtotal_paise)
    && isNonNegativeBigint(value.total_paise);
}

// Exactly one Idempotency-Key header holding a UUID, normalised to lower
// case; null otherwise. Node joins repeated custom headers with ", " (and a
// UUID never contains a comma), and rawHeaders shows every occurrence.
function readIdempotencyKey(req) {
  const headers = isRecord(req.headers) ? req.headers : {};
  const value = headers[IDEMPOTENCY_HEADER];
  if (typeof value !== "string") return null;
  if (Array.isArray(req.rawHeaders)) {
    let count = 0;
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      if (String(req.rawHeaders[index]).toLowerCase() === IDEMPOTENCY_HEADER) count += 1;
    }
    if (count !== 1) return null;
  }
  if (!UUID_PATTERN.test(value)) return null;
  const key = value.toLowerCase();
  return key === NIL_UUID ? null : key;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Canonical form of a validated order: customer, fulfilment, notes and the
// items, with add-ons sorted, identical lines merged and lines sorted, so the
// same order always gives the same fingerprint however the cart was built.
// Prices are left out: they come from the server catalogue, not the request.
// Builds new arrays and objects only; the order is not modified.
function canonicalOrder(order) {
  const lines = new Map();
  for (const item of order.items) {
    const customisations = item.customisations || {};
    const line = {
      productId: item.productId,
      addons: [...(customisations.addons || [])].sort(compareText),
      spread: customisations.spread === undefined ? null : customisations.spread,
      sweetener: customisations.sweetener === undefined ? null : customisations.sweetener,
    };
    const key = JSON.stringify(line);
    const existing = lines.get(key);
    if (existing) existing.quantity += item.quantity;
    else lines.set(key, { ...line, quantity: item.quantity });
  }
  const items = [...lines.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([, line]) => line);
  return {
    version: FINGERPRINT_VERSION,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    fulfillmentType: order.fulfillmentType,
    deliveryAddress: order.deliveryAddress,
    preferredTime: order.preferredTime,
    customerNotes: order.customerNotes,
    items,
  };
}

function requestFingerprint(order) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalOrder(order)), "utf8")
    .digest("hex");
}

function isValidIdempotentRow(value) {
  return isValidOrderRow(value)
    && ORDER_STATUSES.has(value.order_status)
    && PAYMENT_METHODS.has(value.payment_method)
    && PAYMENT_STATUSES.has(value.payment_status)
    && typeof value.replayed === "boolean"
    && typeof value.request_matches === "boolean"
    && (value.replayed || value.request_matches);
}

function getSafeErrorType(error) {
  if (error instanceof OrderValidationError) return "OrderValidationError";
  if (error instanceof SupabaseConfigurationError) return "SupabaseConfigurationError";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return "Error";
  return "UnknownError";
}

function getSafeErrorLog(stage, error, type = getSafeErrorType(error)) {
  const entry = { stage, type };
  const statusCode = isRecord(error) ? error.statusCode : undefined;
  if (typeof statusCode === "number" && Number.isFinite(statusCode)) {
    entry.statusCode = statusCode;
  }
  return entry;
}

function createOrdersHandler(createClient = createSupabaseAdminClient) {
  return async function orders(req, res) {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "Method not allowed" });
    }

    // The key itself is never logged.
    console.info({ stage: "idempotency_key" });
    const requestId = readIdempotencyKey(req);
    if (requestId === null) {
      console.info({ stage: "idempotency_key", type: "InvalidIdempotencyKey" });
      return res.status(400).json({
        error: "This order request is missing its safety key. Refresh the page and try again.",
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }

    let input;
    console.info({ stage: "body_access" });
    try {
      input = req.body;
      if (typeof input === "string") {
        input = JSON.parse(input);
      }
    } catch (error) {
      if (
        error instanceof SyntaxError
        || (isRecord(error) && error.statusCode === 400)
      ) {
        console.info(getSafeErrorLog("body_access", error));
        return res.status(400).json({ error: "Request body must be valid JSON." });
      }
      console.error(getSafeErrorLog("body_access", error));
      return res.status(500).json({ error: "Order could not be created." });
    }

    let order;
    console.info({ stage: "validation" });
    try {
      order = buildGuestOrder(input);
    } catch (error) {
      if (error instanceof OrderValidationError) {
        console.info(getSafeErrorLog("validation", error));
        return res.status(400).json({ error: error.message, code: error.code });
      }
      console.error(getSafeErrorLog("validation", error));
      return res.status(500).json({ error: "Order could not be created." });
    }

    let supabase;
    console.info({ stage: "client_init" });
    try {
      supabase = createClient();
    } catch (error) {
      if (error instanceof SupabaseConfigurationError) {
        console.error(getSafeErrorLog("client_init", error));
        return res.status(503).json({ error: "Order service is not configured." });
      }
      console.error(getSafeErrorLog("client_init", error));
      return res.status(500).json({ error: "Order could not be created." });
    }

    let fingerprint;
    try {
      fingerprint = requestFingerprint(order);
    } catch (error) {
      console.error(getSafeErrorLog("fingerprint", error));
      return res.status(500).json({ error: "Order could not be created." });
    }

    let result;
    console.info({ stage: "rpc" });
    try {
      result = await supabase.rpc("create_guest_order_idempotent", {
        p_client_request_id: requestId,
        p_request_fingerprint: fingerprint,
        p_customer_name: order.customerName,
        p_customer_phone: order.customerPhone,
        p_fulfillment_type: order.fulfillmentType,
        p_delivery_address: order.deliveryAddress,
        p_payment_method: order.paymentMethod,
        p_payment_status: order.paymentStatus,
        p_preferred_time: order.preferredTime,
        p_customer_notes: order.customerNotes,
        p_items: order.items.map((item) => ({
          product_id: item.productId,
          item_name: item.itemName,
          quantity: item.quantity,
          unit_price_paise: item.unitPricePaise,
          customisations: item.customisations,
        })),
      });
    } catch (error) {
      console.error(getSafeErrorLog("rpc", error));
      return res.status(503).json({ error: "Order service is unavailable." });
    }

    if (
      !isRecord(result)
      || !Object.hasOwn(result, "error")
      || !Object.hasOwn(result, "data")
    ) {
      console.error(getSafeErrorLog("rpc", null, "InvalidRpcResponseShape"));
      return res.status(500).json({ error: "Order could not be created." });
    }

    if (result.error !== null) {
      const code = isRecord(result.error) && typeof result.error.code === "string"
        && /^[0-9A-Z]{5}$/.test(result.error.code)
        ? result.error.code
        : undefined;
      const entry = getSafeErrorLog("rpc", result.error, "DatabaseError");
      if (code) entry.code = code;
      console.error(entry);
      if (code && RETRYABLE_DATABASE_ERRORS.has(code)) {
        return res.status(503).json({
          error: "The order service is busy. Please try again in a moment.",
          code: "ORDER_SERVICE_BUSY",
        });
      }
      if (code === "22023") {
        return res.status(400).json({
          error: "The order details were rejected. Please check your order and try again.",
          code: "INVALID_ORDER",
        });
      }
      return res.status(500).json({ error: "Order could not be created." });
    }

    const rows = Array.isArray(result.data) ? result.data : [result.data];
    const created = rows[0];
    if (rows.length !== 1 || !isValidIdempotentRow(created)) {
      console.error(getSafeErrorLog("rpc", null, "InvalidOrderRow"));
      return res.status(500).json({ error: "Order could not be created." });
    }

    if (!created.request_matches) {
      // Same key, different order details: the first order stands. Only its
      // number is returned; the key is a random value known to this browser.
      console.info({ stage: "rpc", type: "IdempotencyKeyReused" });
      return res.status(409).json({
        error: `Order #${created.order_number} was already placed from this checkout.`,
        code: "ORDER_ALREADY_PLACED",
        order: { orderNumber: created.order_number },
      });
    }

    return res.status(201).json({
      order: {
        id: created.order_id,
        orderNumber: created.order_number,
        subtotalPaise: created.subtotal_paise,
        totalPaise: created.total_paise,
        orderStatus: created.order_status,
        paymentMethod: created.payment_method,
        paymentStatus: created.payment_status,
      },
      replayed: created.replayed,
    });
  };
}

module.exports = createOrdersHandler();
module.exports.createOrdersHandler = createOrdersHandler;
module.exports.canonicalOrder = canonicalOrder;
module.exports.readIdempotencyKey = readIdempotencyKey;
module.exports.requestFingerprint = requestFingerprint;
module.exports.FINGERPRINT_VERSION = FINGERPRINT_VERSION;
