const { createSupabaseUserClient } = require("./supabase");

const BEARER_TOKEN_PATTERN = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i;
const INVALID_TOKEN_CODES = new Set([
  "bad_jwt",
  "invalid_jwt",
  "session_not_found",
]);

class ApiAuthenticationError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "ApiAuthenticationError";
    this.statusCode = statusCode;
  }
}

function getBearerToken(req) {
  const headers = req && req.headers;
  if (!headers || typeof headers !== "object") return null;
  if (
    headers.authorization !== undefined
    && headers.Authorization !== undefined
  ) {
    return null;
  }

  const authorization = headers.authorization === undefined
    ? headers.Authorization
    : headers.authorization;
  if (typeof authorization !== "string") return null;

  const match = BEARER_TOKEN_PATTERN.exec(authorization);
  return match ? match[1] : null;
}

function isAuthenticationRejection(error) {
  return error !== null
    && typeof error === "object"
    && (
      error.status === 401
      || INVALID_TOKEN_CODES.has(error.code)
    );
}

function isSupabaseResponse(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.hasOwn(value, "data")
    && Object.hasOwn(value, "error");
}

function createRequireAdmin(createUserClient = createSupabaseUserClient) {
  return async function requireAdmin(req) {
    const token = getBearerToken(req);
    if (!token) {
      throw new ApiAuthenticationError(401, "Authentication is required.");
    }

    let supabase;
    try {
      supabase = createUserClient(token);
    } catch {
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }

    let userResult;
    try {
      userResult = await supabase.auth.getUser(token);
    } catch (error) {
      if (isAuthenticationRejection(error)) {
        throw new ApiAuthenticationError(401, "Authentication is invalid or expired.");
      }
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }

    if (!isSupabaseResponse(userResult)) {
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }

    if (userResult.error !== null) {
      if (isAuthenticationRejection(userResult.error)) {
        throw new ApiAuthenticationError(401, "Authentication is invalid or expired.");
      }
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }

    const user = userResult && userResult.data && userResult.data.user;
    if (!user || typeof user.id !== "string" || user.id.length === 0) {
      throw new ApiAuthenticationError(401, "Authentication is invalid or expired.");
    }

    let roleResult;
    try {
      roleResult = await supabase.rpc("is_admin");
    } catch {
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }

    if (
      !isSupabaseResponse(roleResult)
      || roleResult.error !== null
      || typeof roleResult.data !== "boolean"
    ) {
      throw new ApiAuthenticationError(
        503,
        "Authorization service is unavailable."
      );
    }
    if (!roleResult.data) {
      throw new ApiAuthenticationError(403, "Admin access is required.");
    }

    return { user, supabase };
  };
}

const requireAdmin = createRequireAdmin();

module.exports = {
  ApiAuthenticationError,
  createRequireAdmin,
  getBearerToken,
  requireAdmin,
};
