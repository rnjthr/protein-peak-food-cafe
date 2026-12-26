// POST /api/admin/order-status: an administrator changes one order's status.
//
// The change itself is made by public.admin_update_order_status() (migration
// 20261222120000), which re-checks auth.uid() and is_admin(), validates the
// transition, locks the order and writes the history and audit records in one
// transaction. This endpoint only:
//   1. sets Cache-Control: no-store on every response;
//   2. accepts POST only (405 with Allow: POST otherwise);
//   3. requires a JSON body (415 for another content type, 400 for bad JSON);
//   4. calls requireAdmin(req), so the token is verified by Supabase Auth and
//      is_admin() runs as that user;
//   5. validates the body strictly (unknown keys, malformed ids, unknown
//      statuses and oversized reasons are rejected with 400);
//   6. calls the database function with the user-scoped client returned by
//      requireAdmin(), so auth.uid() is the administrator and is recorded as
//      the actor;
//   7. maps the function's SQLSTATE to an HTTP status: 42501 -> 403,
//      PX404 -> 404, PX409 -> 409, PX422 -> 422; anything else -> 500 with a
//      generic message. PostgREST answers all of these with HTTP 400, so its
//      HTTP status is never used.
// The service-role client is deliberately not used: that role cannot execute
// the function and has no auth.uid() to record.
const {
  ApiAuthenticationError,
  requireAdmin,
} = require("../../lib/api-auth");
const { ORDER_STATUSES } = require("../../lib/admin-api");

const AUTH_STATUS_CODES = new Set([401, 403, 503]);
const UNAVAILABLE_MESSAGE = "Authorization service is unavailable.";
const UPDATE_ERROR_MESSAGE = "Could not update the order. Please try again.";
const FORBIDDEN_MESSAGE = "Admin access is required.";
const RPC_NAME = "admin_update_order_status";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/i;
const ALLOWED_KEYS = new Set(["orderId", "expectedStatus", "newStatus", "reason"]);
const REQUIRED_KEYS = ["orderId", "expectedStatus", "newStatus"];
// The database function refuses raw reasons over 2000 characters before
// trimming; the 3 to 500 character rule is enforced there only.
const MAX_REASON_LENGTH = 2000;
const MAX_DATABASE_MESSAGE_LENGTH = 300;

// SQLSTATE raised by the database function -> HTTP status and the message
// used when the database message is missing or unusable. For 42501 the
// fixed message is always used.
const SQLSTATE_RESPONSES = new Map([
  ["42501", { status: 403, fallback: FORBIDDEN_MESSAGE, passMessage: false }],
  ["PX404", { status: 404, fallback: "Order not found", passMessage: true }],
  ["PX409", { status: 409, fallback: "The order status has changed; reload the order", passMessage: true }],
  ["PX422", { status: 422, fallback: "The status change is not allowed", passMessage: true }],
]);

class BodyValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BodyValidationError";
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getHeader(req, name) {
  const headers = isRecord(req.headers) ? req.headers : {};
  const value = headers[name];
  return typeof value === "string" ? value : undefined;
}

// Validates the parsed JSON body and returns the RPC arguments.
function parseStatusChange(body) {
  if (!isRecord(body)) {
    throw new BodyValidationError("Request body must be a JSON object.");
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new BodyValidationError(`Unknown field: ${key.slice(0, 40)}.`);
    }
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.hasOwn(body, key)) {
      throw new BodyValidationError(`${key} is required.`);
    }
  }

  const { orderId, expectedStatus, newStatus } = body;
  if (typeof orderId !== "string" || !UUID_PATTERN.test(orderId)) {
    throw new BodyValidationError("orderId must be a valid id.");
  }
  if (typeof expectedStatus !== "string" || !ORDER_STATUSES.includes(expectedStatus)) {
    throw new BodyValidationError("expectedStatus must be a valid order status.");
  }
  if (typeof newStatus !== "string" || !ORDER_STATUSES.includes(newStatus)) {
    throw new BodyValidationError("newStatus must be a valid order status.");
  }

  const reason = Object.hasOwn(body, "reason") ? body.reason : null;
  if (reason !== null && typeof reason !== "string") {
    throw new BodyValidationError("reason must be text or null.");
  }
  if (typeof reason === "string" && reason.length > MAX_REASON_LENGTH) {
    throw new BodyValidationError(`reason must be at most ${MAX_REASON_LENGTH} characters.`);
  }

  return {
    p_order_id: orderId.toLowerCase(),
    p_expected_status: expectedStatus,
    p_new_status: newStatus,
    p_reason: reason,
  };
}

function safeDatabaseMessage(error, fallback) {
  const message = error.message;
  if (
    typeof message !== "string"
    || message.length === 0
    || message.length > MAX_DATABASE_MESSAGE_LENGTH
    || /[\r\n]/.test(message)
  ) {
    return fallback;
  }
  return message;
}

// The function returns a set; exactly one row describing this change is valid.
function parseResultRow(data, args) {
  if (!Array.isArray(data) || data.length !== 1 || !isRecord(data[0])) return null;
  const row = data[0];
  const valid = typeof row.order_id === "string"
    && row.order_id.toLowerCase() === args.p_order_id
    && row.order_status === args.p_new_status
    && typeof row.updated_at === "string"
    && !Number.isNaN(Date.parse(row.updated_at))
    && typeof row.history_id === "string"
    && UUID_PATTERN.test(row.history_id)
    && typeof row.audit_id === "string"
    && UUID_PATTERN.test(row.audit_id);
  if (!valid) return null;
  return {
    id: row.order_id.toLowerCase(),
    orderStatus: row.order_status,
    updatedAt: row.updated_at,
    historyId: row.history_id,
    auditId: row.audit_id,
  };
}

function createOrderStatusHandler(authorize = requireAdmin) {
  return async function orderStatus(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (!req || req.method !== "POST") {
      res.setHeader("Allow", "POST");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }

    const contentType = getHeader(req, "content-type");
    if (contentType === undefined || !JSON_CONTENT_TYPE.test(contentType)) {
      return res.status(415).json({ ok: false, error: "Request body must be JSON." });
    }

    let body;
    try {
      body = req.body;
      if (typeof body === "string") body = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError || (isRecord(error) && error.statusCode === 400)) {
        return res.status(400).json({ ok: false, error: "Request body must be valid JSON." });
      }
      console.error({ stage: "order_status_body", type: "UnexpectedBodyError" });
      return res.status(400).json({ ok: false, error: "Request body must be valid JSON." });
    }

    let auth;
    try {
      auth = await authorize(req);
    } catch (error) {
      if (error instanceof ApiAuthenticationError && AUTH_STATUS_CODES.has(error.statusCode)) {
        if (error.statusCode === 401) res.setHeader("WWW-Authenticate", "Bearer");
        return res.status(error.statusCode).json({ ok: false, error: error.message });
      }
      console.error({ stage: "admin_authorization", type: "UnexpectedAuthorizationError" });
      return res.status(503).json({ ok: false, error: UNAVAILABLE_MESSAGE });
    }
    if (
      !auth
      || !auth.supabase
      || typeof auth.supabase.rpc !== "function"
      || !auth.user
      || typeof auth.user.id !== "string"
    ) {
      console.error({ stage: "admin_authorization", type: "InvalidAuthorizationResult" });
      return res.status(503).json({ ok: false, error: UNAVAILABLE_MESSAGE });
    }

    let args;
    try {
      args = parseStatusChange(body);
    } catch (error) {
      if (error instanceof BodyValidationError) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      return res.status(400).json({ ok: false, error: "Invalid request body." });
    }

    let result;
    try {
      result = await auth.supabase.rpc(RPC_NAME, args);
    } catch {
      console.error({ stage: "order_status_rpc", type: "RpcRequestError" });
      return res.status(500).json({ ok: false, error: UPDATE_ERROR_MESSAGE });
    }

    if (!isRecord(result) || !Object.hasOwn(result, "error") || !Object.hasOwn(result, "data")) {
      console.error({ stage: "order_status_rpc", type: "InvalidRpcResponseShape" });
      return res.status(500).json({ ok: false, error: UPDATE_ERROR_MESSAGE });
    }

    if (result.error !== null) {
      const code = isRecord(result.error) && typeof result.error.code === "string"
        ? result.error.code
        : undefined;
      const mapping = code === undefined ? undefined : SQLSTATE_RESPONSES.get(code);
      if (mapping) {
        const message = mapping.passMessage
          ? safeDatabaseMessage(result.error, mapping.fallback)
          : mapping.fallback;
        return res.status(mapping.status).json({ ok: false, error: message, code });
      }
      const entry = { stage: "order_status_rpc", type: "DatabaseError" };
      if (code !== undefined && /^[0-9A-Z]{5}$|^PGRST[0-9]{3}$/.test(code)) entry.code = code;
      console.error(entry);
      return res.status(500).json({ ok: false, error: UPDATE_ERROR_MESSAGE });
    }

    const order = parseResultRow(result.data, args);
    if (!order) {
      console.error({ stage: "order_status_rpc", type: "InvalidResultRow" });
      return res.status(500).json({ ok: false, error: UPDATE_ERROR_MESSAGE });
    }

    return res.status(200).json({ ok: true, order });
  };
}

module.exports = createOrderStatusHandler();
module.exports.createOrderStatusHandler = createOrderStatusHandler;
module.exports.parseStatusChange = parseStatusChange;
module.exports.SQLSTATE_RESPONSES = SQLSTATE_RESPONSES;
