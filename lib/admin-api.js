// Shared building blocks for the read-only admin API (api/admin/*).
//
// Every admin endpoint is created with createAdminGetHandler(), which:
//   1. sets Cache-Control: no-store on every response;
//   2. accepts GET only (405 with Allow: GET otherwise);
//   3. calls requireAdmin(req) before anything else is read, so the caller's
//      token is verified by Supabase Auth and is_admin() runs as that user;
//   4. validates the query string strictly (unknown, repeated or malformed
//      parameters are rejected with 400);
//   5. passes the handler only the user-scoped Supabase client returned by
//      requireAdmin(), so row-level security applies to every query;
//   6. turns database errors into a generic message, never exposing details.
// The service-role client is deliberately not imported anywhere in this file.
const {
  ApiAuthenticationError,
  requireAdmin,
} = require("./api-auth");

const AUTH_STATUS_CODES = new Set([401, 403, 503]);
const UNAVAILABLE_MESSAGE = "Authorization service is unavailable.";
const LOAD_ERROR_MESSAGE = "Could not load data. Please try again.";

const ORDER_STATUSES = Object.freeze([
  "pending",
  "confirmed",
  "preparing",
  "ready",
  "completed",
  "cancelled",
]);
const PAYMENT_METHODS = Object.freeze(["online", "cash_on_pickup"]);
const PAYMENT_STATUSES = Object.freeze(["pending", "paid", "failed", "refunded", "cash_due"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
// Letters (any language), digits, spaces and . ' - only: no wildcard, comma
// or bracket characters can reach a database filter.
const SEARCH_PATTERN = /^[\p{L}\p{N} .'-]+$/u;
const MAX_SEARCH_LENGTH = 50;
const MAX_DATE_RANGE_DAYS = 366;

// Supabase returns at most 1000 rows per request; aggregation reads in pages
// and refuses to report totals above this many rows.
const DATABASE_PAGE_SIZE = 1000;
const MAX_AGGREGATE_ROWS = 5000;

// India Standard Time has no daylight saving: always UTC+05:30.
const KOLKATA_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

class QueryValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "QueryValidationError";
  }
}

class DataQueryError extends Error {
  constructor(stage, code) {
    super(LOAD_ERROR_MESSAGE);
    this.name = "DataQueryError";
    this.stage = stage;
    this.code = typeof code === "string" ? code : undefined;
  }
}

class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotFoundError";
  }
}

// ---------------------------------------------------------------------------
// Query-string validation
// ---------------------------------------------------------------------------

// spec: { name: parser(value) }. A parser receives the trimmed string, or
// undefined when the parameter is absent or empty, and returns the parsed value.
function parseQuery(query, spec) {
  const source = query && typeof query === "object" ? query : {};
  for (const key of Object.keys(source)) {
    if (!Object.hasOwn(spec, key)) {
      throw new QueryValidationError(`Unknown query parameter: ${key}.`);
    }
  }
  const result = {};
  for (const [key, parser] of Object.entries(spec)) {
    const raw = source[key];
    if (Array.isArray(raw)) {
      throw new QueryValidationError(`Query parameter ${key} must be given once.`);
    }
    if (raw !== undefined && typeof raw !== "string") {
      throw new QueryValidationError(`Query parameter ${key} is invalid.`);
    }
    const value = raw === undefined || raw.trim() === "" ? undefined : raw.trim();
    result[key] = parser(value, key);
  }
  return result;
}

function integerParam({ min, max, fallback }) {
  return (value, key) => {
    if (value === undefined) return fallback;
    if (!/^[0-9]{1,9}$/.test(value)) {
      throw new QueryValidationError(`${key} must be a whole number.`);
    }
    const number = Number(value);
    if (number < min || number > max) {
      throw new QueryValidationError(`${key} must be between ${min} and ${max}.`);
    }
    return number;
  };
}

function enumParam(allowed) {
  return (value, key) => {
    if (value === undefined) return undefined;
    if (!allowed.includes(value)) {
      throw new QueryValidationError(`${key} must be one of: ${allowed.join(", ")}.`);
    }
    return value;
  };
}

function dateParam(value, key) {
  if (value === undefined) return undefined;
  const match = DATE_PATTERN.exec(value);
  if (!match) throw new QueryValidationError(`${key} must be a date in YYYY-MM-DD format.`);
  const [year, month, day] = match.slice(1).map(Number);
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  if (
    year < 2020 || year > 2100
    || check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
  ) {
    throw new QueryValidationError(`${key} is not a valid date.`);
  }
  return value;
}

function searchParam(value, key) {
  if (value === undefined) return undefined;
  if (value.length > MAX_SEARCH_LENGTH || !SEARCH_PATTERN.test(value)) {
    throw new QueryValidationError(
      `${key} may contain up to ${MAX_SEARCH_LENGTH} letters, numbers, spaces, dots, apostrophes or hyphens.`
    );
  }
  return value;
}

function uuidParam(value, key) {
  if (value === undefined || !UUID_PATTERN.test(value)) {
    throw new QueryValidationError(`${key} must be a valid id.`);
  }
  return value.toLowerCase();
}

// ---------------------------------------------------------------------------
// Asia/Kolkata calendar days
// ---------------------------------------------------------------------------

// The Kolkata calendar date (YYYY-MM-DD) for an instant.
function kolkataDate(now = new Date()) {
  return new Date(now.getTime() + KOLKATA_OFFSET_MS).toISOString().slice(0, 10);
}

// The UTC instant at which a Kolkata calendar day starts.
function kolkataDayStart(date) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day) - KOLKATA_OFFSET_MS);
}

// Inclusive from/to Kolkata dates as a half-open UTC range [start, end).
function kolkataDateRange(from, to) {
  if (from && to && from > to) {
    throw new QueryValidationError("from must not be after to.");
  }
  const start = from ? kolkataDayStart(from) : undefined;
  const end = to ? new Date(kolkataDayStart(to).getTime() + DAY_MS) : undefined;
  if (start && end && (end - start) / DAY_MS > MAX_DATE_RANGE_DAYS) {
    throw new QueryValidationError(`The date range may cover at most ${MAX_DATE_RANGE_DAYS} days.`);
  }
  return { start, end };
}

// ---------------------------------------------------------------------------
// Database helpers (user-scoped client only)
// ---------------------------------------------------------------------------

function assertResult(result, stage) {
  if (!result || typeof result !== "object" || result.error) {
    throw new DataQueryError(stage, result && result.error && result.error.code);
  }
  return result;
}

// Runs a head-only exact count. buildQuery(select) must apply the filters.
async function countRows(buildQuery, stage) {
  const result = assertResult(
    await buildQuery((table) => table.select("id", { count: "exact", head: true })),
    stage
  );
  if (!Number.isSafeInteger(result.count) || result.count < 0) {
    throw new DataQueryError(stage);
  }
  return result.count;
}

// Reads every row matching a query, in pages, and confirms the total against
// an exact count. buildQuery(from, to) must return the same filtered query
// with a stable order and .range(from, to) applied, requesting an exact count.
// Resolves { complete: true, rows } or { complete: false, rows: [], count }
// when there are more than maxRows rows or the data changed while reading.
async function readAllRows(buildQuery, stage, maxRows = MAX_AGGREGATE_ROWS) {
  const rows = [];
  let expected;
  for (let offset = 0; ; offset += DATABASE_PAGE_SIZE) {
    const raw = await buildQuery(offset, offset + DATABASE_PAGE_SIZE - 1);
    // Rows removed while reading can push a later page past the end.
    if (raw && raw.error && raw.error.code === RANGE_NOT_SATISFIABLE) {
      return { complete: false, rows: [], count: expected };
    }
    const result = assertResult(raw, stage);
    if (!Array.isArray(result.data) || !Number.isSafeInteger(result.count)) {
      throw new DataQueryError(stage);
    }
    if (expected === undefined) {
      expected = result.count;
      if (expected > maxRows) return { complete: false, rows: [], count: expected };
    } else if (result.count !== expected) {
      return { complete: false, rows: [], count: result.count };
    }
    rows.push(...result.data);
    if (result.data.length === 0 || rows.length >= expected) break;
  }
  if (rows.length !== expected) return { complete: false, rows: [], count: expected };
  return { complete: true, rows };
}

// PostgREST answers 416 (PGRST103) when a page starts beyond the last row.
const RANGE_NOT_SATISFIABLE = "PGRST103";

// Reads one page of rows with an exact total. buildPage() returns the paged
// query (with { count: "exact" }); buildCount(select) returns the same filters
// for a head-only count, used when the page is past the end of the results.
async function readPage(buildPage, buildCount, stage) {
  const result = await buildPage();
  if (result && result.error && result.error.code === RANGE_NOT_SATISFIABLE) {
    return { rows: [], total: await countRows(buildCount, `${stage}_count`) };
  }
  assertResult(result, stage);
  if (!Array.isArray(result.data) || !Number.isSafeInteger(result.count)) {
    throw new DataQueryError(stage);
  }
  return { rows: result.data, total: result.count };
}

// Adds non-negative integer paise amounts; returns null if any amount is
// missing, not an integer, or the sum would lose precision.
function sumPaise(values) {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

function pageInfo(page, pageSize, total) {
  return {
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

// ---------------------------------------------------------------------------
// Handler wrapper
// ---------------------------------------------------------------------------

function createAdminGetHandler({ querySpec, handle }, authorize = requireAdmin, clock = () => new Date()) {
  return async function adminGetHandler(req, res) {
    res.setHeader("Cache-Control", "no-store");

    if (!req || req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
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
    if (!auth || !auth.supabase || !auth.user || typeof auth.user.id !== "string") {
      console.error({ stage: "admin_authorization", type: "InvalidAuthorizationResult" });
      return res.status(503).json({ ok: false, error: UNAVAILABLE_MESSAGE });
    }

    let params;
    try {
      params = parseQuery(req.query, querySpec);
    } catch (error) {
      if (error instanceof QueryValidationError) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      return res.status(400).json({ ok: false, error: "Invalid query parameters." });
    }

    try {
      const body = await handle({ supabase: auth.supabase, params, now: clock() });
      return res.status(200).json({ ok: true, ...body });
    } catch (error) {
      if (error instanceof QueryValidationError) {
        return res.status(400).json({ ok: false, error: error.message });
      }
      if (error instanceof NotFoundError) {
        return res.status(404).json({ ok: false, error: error.message });
      }
      const entry = { stage: error instanceof DataQueryError ? error.stage : "admin_handler" };
      entry.type = error instanceof DataQueryError ? "DataQueryError" : "UnexpectedError";
      if (error instanceof DataQueryError && error.code) entry.code = error.code;
      console.error(entry);
      return res.status(500).json({ ok: false, error: LOAD_ERROR_MESSAGE });
    }
  };
}

module.exports = {
  DATABASE_PAGE_SIZE,
  DataQueryError,
  MAX_AGGREGATE_ROWS,
  NotFoundError,
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  QueryValidationError,
  assertResult,
  countRows,
  createAdminGetHandler,
  dateParam,
  enumParam,
  integerParam,
  kolkataDate,
  kolkataDateRange,
  kolkataDayStart,
  pageInfo,
  parseQuery,
  readAllRows,
  readPage,
  searchParam,
  sumPaise,
  uuidParam,
};
