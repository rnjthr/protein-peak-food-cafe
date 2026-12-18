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
const MAX_BIGINT_VALUE = "9223372036854775807";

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

    let result;
    console.info({ stage: "rpc" });
    try {
      result = await supabase.rpc("create_guest_order", {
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
      console.error(getSafeErrorLog("rpc", result.error, "DatabaseError"));
      return res.status(500).json({ error: "Order could not be created." });
    }

    const created = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!isValidOrderRow(created)) {
      console.error(getSafeErrorLog("rpc", null, "InvalidOrderRow"));
      return res.status(500).json({ error: "Order could not be created." });
    }

    return res.status(201).json({
      order: {
        id: created.order_id,
        orderNumber: created.order_number,
        subtotalPaise: created.subtotal_paise,
        totalPaise: created.total_paise,
        orderStatus: "pending",
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
      },
    });
  };
}

module.exports = createOrdersHandler();
module.exports.createOrdersHandler = createOrdersHandler;
