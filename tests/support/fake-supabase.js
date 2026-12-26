// In-memory stand-in for the user-scoped Supabase client used by the admin
// API tests. It implements the read-only query-builder calls the admin
// endpoints use, knows only the real columns of each table (from
// supabase/staging/001_baseline.sql plus the guest-order migration), returns
// at most 1000 rows per request like Supabase, and records every call. Any
// write method throws and is recorded, so tests can prove there are none.
// Database functions other than is_admin are refused unless a test supplies
// their result through options.rpcResults (name -> result or function(args)).

const SCHEMA = {
  customers: ["id", "full_name", "phone", "created_at"],
  profiles: ["id", "role", "created_at"],
  orders: [
    "id", "order_number", "customer_id", "customer_name", "customer_phone",
    "fulfillment_type", "delivery_address", "payment_method", "payment_status",
    "order_status", "subtotal_paise", "total_paise", "created_at", "updated_at",
    "preferred_time", "customer_notes",
  ],
  order_items: [
    "id", "order_id", "item_name", "quantity", "unit_price_paise", "customisations", "created_at",
  ],
  payments: [
    "id", "order_id", "provider", "provider_order_id", "provider_payment_id", "amount_paise",
    "payment_method", "status", "created_at", "updated_at",
  ],
};

const WRITE_METHODS = ["insert", "update", "upsert", "delete"];

function compareValues(a, b, column) {
  if (column.endsWith("_at")) {
    return new Date(a).getTime() - new Date(b).getTime();
  }
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function likeToRegExp(pattern, flags) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[%*]/g, ".*");
  return new RegExp(`^${escaped}$`, flags);
}

function parseOr(expression) {
  return expression.split(",").map((part) => {
    const [column, operator, ...rest] = part.split(".");
    return { column, operator, value: rest.join(".") };
  });
}

function matchesCondition(row, { column, operator, value }) {
  const actual = row[column];
  switch (operator) {
    case "eq": return actual !== null && actual !== undefined && String(actual) === String(value);
    case "like": return typeof actual === "string" && likeToRegExp(value, "").test(actual);
    case "ilike": return typeof actual === "string" && likeToRegExp(value, "i").test(actual);
    default: throw new Error(`fake: unsupported or() operator ${operator}`);
  }
}

function createFakeSupabase(data = {}, options = {}) {
  const {
    maxRows = 1000,
    failTables = [],
    user = { id: "00000000-0000-4000-8000-000000000001", email: "owner@example.invalid" },
    isAdmin = true,
    userError = null,
    roleError = null,
    rpcResults = {},
  } = options;
  const tables = Object.fromEntries(
    Object.keys(SCHEMA).map((name) => [name, (data[name] || []).map((row) => ({ ...row }))])
  );
  const calls = [];
  const writes = [];
  const rpcCalls = [];

  function from(table) {
    if (!Object.hasOwn(SCHEMA, table)) throw new Error(`fake: unknown table ${table}`);
    const state = {
      table,
      columns: null,
      count: null,
      head: false,
      filters: [],
      orders: [],
      range: null,
      single: false,
      ops: [],
    };
    calls.push(state);

    const builder = {
      select(columns = "*", selectOptions = {}) {
        state.ops.push("select");
        state.columns = columns;
        state.count = selectOptions.count || null;
        state.head = selectOptions.head === true;
        return builder;
      },
      eq(column, value) { state.ops.push(`eq:${column}`); state.filters.push((row) => row[column] !== null && row[column] !== undefined && String(row[column]) === String(value)); return builder; },
      neq(column, value) { state.ops.push(`neq:${column}`); state.filters.push((row) => String(row[column]) !== String(value)); return builder; },
      gte(column, value) { state.ops.push(`gte:${column}`); state.filters.push((row) => compareValues(row[column], value, column) >= 0); return builder; },
      lt(column, value) { state.ops.push(`lt:${column}`); state.filters.push((row) => compareValues(row[column], value, column) < 0); return builder; },
      lte(column, value) { state.ops.push(`lte:${column}`); state.filters.push((row) => compareValues(row[column], value, column) <= 0); return builder; },
      in(column, values) { state.ops.push(`in:${column}`); state.filters.push((row) => values.map(String).includes(String(row[column]))); return builder; },
      ilike(column, pattern) { state.ops.push(`ilike:${column}`); state.filters.push((row) => matchesCondition(row, { column, operator: "ilike", value: pattern })); return builder; },
      or(expression) {
        state.ops.push(`or:${expression}`);
        const conditions = parseOr(expression);
        state.filters.push((row) => conditions.some((condition) => matchesCondition(row, condition)));
        return builder;
      },
      order(column, { ascending = true } = {}) { state.ops.push(`order:${column}`); state.orders.push({ column, ascending }); return builder; },
      range(start, end) { state.ops.push(`range:${start}-${end}`); state.range = [start, end]; return builder; },
      maybeSingle() { state.ops.push("maybeSingle"); state.single = true; return builder; },
      then(resolve, reject) {
        return Promise.resolve().then(execute).then(resolve, reject);
      },
    };
    for (const method of WRITE_METHODS) {
      builder[method] = () => {
        writes.push({ table, method });
        throw new Error(`fake: write method ${method} called on ${table}`);
      };
    }

    function execute() {
      if (failTables.includes(table)) {
        return { data: null, count: null, error: { code: "XX000", message: "sensitive database detail" } };
      }
      if (state.columns === null) throw new Error("fake: select() was not called");
      const requested = state.columns === "*" ? SCHEMA[table] : state.columns.split(",");
      for (const column of requested) {
        if (!SCHEMA[table].includes(column)) {
          return { data: null, count: null, error: { code: "42703", message: `column ${column} does not exist` } };
        }
      }

      let rows = tables[table].filter((row) => state.filters.every((filter) => filter(row)));
      for (const { column, ascending } of [...state.orders].reverse()) {
        rows = [...rows].sort((a, b) => (ascending ? 1 : -1) * compareValues(a[column], b[column], column));
      }
      const total = rows.length;
      const count = state.count === "exact" ? total : null;
      if (state.head) return { data: null, count, error: null };

      if (state.range) {
        const [start, end] = state.range;
        if (start > 0 && start >= total) {
          return { data: null, count: null, error: { code: "PGRST103", message: "Requested range not satisfiable" } };
        }
        rows = rows.slice(start, end + 1);
      }
      rows = rows.slice(0, maxRows);
      const projected = rows.map((row) => Object.fromEntries(requested.map((column) => [column, row[column] ?? null])));

      if (state.single) {
        if (projected.length > 1) return { data: null, count, error: { code: "PGRST116", message: "multiple rows" } };
        return { data: projected[0] || null, count, error: null };
      }
      return { data: projected, count, error: null };
    }

    return builder;
  }

  const client = {
    from,
    auth: {
      async getUser() {
        if (userError) return { data: { user: null }, error: userError };
        return { data: { user }, error: null };
      },
    },
    async rpc(name, args) {
      rpcCalls.push({ name, args });
      if (name !== "is_admin") {
        if (!Object.hasOwn(rpcResults, name)) throw new Error(`fake: unexpected rpc ${name}`);
        const result = rpcResults[name];
        return typeof result === "function" ? result(args) : result;
      }
      if (roleError) return { data: null, error: roleError };
      return { data: isAdmin, error: null };
    },
  };

  return { client, calls, writes, rpcCalls, tables };
}

module.exports = { SCHEMA, createFakeSupabase };
