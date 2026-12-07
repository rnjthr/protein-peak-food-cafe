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

function createOrdersHandler(createClient = createSupabaseAdminClient) {
  return async function orders(req, res) {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ error: "Method not allowed" });
    }

    let input = req.body;
    if (typeof input === "string") {
      try {
        input = JSON.parse(input);
      } catch {
        return res.status(400).json({ error: "Request body must be valid JSON." });
      }
    }

    let order;
    try {
      order = buildGuestOrder(input);
    } catch (error) {
      if (error instanceof OrderValidationError) {
        return res.status(400).json({ error: error.message, code: error.code });
      }
      throw error;
    }

    let supabase;
    try {
      supabase = createClient();
    } catch (error) {
      if (error instanceof SupabaseConfigurationError) {
        return res.status(503).json({ error: "Order service is not configured." });
      }
      throw error;
    }

    let result;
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
          item_name: item.itemName,
          quantity: item.quantity,
          unit_price_paise: item.unitPricePaise,
          customisations: item.customisations,
        })),
      });
    } catch (error) {
      console.error("Guest order RPC request failed:", {
        name: error instanceof Error ? error.name : "UnknownError",
      });
      return res.status(503).json({ error: "Order service is unavailable." });
    }

    if (result.error) {
      console.error("Guest order RPC failed:", {
        code: result.error.code,
        message: result.error.message,
      });
      return res.status(500).json({ error: "Order could not be created." });
    }

    const created = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!created) {
      console.error("Guest order RPC returned no order.");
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
