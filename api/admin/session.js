// GET /api/admin/session
// Confirms that the caller's Supabase access token is valid and belongs to an
// administrator. Verification happens on the server through requireAdmin():
// Supabase Auth checks the token, then is_admin() runs as that user. Nothing
// the browser sends besides the Bearer token is trusted, and this endpoint
// never uses the service-role key.
const {
  ApiAuthenticationError,
  requireAdmin,
} = require("../../lib/api-auth");

const AUTH_STATUS_CODES = new Set([401, 403, 503]);
const UNAVAILABLE_MESSAGE = "Authorization service is unavailable.";

function createAdminSessionHandler(authorize = requireAdmin) {
  return async function adminSession(req, res) {
    // Responses describe one user's access: never let a browser or proxy cache them.
    res.setHeader("Cache-Control", "no-store");

    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }

    let result;
    try {
      result = await authorize(req);
    } catch (error) {
      if (
        error instanceof ApiAuthenticationError
        && AUTH_STATUS_CODES.has(error.statusCode)
      ) {
        if (error.statusCode === 401) {
          res.setHeader("WWW-Authenticate", "Bearer");
        }
        return res.status(error.statusCode).json({ ok: false, error: error.message });
      }
      console.error({ stage: "admin_session", type: "UnexpectedAuthorizationError" });
      return res.status(503).json({ ok: false, error: UNAVAILABLE_MESSAGE });
    }

    const user = result && result.user;
    if (!user || typeof user.id !== "string" || user.id.length === 0) {
      console.error({ stage: "admin_session", type: "InvalidVerifiedUser" });
      return res.status(503).json({ ok: false, error: UNAVAILABLE_MESSAGE });
    }

    return res.status(200).json({
      ok: true,
      user: {
        id: user.id,
        email: typeof user.email === "string" && user.email.length > 0 ? user.email : null,
      },
    });
  };
}

module.exports = createAdminSessionHandler();
module.exports.createAdminSessionHandler = createAdminSessionHandler;
