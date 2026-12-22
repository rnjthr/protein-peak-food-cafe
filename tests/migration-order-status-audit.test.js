// Static checks of the M1 migration source (order status history, admin audit
// log, append-only triggers and the order-status guard).
//
// These tests read the SQL text only. They catch drafting mistakes and
// regressions, but they do NOT prove PostgreSQL runtime security: grants,
// RLS, triggers and the migration's own verification block must still be
// exercised against a real database (STAGING, after separate approval).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const FILE = "20261220100000_order_status_history_and_audit.sql";
const RAW = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
// SQL without -- comments (the migration has no "--" inside string literals).
const SQL = RAW.replace(/--[^\n]*/g, "");
const STATUSES = ["pending", "confirmed", "preparing", "ready", "completed", "cancelled"];
// Untracked staging baseline: the repository evidence for the existing
// orders.order_status CHECK. Read only; absent in clean checkouts.
const BASELINE = path.join(ROOT, "supabase", "staging", "001_baseline.sql");

function block(name) {
  const match = SQL.match(new RegExp(`DO \\$${name}\\$([\\s\\S]*?)\\$${name}\\$;`));
  assert.ok(match, `DO block $${name}$ not found`);
  return match[1];
}

function createTable(name) {
  const match = SQL.match(new RegExp(`CREATE TABLE public\\.${name} \\(([\\s\\S]*?)\\n\\);`));
  assert.ok(match, `CREATE TABLE public.${name} not found`);
  return match[1];
}

function createFunction(name) {
  const match = SQL.match(new RegExp(
    `CREATE FUNCTION public\\.${name}\\(\\)([\\s\\S]*?)AS \\$function\\$([\\s\\S]*?)\\$function\\$;`
  ));
  assert.ok(match, `CREATE FUNCTION public.${name}() not found`);
  return { header: match[1], body: match[2] };
}

function statementsMatching(pattern) {
  return SQL.split(";").map((s) => s.trim()).filter((s) => pattern.test(s));
}

const HISTORY = createTable("order_status_history");
const AUDIT = createTable("admin_audit_log");

test("M1 is one new timestamped migration that runs after all existing ones, in one transaction", () => {
  const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
  assert.match(FILE, /^\d{14}_[a-z0-9_]+\.sql$/);
  const later = files.filter((name) => name > FILE);
  assert.ok(later.every((name) => name.slice(0, 14) > FILE.slice(0, 14)), "sorts after every earlier migration");
  assert.ok(files.filter((name) => name < FILE).every((name) => name.slice(0, 14) < FILE.slice(0, 14)));
  assert.equal(new Set(files.map((name) => name.slice(0, 14))).size, files.length, "timestamp is unique");
  assert.match(SQL.trim(), /^BEGIN;/);
  assert.match(SQL.trim(), /COMMIT;$/);
  assert.equal((SQL.match(/^\s*BEGIN;/gm) || []).length, 1);
  assert.equal((SQL.match(/^\s*COMMIT;/gm) || []).length, 1);
});

test("order_status_history has the approved columns, types and defaults", () => {
  for (const pattern of [
    /\bid uuid PRIMARY KEY DEFAULT pg_catalog\.gen_random_uuid\(\)/,
    /\border_id uuid NOT NULL\s+REFERENCES public\.orders \(id\) ON DELETE RESTRICT/,
    /\bchange_type text NOT NULL DEFAULT 'transition'/,
    /\bfrom_status text NOT NULL/,
    /\bto_status text NOT NULL/,
    /\bchanged_by uuid NOT NULL,/,
    /\bchanged_at timestamptz NOT NULL DEFAULT pg_catalog\.now\(\)/,
    /\breason text,/,
  ]) {
    assert.match(HISTORY, pattern);
  }
});

test("admin_audit_log has the approved columns, types and defaults", () => {
  for (const pattern of [
    /\bid uuid PRIMARY KEY DEFAULT pg_catalog\.gen_random_uuid\(\)/,
    /\bactor_id uuid NOT NULL,/,
    /\baction text NOT NULL,/,
    /\btarget_table text NOT NULL,/,
    /\btarget_id uuid,/,
    /\bdetails jsonb NOT NULL DEFAULT '\{\}'::jsonb/,
    /\bcreated_at timestamptz NOT NULL DEFAULT pg_catalog\.now\(\)/,
  ]) {
    assert.match(AUDIT, pattern);
  }
});

test("history keeps its order with ON DELETE RESTRICT; no cascade, and no admin/user foreign keys", () => {
  // A foreign key is "REFERENCES <table> (" ('REFERENCES' also appears as a
  // privilege name in the verification block).
  assert.equal((SQL.match(/\bREFERENCES\s+[\w.]+\s*\(/g) || []).length, 1, "exactly one foreign key in the migration");
  assert.match(HISTORY, /REFERENCES public\.orders \(id\) ON DELETE RESTRICT/);
  assert.doesNotMatch(SQL, /ON DELETE CASCADE|ON DELETE SET NULL/);
  assert.doesNotMatch(SQL, /auth\.users/);
  assert.doesNotMatch(AUDIT, /REFERENCES/);
  // The verification block also checks this in the database.
  assert.match(block("verification"), /c\.confdeltype = 'r'/);
});

test("status values are limited to the six existing statuses and must change", () => {
  const list = STATUSES.map((status) => `'${status}'`).join(", ");
  assert.ok(HISTORY.includes(`CHECK (from_status IN (${list}))`), "from_status check");
  assert.ok(HISTORY.includes(`CHECK (to_status IN (${list}))`), "to_status check");
  assert.match(HISTORY, /CHECK \(change_type IN \('transition', 'correction'\)\)/);
  assert.match(HISTORY, /CHECK \(from_status <> to_status\)/);
});

test("reasons are 3-500 characters, without edge or whitespace-only text, and required for cancellations and corrections", () => {
  assert.match(HISTORY, /reason IS NULL\s+OR \(\s+pg_catalog\.char_length\(reason\) BETWEEN 3 AND 500\s+AND reason !~ '\^\[\[:space:\]\]'\s+AND reason !~ '\[\[:space:\]\]\$'\s+AND reason ~ '\[\^\[:space:\]\]'\s+\)/);
  // btrim() only strips spaces by default; tabs and newlines need the class.
  assert.doesNotMatch(HISTORY, /btrim/);
  assert.match(HISTORY, /\(to_status <> 'cancelled' AND change_type <> 'correction'\)\s+OR reason IS NOT NULL/);
});

test("the audit log only allows the approved action, target and a small, PII-free details object", () => {
  assert.match(AUDIT, /CHECK \(action IN \('order_status_updated'\)\)/);
  assert.match(AUDIT, /CHECK \(target_table IN \('orders'\)\)/);
  assert.match(AUDIT, /CHECK \(pg_catalog\.jsonb_typeof\(details\) = 'object'\)/);
  assert.match(AUDIT, /CHECK \(pg_catalog\.octet_length\(details::text\) <= 2048\)/);
  const keys = AUDIT.match(/details - ARRAY\[([^\]]+)\]::text\[\]\)\s+= '\{\}'::jsonb/);
  assert.ok(keys, "details keys are restricted to an allowlist");
  const allowed = keys[1].split(",").map((key) => key.trim().replace(/'/g, ""));
  assert.deepEqual(allowed, ["from_status", "to_status", "history_id", "change_type", "reason_provided"]);
  for (const forbidden of ["phone", "address", "name", "token", "reason", "email"]) {
    assert.ok(!allowed.includes(forbidden), `${forbidden} is not an allowed details key`);
  }
});

test("required indexes exist", () => {
  for (const pattern of [
    /CREATE INDEX order_status_history_order_changed_idx\s+ON public\.order_status_history \(order_id, changed_at\);/,
    /CREATE INDEX order_status_history_changed_by_idx\s+ON public\.order_status_history \(changed_by, changed_at DESC\);/,
    /CREATE INDEX admin_audit_log_actor_created_idx\s+ON public\.admin_audit_log \(actor_id, created_at DESC\);/,
    /CREATE INDEX admin_audit_log_action_created_idx\s+ON public\.admin_audit_log \(action, created_at DESC\);/,
    /CREATE INDEX admin_audit_log_target_created_idx\s+ON public\.admin_audit_log \(target_table, target_id, created_at DESC\);/,
  ]) {
    assert.match(SQL, pattern);
  }
});

test("RLS is enabled (not forced) with exactly one admin SELECT policy per table and no write policies", () => {
  assert.match(SQL, /ALTER TABLE public\.order_status_history ENABLE ROW LEVEL SECURITY;/);
  assert.match(SQL, /ALTER TABLE public\.admin_audit_log ENABLE ROW LEVEL SECURITY;/);
  assert.doesNotMatch(SQL, /FORCE ROW LEVEL SECURITY/);
  const policies = statementsMatching(/^CREATE POLICY/);
  assert.equal(policies.length, 2);
  for (const [name, table] of [
    ["order_status_history_select_admin", "order_status_history"],
    ["admin_audit_log_select_admin", "admin_audit_log"],
  ]) {
    const policy = policies.find((statement) => statement.includes(name));
    assert.ok(policy, name);
    assert.match(policy, new RegExp(`ON public\\.${table}\\s+AS PERMISSIVE\\s+FOR SELECT\\s+TO authenticated\\s+USING \\(\\(SELECT public\\.is_admin\\(\\)\\)\\)$`));
  }
  assert.doesNotMatch(SQL, /FOR (INSERT|UPDATE|DELETE|ALL)\b/);
  assert.doesNotMatch(SQL, /WITH CHECK/);
  // Existing policies are not altered or dropped.
  assert.doesNotMatch(SQL, /\b(ALTER|DROP) POLICY\b/);
});

test("table and column privileges are revoked from every application role explicitly", () => {
  assert.match(SQL, /REVOKE ALL PRIVILEGES ON TABLE\s+public\.order_status_history,\s+public\.admin_audit_log\s+FROM PUBLIC, anon, authenticated, service_role;/);
  const columns = block("column_revokes");
  assert.match(columns, /ARRAY\['order_status_history', 'admin_audit_log'\]/);
  assert.match(columns, /REVOKE ALL PRIVILEGES \(%s\) ON TABLE public\.%I FROM PUBLIC, anon, authenticated, service_role/);
  assert.doesNotMatch(SQL, /ALTER DEFAULT PRIVILEGES/, "no reliance on, or change to, default privileges");
});

test("the only grant is SELECT on the two new tables to authenticated", () => {
  const grants = statementsMatching(/^GRANT\b/);
  assert.equal(grants.length, 1);
  assert.match(grants[0], /^GRANT SELECT ON TABLE\s+public\.order_status_history,\s+public\.admin_audit_log\s+TO authenticated$/);
  assert.doesNotMatch(SQL, /GRANT (ALL|INSERT|UPDATE|DELETE|TRUNCATE|EXECUTE)/);
  assert.doesNotMatch(SQL, /TO (anon|service_role|PUBLIC)\b/);
});

test("trigger functions use invoker rights, an empty search_path and have EXECUTE revoked", () => {
  for (const name of ["reject_audit_modification", "guard_order_status_change"]) {
    const fn = createFunction(name);
    assert.match(fn.header, /RETURNS trigger\s+LANGUAGE plpgsql\s+SECURITY INVOKER\s+SET search_path = ''\s+$/);
    assert.match(SQL, new RegExp(`ALTER FUNCTION public\\.${name}\\(\\) OWNER TO postgres;`));
    assert.match(SQL, new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\(\\)\\s+FROM PUBLIC, anon, authenticated, service_role;`));
  }
  assert.doesNotMatch(SQL, /SECURITY DEFINER/, "M1 creates no definer-rights function");
  const functions = SQL.match(/CREATE (OR REPLACE )?FUNCTION/g) || [];
  assert.equal(functions.length, 2, "only the two trigger functions are created");
});

test("append-only triggers reject UPDATE, DELETE and TRUNCATE on both audit tables", () => {
  for (const table of ["order_status_history", "admin_audit_log"]) {
    assert.match(SQL, new RegExp(`CREATE TRIGGER ${table}_append_only\\s+BEFORE UPDATE OR DELETE ON public\\.${table}\\s+FOR EACH ROW EXECUTE FUNCTION public\\.reject_audit_modification\\(\\);`));
    assert.match(SQL, new RegExp(`CREATE TRIGGER ${table}_no_truncate\\s+BEFORE TRUNCATE ON public\\.${table}\\s+FOR EACH STATEMENT EXECUTE FUNCTION public\\.reject_audit_modification\\(\\);`));
  }
  const body = createFunction("reject_audit_modification").body;
  assert.match(body, /RAISE EXCEPTION/);
  assert.match(body, /ERRCODE = '42501'/);
  assert.doesNotMatch(body, /RETURN (NEW|OLD)/, "never lets the change through");
});

test("the order-status guard fires only on real status changes and needs the marker and is_admin()", () => {
  assert.match(SQL, /CREATE TRIGGER orders_status_change_guard\s+BEFORE UPDATE OF order_status ON public\.orders\s+FOR EACH ROW\s+WHEN \(OLD\.order_status IS DISTINCT FROM NEW\.order_status\)\s+EXECUTE FUNCTION public\.guard_order_status_change\(\);/);
  assert.equal((SQL.match(/CREATE TRIGGER [\s\S]*?ON public\.orders\b/g) || []).length, 1, "one trigger on orders");
  assert.doesNotMatch(SQL, /\bINSERT\b[^;]*ON public\.orders/, "guest checkout inserts are not intercepted");
  const body = createFunction("guard_order_status_change").body;
  assert.match(body, /IF NEW\.order_status IS NOT DISTINCT FROM OLD\.order_status THEN\s+RETURN NEW;/);
  assert.match(body, /pg_catalog\.current_setting\('pop\.admin_status_change', true\)\s+IS DISTINCT FROM OLD\.id::text/);
  assert.match(body, /IF NOT COALESCE\(public\.is_admin\(\), false\) THEN/);
  assert.equal((body.match(/ERRCODE = '42501'/g) || []).length, 2);
  assert.ok(body.indexOf("pop.admin_status_change") < body.indexOf("public.is_admin()"), "marker checked first");
  assert.doesNotMatch(body, /set_config/, "the guard never sets the marker");
  // The M2 contract is documented in the header.
  assert.match(RAW, /pg_catalog\.set_config\('pop\.admin_status_change', p_order_id::text, true\)/);
  assert.match(RAW, /pg_catalog\.set_config\('pop\.admin_status_change', '', true\)/);
});

test("every object reference is schema-qualified", () => {
  // Application objects are always public.-qualified (quoted names in
  // messages and the column-revoke list are excluded).
  const bareObject = /(?<![.\w'])(orders|order_status_history|admin_audit_log)(?![\w'])/g;
  const bare = [...SQL.matchAll(bareObject)]
    .map((match) => SQL.slice(Math.max(0, match.index - 30), match.index + 30).replace(/\s+/g, " "));
  // "orders" only appears unqualified inside RAISE message strings.
  const outsideMessages = bare.filter((context) => !/RAISE|Verification|order_status/.test(context));
  assert.deepEqual(outsideMessages, []);
  const bareFunction = /(?<![.\w'])(is_admin|create_guest_order|reject_audit_modification|guard_order_status_change)\s*\(/g;
  assert.deepEqual([...SQL.matchAll(bareFunction)].map((m) => m[0]), []);
  // Built-in functions are pg_catalog-qualified.
  const builtins = [
    "repeat", "jsonb_build_object", "lower", "regexp_replace", "replace", "string_to_array", "to_regrole",
    "pg_has_role", "pg_get_indexdef", "pg_get_triggerdef", "chr", "cardinality", "current_database",
    "array_to_string", "pg_backend_pid",
    "now", "gen_random_uuid", "current_setting", "set_config", "char_length", "btrim", "jsonb_typeof",
    "octet_length", "format", "to_regclass", "to_regprocedure", "has_table_privilege",
    "has_any_column_privilege", "has_function_privilege", "aclexplode", "acldefault", "pg_get_expr",
    "pg_get_constraintdef", "pg_get_functiondef", "md5", "string_agg", "array_agg", "regexp_matches",
    "count", "min", "unnest", "split_part", "substr", "length", "strpos", "array_length", "format_type",
  ];
  // String literals are ignored, except those holding SQL that is executed
  // (the probe statements); expected-definition strings and messages may
  // legitimately contain unqualified names such as "now()".
  const executable = SQL.replace(/'(?:[^']|'')*'/g, (literal) => (/INSERT INTO|pg_catalog\./.test(literal) ? literal : "''"));
  const unqualified = builtins.filter((name) => new RegExp(`(?<![.\\w])${name}\\(`).test(executable));
  assert.deepEqual(unqualified, []);
  // Catalogs are pg_catalog-qualified too.
  assert.doesNotMatch(executable, /(?<![.\w])pg_(class|proc|trigger|policy|constraint|attribute|attrdef|namespace|index|roles|db_role_setting|database|settings|stat_activity)\b(?!_)/);
});

test("preconditions run first and check role, objects, statuses and name conflicts", () => {
  const pre = block("preconditions");
  assert.ok(SQL.indexOf("DO $preconditions$") < SQL.indexOf("CREATE TABLE"), "before any change");
  for (const pattern of [
    /IF current_user <> 'postgres' THEN/,
    /pg_catalog\.to_regclass\('public\.orders'\) IS NULL/,
    /c\.relowner = 'postgres'::regrole/,
    /pg_catalog\.to_regprocedure\('public\.is_admin\(\)'\) IS NULL/,
    /'public\.create_guest_order\(text,text,text,text,text,text,text,text,jsonb\)'/,
    /a\.atttypid = 'uuid'::regtype/,
    /a\.attnotnull/,
    /IF v_constraint_count <> 1 THEN/,
    /pg_catalog\.to_regclass\('public\.order_status_history'\) IS NOT NULL/,
    /pg_catalog\.to_regclass\('public\.admin_audit_log'\) IS NOT NULL/,
    /p\.proname IN \('reject_audit_modification', 'guard_order_status_change'\)/,
    /t\.tgname = 'orders_status_change_guard'/,
  ]) {
    assert.match(pre, pattern);
  }
});

// PostgreSQL stores "col IN ('a', 'b')" on a text column as
// "col = ANY (ARRAY['a'::text, 'b'::text])" and deparses it that way.
const EXPECTED_STATUS_CHECK = `CHECK ((order_status = ANY (ARRAY[${STATUSES.map((s) => `'${s}'::text`).join(", ")}])))`;

test("the existing order_status CHECK must be exactly the expected definition, not just contain the six strings", () => {
  const pre = block("preconditions");
  // The old quoted-string extraction accepted broader logic; it is gone.
  assert.doesNotMatch(pre, /regexp_matches/);
  assert.doesNotMatch(SQL, /v_statuses/);
  const flat = pre.replace(/'\s*\|\|\s*'/g, "");
  assert.ok(flat.includes(`'${EXPECTED_STATUS_CHECK.replace(/'/g, "''")}'`), "exact deparsed expression, statuses in baseline order");
  assert.match(pre, /v_constraint_def IS DISTINCT FROM/);
  for (const pattern of [
    /c\.conname = 'orders_order_status_check'/,
    /c\.conkey = ARRAY\[v_status_attnum\]::smallint\[\]/,
    /AND c\.convalidated\s+AND c\.conislocal;/,
    /SELECT pg_catalog\.pg_get_constraintdef\(c\.oid\)\s+INTO v_constraint_def/,
  ]) {
    assert.match(pre, pattern);
  }
  assert.match(pre, /orders_order_status_check is missing or differs from the expected definition/);
  // A broader expression that still contains the same six strings differs.
  const broader = EXPECTED_STATUS_CHECK.replace(/\)\)$/, ") OR (order_status IS NOT NULL))");
  assert.ok(!flat.includes(`'${broader.replace(/'/g, "''")}'`));
});

test("the expected order_status CHECK matches the repository baseline", { skip: !fs.existsSync(BASELINE) && "staging baseline not present" }, () => {
  const baseline = fs.readFileSync(BASELINE, "utf8").replace(/\r\n/g, "\n");
  const list = STATUSES.map((status) => `'${status}'`).join(", ");
  assert.ok(baseline.includes(`CONSTRAINT orders_order_status_check\n      CHECK (order_status IN (${list})),`));
  assert.match(baseline, /order_status text NOT NULL DEFAULT 'pending'/);
  // No migration redefines it.
  for (const name of fs.readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql") && n !== FILE)) {
    const text = fs.readFileSync(path.join(MIGRATIONS, name), "utf8");
    if (name < FILE) {
      assert.doesNotMatch(text, /order_status/, name);                    // earlier migrations: unchanged rule
    } else {
      assert.doesNotMatch(text, /orders_order_status_check|ALTER\s+TABLE\s+(public\.)?orders\b[^;]*order_status/i, name); // later ones may use the column but never redefine it
    }
  }
});

test("the verification block checks tables, policies, privileges, triggers and unchanged objects", () => {
  const verification = block("verification");
  assert.ok(SQL.lastIndexOf("CREATE TRIGGER") < SQL.indexOf("DO $verification$"), "runs after every change");
  assert.ok(SQL.indexOf("DO $verification$") < SQL.lastIndexOf("COMMIT;"), "inside the transaction");
  for (const pattern of [
    // Tables, ownership and RLS.
    /c\.relowner = 'postgres'::regrole\s+AND c\.relrowsecurity\s+AND NOT c\.relforcerowsecurity/,
    /pg_catalog\.count\(\*\) FROM pg_catalog\.pg_policy AS p WHERE p\.polrelid = v_table\) <> 1/,
    /p\.polcmd = 'r'/,
    /p\.polroles = ARRAY\['authenticated'::regrole\]::oid\[\]/,
    // Privileges.
    /acl\.grantee = 0/,
    /a\.attacl IS NOT NULL/,
    /has_table_privilege\('authenticated', v_table, 'SELECT'\)/,
    /ARRAY\['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'\]/,
    /'MAINTAIN'/,
    /ARRAY\['anon'::name, 'service_role'::name\]/,
    /has_any_column_privilege\(v_role, v_table, v_privilege\)/,
    // Trigger functions.
    /NOT p\.prosecdef/,
    /has_function_privilege\('anon', v_function, 'EXECUTE'\)/,
    /has_function_privilege\('authenticated', v_function, 'EXECUTE'\)/,
    /has_function_privilege\('service_role', v_function, 'EXECUTE'\)/,
    // Triggers enabled with the right events.
    /t\.tgenabled = 'O'/,
    /'order_status_history_append_only'::name, 27/,
    /'order_status_history_no_truncate'::name, 34/,
    /'admin_audit_log_append_only'::name, 27/,
    /'admin_audit_log_no_truncate'::name, 34/,
    /'orders_status_change_guard'::name, 19/,
    /t\.tgqual IS NOT NULL/,
    // Marker exposure (details in the dedicated test below).
    /v_exposed_schemas text\[\] := ARRAY\['graphql_public', 'public'\]/,
    /strpos\(pg_catalog\.lower\(p\.prosrc\), 'admin_status_change'\) > 0/,
    // Existing objects unchanged.
    /public\.orders columns changed/,
    /public\.orders constraints changed/,
    /public\.orders grants or RLS settings changed/,
    /public\.orders policies changed/,
    /public\.create_guest_order\(\) definition, owner or grants changed/,
    /public\.is_admin\(\) definition, owner or grants changed/,
    /the migration must not create audit records/,
  ]) {
    assert.match(verification, pattern);
  }
  assert.ok((verification.match(/RAISE EXCEPTION/g) || []).length >= 25, "every check raises");
});

test("the snapshot temporary table is created unqualified, before any change, and read through pg_temp", () => {
  // A schema name is not allowed when creating a temporary table (it always
  // lives in the session's own pg_temp schema).
  assert.match(SQL, /^CREATE TEMPORARY TABLE m1_existing_objects ON COMMIT DROP AS$/m);
  assert.equal((SQL.match(/CREATE\s+(TEMPORARY|TEMP)\s+TABLE/g) || []).length, 1);
  assert.doesNotMatch(SQL, /CREATE\s+(GLOBAL\s+|LOCAL\s+)?(TEMPORARY|TEMP)\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?[\w"]+\s*\./i, "no schema-qualified temporary table");
  const created = SQL.indexOf("CREATE TEMPORARY TABLE m1_existing_objects");
  assert.ok(created > SQL.indexOf("$preconditions$;"), "after the preconditions");
  assert.ok(created < SQL.indexOf("CREATE TABLE public.order_status_history"), "before the new permanent tables");
  assert.ok(created < SQL.indexOf("CREATE TABLE public.admin_audit_log"));
  // Later references stay pg_temp-qualified, so no other object can be read instead.
  const verification = block("verification");
  for (const reference of [
    "v_before pg_temp.m1_existing_objects%ROWTYPE;",
    "v_after pg_temp.m1_existing_objects%ROWTYPE;",
    "SELECT * INTO v_before FROM pg_temp.m1_existing_objects;",
  ]) {
    assert.ok(verification.includes(reference), reference);
  }
  const references = SQL.match(/\bm1_existing_objects\b/g) || [];
  const qualified = SQL.match(/\bpg_temp\.m1_existing_objects\b/g) || [];
  assert.equal(qualified.length, 3);
  assert.equal(references.length, qualified.length + 1, "only the CREATE is unqualified");
});

test("preconditions refuse to run if any application role can UPDATE orders, without revoking anything", () => {
  const pre = block("preconditions");
  assert.match(pre, /FOREACH v_role IN ARRAY ARRAY\['anon', 'authenticated', 'service_role'\]::name\[\]/);
  assert.match(pre, /pg_catalog\.to_regrole\(v_role\) IS NULL/);
  // Every role the application role is a member of (inherited or via SET ROLE).
  assert.match(pre, /pg_catalog\.pg_has_role\(v_role, r\.oid, 'MEMBER'\)/);
  assert.match(pre, /pg_catalog\.has_table_privilege\(r\.oid, 'public\.orders'::regclass, 'UPDATE'\)/);
  assert.match(pre, /pg_catalog\.has_any_column_privilege\(r\.oid, 'public\.orders'::regclass, 'UPDATE'\)/);
  // PUBLIC, at table and column level.
  assert.match(pre, /acl\.grantee = 0\s+AND acl\.privilege_type = 'UPDATE'[\s\S]*pg_catalog\.aclexplode\(a\.attacl\)[\s\S]*acl\.privilege_type = 'UPDATE'/);
  assert.match(pre, /refusing to continue/);
  assert.ok(pre.indexOf("can UPDATE public.orders") > 0);
  assert.ok(SQL.indexOf("DO $preconditions$") < SQL.indexOf("CREATE TRIGGER orders_status_change_guard"));
  // Fail safely: nothing on orders is revoked or granted.
  assert.doesNotMatch(SQL, /(REVOKE|GRANT)[^;]*public\.orders\b/);
  // Re-checked after the changes as well.
  assert.match(block("verification"), /Verification: % can UPDATE public\.orders/);
});

test("verification compares the exact column structure of both tables", () => {
  const verification = block("verification");
  assert.match(verification, /PERFORM pg_catalog\.set_config\('search_path', '', true\);/);
  assert.ok(verification.indexOf("set_config('search_path'") < verification.indexOf("pg_get_indexdef"), "set before any deparsing");
  const history = [
    "id uuid not null gen_random_uuid()", "order_id uuid not null -", "change_type text not null ''transition''::text",
    "from_status text not null -", "to_status text not null -", "changed_by uuid not null -",
    "changed_at timestamp with time zone not null now()", "reason text null -",
  ];
  const audit = [
    "id uuid not null gen_random_uuid()", "actor_id uuid not null -", "action text not null -",
    "target_table text not null -", "target_id uuid null -", "details jsonb not null ''{}''::jsonb",
    "created_at timestamp with time zone not null now()",
  ];
  const flatten = (text) => text.replace(/'\s*\|\|\s*'/g, "");
  const flat = flatten(verification);
  assert.ok(flat.includes(`'${history.join(", ")}'`), "history columns, order, types, nullability and defaults");
  assert.ok(flat.includes(`'${audit.join(", ")}'`), "audit columns, order, types, nullability and defaults");
  // The expected strings match the CREATE TABLE statements.
  for (const column of history) assert.match(HISTORY, new RegExp(`\\b${column.split(" ")[0]} ${column.split(" ")[1]}`));
  for (const column of audit) assert.match(AUDIT, new RegExp(`\\b${column.split(" ")[0]} ${column.split(" ")[1]}`));
  assert.match(verification, /a\.attidentity <> '' OR a\.attgenerated <> ''/);
  assert.match(verification, /pg_catalog\.replace\(pg_catalog\.pg_get_expr\(d\.adbin, d\.adrelid\), 'pg_catalog\.', ''\)/);
});

test("verification compares exact CHECK constraint names, keys and index definitions", () => {
  const verification = block("verification");
  const declared = (table) => [...table.matchAll(/CONSTRAINT (\w+)/g)].map((m) => m[1]).sort();
  for (const name of declared(HISTORY)) assert.ok(verification.includes(`'${name}'`), name);
  for (const name of declared(AUDIT)) assert.ok(verification.includes(`'${name}'`), name);
  assert.equal(declared(HISTORY).length, 6);
  assert.equal(declared(AUDIT).length, 5);
  assert.match(verification, /c\.contype = 'c'\s+AND c\.convalidated/);
  assert.match(verification, /c\.contype NOT IN \('p', 'f', 'c', 'n'\)/);
  assert.match(verification, /c\.contype = 'p'\s+AND c\.conkey = ARRAY/);
  // Foreign key details.
  for (const pattern of [
    /c\.confdeltype = 'r'\s+AND c\.confupdtype = 'a'\s+AND c\.confmatchtype = 's'\s+AND NOT c\.condeferrable\s+AND c\.convalidated/,
    /a\.attname = 'order_id'/,
  ]) {
    assert.match(verification, pattern);
  }
  // All five indexes plus both primary keys, exactly.
  for (const definition of [
    "CREATE INDEX order_status_history_changed_by_idx ON public.order_status_history USING btree (changed_by, changed_at DESC)",
    "CREATE INDEX order_status_history_order_changed_idx ON public.order_status_history USING btree (order_id, changed_at)",
    "CREATE UNIQUE INDEX order_status_history_pkey ON public.order_status_history USING btree (id)",
    "CREATE INDEX admin_audit_log_action_created_idx ON public.admin_audit_log USING btree (action, created_at DESC)",
    "CREATE INDEX admin_audit_log_actor_created_idx ON public.admin_audit_log USING btree (actor_id, created_at DESC)",
    "CREATE INDEX admin_audit_log_target_created_idx ON public.admin_audit_log USING btree (target_table, target_id, created_at DESC)",
    "CREATE UNIQUE INDEX admin_audit_log_pkey ON public.admin_audit_log USING btree (id)",
  ]) {
    assert.ok(verification.includes(`'${definition}'`), definition);
  }
  assert.match(verification, /ORDER BY pg_catalog\.pg_get_indexdef\(i\.indexrelid\) COLLATE "C"/);
});

test("verification probes every constraint with inserts that are always rolled back", () => {
  const verification = block("verification");
  const probes = [...verification.matchAll(/\('((?:history|audit): [^']+)'/g)].map((m) => m[1]);
  assert.equal(probes.length, 33);
  assert.equal(new Set(probes).size, probes.length, "probe labels are unique");
  const expectations = {
    "order_status_history_from_status_check": 1,
    "order_status_history_to_status_check": 1,
    "order_status_history_status_changes": 1,
    "order_status_history_change_type_check": 1,
    "order_status_history_reason_length": 11,
    "order_status_history_reason_required": 2,
    "admin_audit_log_action_check": 1,
    "admin_audit_log_target_table_check": 1,
    "admin_audit_log_details_keys": 3,
    "admin_audit_log_details_size": 1,
    "admin_audit_log_details_object": 1,
  };
  for (const [name, count] of Object.entries(expectations)) {
    assert.equal((verification.match(new RegExp(`ARRAY\\['${name}'`, "g")) || []).length
      + (verification.match(new RegExp(`, '${name}'\\]`, "g")) || []).length, count, name);
  }
  // Accepted rows: six history rows reach the foreign key, two audit rows insert.
  assert.equal((verification.match(/'23503', NULL::text\[\]\)/g) || []).length, 6);
  assert.equal((verification.match(/'PM1OK', NULL::text\[\]\)/g) || []).length, 2);
  assert.equal((verification.match(/'23502', NULL::text\[\]\)/g) || []).length, 2);
  // Boundaries: 3 and 500 accepted, 2 and 501 rejected.
  assert.match(verification, /'''abc'''\), '23503'/);
  assert.match(verification, /repeat\(''x'', 500\)'\), '23503'/);
  assert.match(verification, /'''ab'''\), '23514'/);
  assert.match(verification, /repeat\(''x'', 501\)'\), '23514'/);
  // Whitespace at either edge (space, tab, newline) and whitespace-only
  // reasons are rejected by reason_length; internal whitespace is accepted.
  const probe = (label) => {
    const match = verification.match(new RegExp(`\\('history: ${label}', pg_catalog\\.format\\([^\\n]*\\n[^\\n]*\\n([^\\n]*)`));
    assert.ok(match, label);
    return match[1];
  };
  const rejected = "'23514', ARRAY['order_status_history_reason_length']),";
  for (const [label, value] of [
    ["leading space", "''' Customer asked'''"],
    ["trailing space", "'''Customer asked '''"],
    ["leading tab", "'pg_catalog.chr(9) || ''Customer asked'''"],
    ["trailing tab", "'''Customer asked'' || pg_catalog.chr(9)'"],
    ["leading newline", "'pg_catalog.chr(10) || ''Customer asked'''"],
    ["trailing newline", "'''Customer asked'' || pg_catalog.chr(10)'"],
    ["whitespace-only reason", "'''     '''"],
    ["tab and newline only reason", "'pg_catalog.chr(9) || pg_catalog.chr(10) || pg_catalog.chr(13) || pg_catalog.chr(9)'"],
  ]) {
    assert.ok(probe(label).trim().endsWith(`${value}), ${rejected}`), label);
  }
  assert.ok(probe("internal spaces, tab and newline").trim().endsWith(
    "'''Customer asked'' || pg_catalog.chr(9) || ''to cancel'' || pg_catalog.chr(10) || ''today'''), '23503', NULL::text[]),"
  ));
  // Every probe is undone: its own subtransaction, a sentinel for successes.
  assert.match(verification, /BEGIN\s+EXECUTE v_probe\.statement;\s+RAISE EXCEPTION 'probe inserted a row' USING ERRCODE = 'PM1OK';\s+EXCEPTION WHEN OTHERS THEN\s+GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;\s+END;/);
  assert.match(verification, /COALESCE\(v_constraint, ''\) = ANY \(v_probe\.expected_constraints\)/);
  // Probes only ever target the two new tables.
  for (const [, table] of verification.matchAll(/INSERT INTO public\.(\w+)/g)) {
    assert.ok(["order_status_history", "admin_audit_log"].includes(table), table);
  }
  // A random order id is used, never an existing order.
  assert.doesNotMatch(verification, /INSERT INTO public\.order_status_history[^']*SELECT/);
});

test("verification checks the exact guard trigger definition and where trigger functions are attached", () => {
  const verification = block("verification");
  assert.match(verification, /pg_catalog\.pg_get_triggerdef\(t\.oid\)/);
  const flat = verification.replace(/'\s*\|\|\s*'/g, "");
  assert.ok(flat.includes(
    "'create trigger orders_status_change_guard before update of order_status on public.orders "
    + "for each row when old.order_status is distinct from new.order_status "
    + "execute function public.guard_order_status_change'"
  ));
  assert.match(verification, /t\.tgenabled = 'O'\s+AND t\.tgnargs = 0\s+AND NOT t\.tgdeferrable/);
  assert.match(verification, /tgfoid = 'public\.guard_order_status_change\(\)'::regprocedure\s+\) <> 1/);
  assert.match(verification, /tgfoid = 'public\.reject_audit_modification\(\)'::regprocedure\s+\) <> 4/);
});

test("marker exposure checks are static, fail on what they detect and do not claim proof", () => {
  const verification = block("verification");
  // (a) every schema: marker fragment, SET pop.*, function-level pop.* settings.
  assert.match(verification, /pg_catalog\.strpos\(pg_catalog\.lower\(p\.prosrc\), 'admin_status_change'\) > 0/);
  assert.match(verification, /p\.prosrc ~\* 'set\\s\+\(local\\s\+\|session\\s\+\)\?"\?pop\\\.'/);
  assert.match(verification, /pg_catalog\.lower\(setting\.config_item\) LIKE 'pop\.%'/);
  // (b) exposed schemas: any set_config call at all.
  assert.match(verification, /n\.nspname = ANY \(v_exposed_schemas\)[\s\S]*strpos\(pg_catalog\.lower\(p\.prosrc\), 'set_config'\) > 0/);
  // The stored-setting lookup moved to the preconditions (tested below).
  assert.doesNotMatch(verification, /pg_db_role_setting|pgrst\.db_schema/);
  assert.match(verification, /static scan found a function other than the guard that mentions or sets the status-change marker/);
  assert.match(verification, /static scan found a function in an API-exposed schema whose source mentions set_config/);
  // No claim of complete proof.
  assert.doesNotMatch(RAW, /calls set_config\(\) at all|which also catches a\s+--\s+marker name built dynamically|cannot be set from a client/);
  assert.match(RAW, /These scans are NOT proof/);
  assert.match(RAW, /a\s+(--\s+)?clean result is NOT proof/);
  // Mandatory manual review list.
  for (const pattern of [
    /every function in every API-exposed schema/,
    /every SECURITY DEFINER function, in any schema/,
    /dynamic SQL \(EXECUTE, format\(\), string concatenation\) and indirect\s+--\s+calls/,
    /extension functions and non-PL\/pgSQL functions/,
    /any function or path able to UPDATE public\.orders or to set\s+--\s+pop\.admin_status_change/,
  ]) {
    assert.match(RAW, pattern);
  }
  // Documented boundary and mandatory manual checks.
  assert.match(RAW, /Direct SQL[\s\S]*is OUTSIDE the application security boundary/);
  assert.match(RAW, /MANDATORY MANUAL CHECKS BEFORE RUNNING/);
  assert.match(RAW, /exposed schemas are\s+--\s+exactly graphql_public and public \(the reviewed list\)/);
  // M2 compatibility: the guard still reads the same transaction-local marker.
  assert.match(createFunction("guard_order_status_change").body, /current_setting\('pop\.admin_status_change', true\)/);
});

test("preconditions inspect all four pgrst setting scopes, case-insensitively and under both names, and fail closed", () => {
  const pre = block("preconditions");
  for (const pattern of [
    /v_authenticator := pg_catalog\.to_regrole\('authenticator'\)::oid;\s+IF v_authenticator IS NULL THEN\s+RAISE EXCEPTION 'Role authenticator is missing/,
    /WHERE d\.datname = pg_catalog\.current_database\(\);/,
    // The four scopes, in precedence order.
    /\(1, 'current database \+ authenticator', v_database, v_authenticator\),\s+\(2, 'all databases \+ authenticator', 0::oid, v_authenticator\),\s+\(3, 'current database \+ all roles', v_database, 0::oid\),\s+\(4, 'all databases \+ all roles', 0::oid, 0::oid\)/,
    /ORDER BY scope\.priority/,
    // More than one entry in a scope stops the migration.
    /\) > 1 THEN\s+RAISE EXCEPTION 'More than one pgrst\.db_schemas \/ pgrst\.db_schema entry in scope "%"; refusing to continue'/,
    /pg_catalog\.substr\(setting\.config_item, pg_catalog\.strpos\(setting\.config_item, '='\) \+ 1\)/,
    // Parsing: whitespace and quotes removed; empty lists or elements fail.
    /pg_catalog\.regexp_replace\(v_raw, '\[\[:space:\]"\]', '', 'g'\), ','\)/,
    /COALESCE\(pg_catalog\.cardinality\(v_parsed\), 0\) = 0 OR '' = ANY \(v_parsed\) THEN\s+RAISE EXCEPTION 'Stored exposed-schema value "%" in scope "%" cannot be parsed; refusing to continue'/,
    /SELECT DISTINCT u\.schema_name/,
    // Conflicts and differences from the reviewed list fail; nothing stored warns.
    /RAISE EXCEPTION 'Conflicting stored exposed-schema lists for authenticator/,
    /IF v_found_lists\[1\] IS DISTINCT FROM pg_catalog\.array_to_string\(v_expected_schemas, ','\) THEN\s+RAISE EXCEPTION 'Stored exposed-schema list "%" \(scopes: %\) differs from the reviewed list/,
    /RAISE WARNING 'No pgrst\.db_schemas or pgrst\.db_schema setting is stored for authenticator in any scope; relying on the operator confirmation/,
  ]) {
    assert.match(pre, pattern);
  }
  // Both lookups (count and value) use the same scope filter.
  assert.equal((pre.match(/WHERE s\.setdatabase = v_scope\.database_oid\s+AND s\.setrole = v_scope\.role_oid/g) || []).length, 2);
  assert.doesNotMatch(pre, /LIMIT 1/);
  assert.doesNotMatch(SQL, /FILTER \(WHERE s\.setdatabase/, "the old two-scope lookup is gone");
  // The dashboard check stays mandatory and documents all four scopes.
  assert.match(RAW, /from all\s+--\s+four scopes that can apply to the authenticator role/);
});

test("pgrst setting names are matched case-insensitively and under both the current and legacy names", () => {
  const pre = block("preconditions");
  const nameMatch = /pg_catalog\.lower\(pg_catalog\.split_part\(setting\.config_item, '=', 1\)\)\s+IN \('pgrst\.db_schemas', 'pgrst\.db_schema'\)/g;
  // Exactly the two lookup subqueries (count, then value), both with C1.
  assert.equal((pre.match(nameMatch) || []).length, 2);
  // No case-sensitive or single-name comparison of the setting name remains.
  assert.doesNotMatch(SQL, /split_part\(setting\.config_item, '=', 1\) = 'pgrst/);
  assert.doesNotMatch(SQL, /(?<!lower\()pg_catalog\.split_part\(setting\.config_item, '=', 1\)\s+IN \('pgrst/);
  assert.equal((SQL.match(/'pgrst\.db_schema'/g) || []).length, 2, "legacy name in both lookups");
  assert.equal((SQL.match(/'pgrst\.db_schemas'/g) || []).length, 2, "current name in both lookups");
  // The names are compared in lower case, so the lists themselves are lower case.
  for (const literal of ["'pgrst.db_schemas'", "'pgrst.db_schema'"]) {
    assert.equal(literal, literal.toLowerCase());
  }
  // Duplicate entries (either name, any case) are still refused, per scope.
  const countLookup = pre.indexOf("IF (\n      SELECT pg_catalog.count(*)\n      FROM pg_catalog.pg_db_role_setting AS s");
  const valueLookup = pre.indexOf("SELECT pg_catalog.substr(setting.config_item");
  assert.ok(countLookup > 0 && countLookup < valueLookup, "the duplicate check runs before the value is read");
});

test("the operator must confirm the reviewed exposed-schema list for this run, as fresh session settings", () => {
  const pre = block("preconditions");
  const verification = block("verification");
  // The reviewed list is the same sorted constant in both blocks.
  assert.match(pre, /v_expected_schemas text\[\] := ARRAY\['graphql_public', 'public'\];/);
  assert.match(verification, /v_exposed_schemas text\[\] := ARRAY\['graphql_public', 'public'\];/);
  assert.deepEqual(["graphql_public", "public"], ["public", "graphql_public"].sort());
  for (const pattern of [
    // Stored (persistent) m1.* settings are refused.
    /pg_catalog\.lower\(pg_catalog\.split_part\(setting\.config_item, '=', 1\)\) LIKE 'm1\.%'/,
    // Both values must be present (missing or empty fails with a clear message).
    /IF COALESCE\(pg_catalog\.current_setting\('m1\.confirmed_exposed_schemas', true\), ''\) = ''\s+OR COALESCE\(pg_catalog\.current_setting\('m1\.confirmed_at', true\), ''\) = '' THEN\s+RAISE EXCEPTION 'Exposed-schema confirmation missing/,
    // Format, duplicates and the exact reviewed list.
    /v_confirmed := pg_catalog\.current_setting\('m1\.confirmed_exposed_schemas', true\);/,
    /v_confirmed !~ '\^\[a-z_\]\[a-z0-9_\]\*\(,\[a-z_\]\[a-z0-9_\]\*\)\*\$' THEN\s+RAISE EXCEPTION 'm1\.confirmed_exposed_schemas is malformed/,
    /pg_catalog\.count\(DISTINCT u\.schema_name\)[\s\S]*?RAISE EXCEPTION 'm1\.confirmed_exposed_schemas lists a schema more than once/,
    /ORDER BY u\.schema_name COLLATE "C"\)\s+FROM pg_catalog\.unnest\(v_confirmed_list\) AS u\(schema_name\)\s+\) IS DISTINCT FROM v_expected_schemas THEN\s+RAISE EXCEPTION 'm1\.confirmed_exposed_schemas "%" differs from the reviewed list/,
    // Timestamp: cast inside an exception handler, then a 60-second window.
    /BEGIN\s+v_confirmed_at := pg_catalog\.current_setting\('m1\.confirmed_at', true\)::timestamptz;\s+EXCEPTION WHEN OTHERS THEN\s+RAISE EXCEPTION 'm1\.confirmed_at is malformed/,
    /IF v_confirmed_at IS NULL\s+OR v_confirmed_at > pg_catalog\.now\(\)\s+OR v_confirmed_at < pg_catalog\.now\(\) - interval '60 seconds' THEN\s+RAISE EXCEPTION 'Exposed-schema confirmation is stale or in the future/,
  ]) {
    assert.match(pre, pattern);
  }
  // Checked before anything is created, and before the four-scope lookup.
  assert.ok(SQL.indexOf("m1.confirmed_exposed_schemas") < SQL.indexOf("CREATE TABLE"));
  assert.ok(pre.indexOf("Exposed-schema confirmation missing") < pre.indexOf("FOR v_scope IN"));
  // The migration never sets the confirmation itself, never stores it, and
  // uses its own m1.* names (never the pop.* marker namespace).
  const executable = SQL.replace(/'(?:[^']|'')*'/g, (literal) => (/^'m1\./.test(literal) ? literal : "''"));
  assert.doesNotMatch(executable, /\bSET\s+(LOCAL\s+|SESSION\s+)?"?m1\./i);
  assert.doesNotMatch(executable, /\bALTER\s+(ROLE|DATABASE|SYSTEM)\b/i);
  assert.doesNotMatch(SQL, /pop\.confirmed/);
  // The only m1.* set_config calls clear both values, after the last check.
  const m1Calls = SQL.match(/set_config\('m1\.[^)]*\)/g) || [];
  assert.deepEqual(m1Calls, [
    "set_config('m1.confirmed_exposed_schemas', '', false)",
    "set_config('m1.confirmed_at', '', false)",
  ]);
  const cleared = verification.indexOf("set_config('m1.confirmed_exposed_schemas', '', false)");
  assert.ok(cleared > verification.indexOf("the migration must not create audit records"), "cleared after the final check");
  assert.match(verification, /PERFORM pg_catalog\.set_config\('m1\.confirmed_exposed_schemas', '', false\);\s+PERFORM pg_catalog\.set_config\('m1\.confirmed_at', '', false\);\s+END;\s*$/);
});

test("the confirmation must not predate this server connection (backend_start), without relying on pg_settings", () => {
  const pre = block("preconditions");
  // pg_settings never lists custom placeholder settings, so it is not used at all.
  assert.doesNotMatch(SQL, /pg_settings/);
  assert.doesNotMatch(SQL, /source = 'session'/);
  // This backend's own pg_stat_activity row, schema-qualified, fail closed if unreadable.
  assert.match(pre, /v_backend_start timestamptz;/);
  assert.match(pre, /SELECT a\.backend_start\s+INTO v_backend_start\s+FROM pg_catalog\.pg_stat_activity AS a\s+WHERE a\.pid = pg_catalog\.pg_backend_pid\(\);\s+IF v_backend_start IS NULL THEN\s+RAISE EXCEPTION 'The start time of this connection \(pg_stat_activity\.backend_start\) cannot be read; refusing to continue'/);
  // Executable SQL only (the error message names the column in a string literal).
  const code = SQL.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal((code.match(/pg_stat_activity/g) || []).length, 1, "one lookup");
  assert.doesNotMatch(code, /(?<!pg_catalog\.)pg_stat_activity/);
  // Exact boundary conditions (operators captured from the SQL itself).
  const fresh = pre.match(/IF v_confirmed_at IS NULL\s+OR v_confirmed_at (\S+) pg_catalog\.now\(\)\s+OR v_confirmed_at (\S+) pg_catalog\.now\(\) - interval '(\d+) seconds' THEN/);
  const sinceStart = pre.match(/IF v_confirmed_at (\S+) v_backend_start THEN\s+RAISE EXCEPTION 'Exposed-schema confirmation \(%\) is older than this connection/);
  assert.ok(fresh, "freshness check");
  assert.ok(sinceStart, "backend_start check");
  assert.deepEqual([fresh[1], fresh[2], fresh[3], sinceStart[1]], [">", "<", "60", "<"]);
  // Model the rejection conditions with the captured operators and probe every boundary.
  const op = { "<": (a, b) => a < b, ">": (a, b) => a > b };
  const rejected = (confirmedAt, now, backendStart) =>
    op[fresh[1]](confirmedAt, now)
    || op[fresh[2]](confirmedAt, now - Number(fresh[3]) * 1000)
    || op[sinceStart[1]](confirmedAt, backendStart);
  const now = 1_000_000;
  const start = now - 30_000;
  for (const [label, confirmedAt, backendStart, expectRejected] of [
    ["equal to backend_start", start, start, false],
    ["just before backend_start", start - 1, start, true],
    ["equal to now()", now, start, false],
    ["just after now()", now + 1, start, true],
    ["exactly 60 seconds old", now - 60_000, now - 120_000, false],
    ["just over 60 seconds old", now - 60_001, now - 120_000, true],
    ["fresh but older than a newer connection", now - 5_000, now - 1_000, true],
    ["fresh and after connection start", now - 1_000, now - 5_000, false],
  ]) {
    assert.equal(rejected(confirmedAt, now, backendStart), expectRejected, label);
  }
  // Order: presence, then connection start, then value checks, then the
  // freshness window, then the connection-start comparison; all before any change.
  const order = [
    "Exposed-schema confirmation missing",
    "SELECT a.backend_start",
    "v_confirmed := pg_catalog.current_setting('m1.confirmed_exposed_schemas', true);",
    "v_confirmed_at_text := pg_catalog.current_setting('m1.confirmed_at', true);",
    "interval '60 seconds'",
    "IF v_confirmed_at < v_backend_start THEN",
    "FOR v_scope IN",
  ].map((text) => pre.indexOf(text));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), `order: ${order}`);
  const lookupAt = SQL.indexOf("FROM pg_catalog.pg_stat_activity");
  for (const change of ["CREATE TEMPORARY TABLE", "CREATE TABLE", "CREATE FUNCTION", "CREATE TRIGGER", "CREATE POLICY", "GRANT ", "REVOKE "]) {
    assert.ok(lookupAt < SQL.indexOf(change), `before ${change}`);
  }
  // The existing protections are still present.
  assert.match(pre, /LIKE 'm1\.%'\s+\) THEN\s+RAISE EXCEPTION 'An m1\.\* setting is stored as a role or database setting/);
  // The header documents the limit honestly.
  assert.match(RAW, /this does NOT prove a fresh client session/);
  assert.match(RAW, /a confirmation left on a reused server\s+--\s+connection by an earlier client, less than 60 seconds ago, is not\s+--\s+detected/);
});

test("m1.confirmed_at must begin with a digit before it is cast, so special words such as 'now' are refused", () => {
  const pre = block("preconditions");
  const guard = pre.match(
    /v_confirmed_at_text := pg_catalog\.current_setting\('m1\.confirmed_at', true\);\s+IF v_confirmed_at_text IS NULL OR v_confirmed_at_text !~ '([^']+)' THEN\s+RAISE EXCEPTION 'm1\.confirmed_at is malformed: "%" \(expected a timestamp beginning with a digit/
  );
  assert.ok(guard, "digit-first guard on m1.confirmed_at");
  assert.equal(guard[1], "^[0-9]");
  // The guard runs before the cast, and the cast's exception handler and the
  // 60-second freshness window are still in place after it.
  const guardAt = pre.indexOf("v_confirmed_at_text !~ '^[0-9]'");
  const castAt = pre.indexOf("pg_catalog.current_setting('m1.confirmed_at', true)::timestamptz");
  const windowAt = pre.indexOf("interval '60 seconds'");
  assert.ok(guardAt > 0 && guardAt < castAt && castAt < windowAt, "guard, then cast, then freshness window");
  assert.equal((pre.match(/::timestamptz/g) || []).length, 1, "a single cast, after the guard");
  assert.match(pre, /BEGIN\s+v_confirmed_at := pg_catalog\.current_setting\('m1\.confirmed_at', true\)::timestamptz;\s+EXCEPTION WHEN OTHERS THEN\s+RAISE EXCEPTION 'm1\.confirmed_at is malformed/);
  assert.match(pre, /IF v_confirmed_at IS NULL\s+OR v_confirmed_at > pg_catalog\.now\(\)\s+OR v_confirmed_at < pg_catalog\.now\(\) - interval '60 seconds' THEN/);
  // Apply the migration's own pattern (POSIX "^[0-9]" means the same in JS).
  const accepted = (value) => value !== null && new RegExp(guard[1]).test(value);
  for (const value of [
    "now", "NOW", "Now", " now", "now ", "\tnow", "today", "tomorrow", "yesterday", "epoch",
    "infinity", "-infinity", "+infinity", "allballs", "", " ", " 2026-12-20 10:15:30.123456+00",
    "\n2026-12-20 10:15:30+00", "Sun Dec 20 10:15:30.123456 2026 UTC", "-2026-12-20", "+2026-12-20", null,
  ]) {
    assert.equal(accepted(value), false, `rejected: ${JSON.stringify(value)}`);
  }
  // Text produced by clock_timestamp()::text (ISO DateStyle, the default;
  // SQL and German styles also begin with a digit) is still accepted.
  for (const value of [
    "2026-12-20 10:15:30.123456+00",
    "2026-12-20 15:45:30.123456+05:30",
    "12/20/2026 10:15:30.123456 UTC",
    "20.12.2026 10:15:30.123456 UTC",
  ]) {
    assert.equal(accepted(value), true, `accepted: ${value}`);
  }
  // The documented command still produces the value with clock_timestamp()::text.
  assert.ok(RAW.includes("pg_catalog.set_config('m1.confirmed_at', pg_catalog.clock_timestamp()::text, false)"));
});

test("the header documents the exact single-connection execution command and its rules", () => {
  const command = [
    "psql \"<connection: direct host or session-mode pooler, port 5432>\" \\",
    "-X -v ON_ERROR_STOP=1 \\",
    "-c \"SELECT pg_catalog.set_config('m1.confirmed_exposed_schemas', 'graphql_public,public', false), pg_catalog.set_config('m1.confirmed_at', pg_catalog.clock_timestamp()::text, false);\" \\",
    `-f supabase/migrations/${FILE}`,
  ];
  const header = RAW.slice(0, RAW.indexOf("\nBEGIN;"));
  assert.match(header, /-- EXECUTION \(strict operator confirmation of the exposed schemas\):/);
  for (const line of command) assert.ok(header.includes(`--     ${line}`) || header.includes(`--       ${line}`), line);
  // The confirmed value in the command is the reviewed list.
  assert.ok(header.includes("'graphql_public,public'"));
  for (const pattern of [
    /never use -1 \/ --single-transaction, the transaction-mode pooler\s+--\s+\(port 6543\), PGOPTIONS or the SQL editor/,
    /enter the password at the prompt; never put it in the command/,
    /a\s+--\s+confirmation older than this server connection\s+--\s+\(pg_stat_activity\.backend_start\)/,
    /one later than this file's BEGIN; and one more than 60\s+--\s+seconds older than this file's BEGIN/,
    /never ALTER ROLE|ALTER ROLE \/ ALTER DATABASE \.\.\. SET/,
    /on success the verification clears both settings/,
  ]) {
    assert.match(header, pattern);
  }
  // No real host, project reference or password in the repository.
  assert.doesNotMatch(RAW, /supabase\.co|password=|PGPASSWORD|[a-z]{20}\.supabase/i);
});

test("a five-second, transaction-local lock timeout is set at the start of the transaction", () => {
  assert.match(SQL, /^\s*BEGIN;\s+SET LOCAL lock_timeout = '5s';\s+SET LOCAL search_path = '';\s+DO \$preconditions\$/);
  assert.equal((SQL.match(/lock_timeout/g) || []).length, 1);
  assert.doesNotMatch(SQL, /SET (SESSION )?lock_timeout|statement_timeout/);
});

test("an empty, transaction-local search_path is set before the unchanged-object snapshot, so both snapshots deparse names alike", () => {
  // Set once, transaction-local, right after BEGIN and the lock timeout.
  const setAt = SQL.indexOf("SET LOCAL search_path = '';");
  assert.ok(setAt > SQL.indexOf("BEGIN;") && setAt > SQL.indexOf("SET LOCAL lock_timeout"), "after BEGIN and lock_timeout");
  assert.equal((SQL.match(/SET LOCAL search_path/g) || []).length, 1);
  // Before the first snapshot and before anything is created or deparsed.
  const snapshotAt = SQL.indexOf("CREATE TEMPORARY TABLE m1_existing_objects");
  assert.ok(setAt < SQL.indexOf("DO $preconditions$"), "before the preconditions");
  assert.ok(setAt < snapshotAt, "before the first snapshot");
  assert.ok(setAt < SQL.indexOf("pg_get_constraintdef"), "before any deparsing");
  // Never changed in between by a SET statement (the trigger functions'
  // own "SET search_path = ''" attribute applies only inside those functions),
  // and never for the session.
  const betweenSnapshots = SQL.slice(setAt + 1, SQL.indexOf("SELECT * INTO v_before FROM pg_temp.m1_existing_objects;"));
  assert.doesNotMatch(betweenSnapshots, /;\s*SET\s+(LOCAL\s+|SESSION\s+)?search_path/i);
  assert.equal((SQL.match(/SECURITY INVOKER\s+SET search_path = ''\s+AS \$function\$/g) || []).length, 2, "only the two function attributes");
  assert.equal((SQL.match(/set_config\('search_path'/g) || []).length, 1, "only the verification block's (also empty, transaction-local) setting");
  assert.match(block("verification"), /PERFORM pg_catalog\.set_config\('search_path', '', true\);/);
  assert.doesNotMatch(SQL, /set_config\('search_path', '[^']+'/, "never a non-empty search_path");
  assert.doesNotMatch(SQL, /set_config\('search_path', '', false\)|SET SESSION search_path/i, "never session-wide");
  // Both snapshots deparse the same objects with the same functions.
  for (const expression of [
    "c.conname || '=' || pg_catalog.pg_get_constraintdef(c.oid)",
    "COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '')",
    "COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')",
    "COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')",
    "pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid))",
  ]) {
    const uses = SQL.split(expression).length - 1;
    assert.ok(uses >= 2, `${expression} used in both snapshots`);
    assert.ok(SQL.indexOf(expression) > setAt, `${expression} deparsed after the empty search_path`);
  }
});

test("existing data, checkout, pricing and permissions are left alone", () => {
  // No data changes and no historical audit rows.
  assert.doesNotMatch(SQL, /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|MERGE|COPY)\b/im);
  // No changes to existing tables, functions, roles or defaults.
  assert.doesNotMatch(SQL, /ALTER TABLE public\.(orders|order_items|customers|profiles|payments)\b/);
  // Nothing is dropped (the only DROP is the snapshot's "ON COMMIT DROP").
  assert.doesNotMatch(SQL, /\bDROP\s+(TABLE|FUNCTION|TRIGGER|POLICY|INDEX|CONSTRAINT|COLUMN|SCHEMA|ROLE|VIEW|TYPE|EXTENSION)\b/);
  assert.equal((SQL.match(/\bDROP\b/g) || []).length, 1);
  assert.match(SQL, /ON COMMIT DROP AS/);
  assert.doesNotMatch(SQL, /create_guest_order\([^)]*\)\s*(RETURNS|OWNER|SET|RENAME)/);
  assert.doesNotMatch(SQL, /FUNCTION public\.(create_guest_order|is_admin)\b/);
  assert.doesNotMatch(SQL, /\b(CREATE|ALTER|DROP) ROLE\b/);
  // Grants and revokes touch only the new tables and functions.
  for (const statement of statementsMatching(/^(GRANT|REVOKE)\b/)) {
    assert.match(statement, /public\.(order_status_history|admin_audit_log|reject_audit_modification|guard_order_status_change)\b|public\.%I/);
    assert.doesNotMatch(statement, /public\.(orders|order_items|customers|profiles|payments)\b/);
  }
  // Pricing lives only in the guest-order migration; M1 has no prices.
  assert.doesNotMatch(SQL, /_price_paise|base_price|addon_price/);
});

test("policy commands are cast to text before concatenation in both snapshots", () => {
  // PostgreSQL 17 rejects text || "char" as ambiguous ("operator is not unique"),
  // so pg_policy.polcmd must be cast to text in the snapshot and the verification.
  const cast = "p.polname || ':' || p.polcmd::text || ':' || p.polroles::text || ':' ||";
  assert.equal(SQL.split(cast).length - 1, 2, "exactly two casted policy fingerprints");
  assert.doesNotMatch(SQL, /p\.polcmd\s*\|\|/, "no uncast polcmd concatenation");
  const created = SQL.indexOf("CREATE TEMPORARY TABLE m1_existing_objects");
  const snapshot = SQL.slice(created, SQL.indexOf("CREATE TABLE public.order_status_history"));
  assert.ok(created >= 0 && snapshot.includes(cast), "cast in the pre-change snapshot");
  assert.ok(block("verification").includes(cast), "cast in the verification after-snapshot");
});

test("guard column check compares tgattr independently of array lower bounds", () => {
  // pg_trigger.tgattr is an int2vector: cast to smallint[] it keeps lower bound 0
  // ([0:0]={n}), and array = compares bounds, so it never equals ARRAY[n].
  const verification = block("verification");
  assert.doesNotMatch(SQL, /tgattr(::smallint\[\])?\s*(=|<>|!=|IS\s+(NOT\s+)?DISTINCT\s+FROM)/i,
    "no direct array comparison of tgattr");
  const check = verification.match(
    /t\.tgname = 'orders_status_change_guard'([\s\S]*?)\) THEN\s+RAISE EXCEPTION 'Verification: orders_status_change_guard is not limited to order_status changes'/
  );
  assert.ok(check, "guard column check found in the verification block");
  // (conkey/confkey elsewhere are plain int2[] with lower bound 1, so ARRAY[...] is fine there.)
  assert.doesNotMatch(check[1], /ARRAY\[/, "no ARRAY[attnum] comparison target in the guard check");
  assert.match(check[1], /AND pg_catalog\.array_length\(t\.tgattr::smallint\[\], 1\) = 1/);
  assert.match(check[1],
    /AND pg_catalog\.array_to_string\(t\.tgattr::smallint\[\], ','\) = \(\s+SELECT a\.attnum::text FROM pg_catalog\.pg_attribute AS a\s+WHERE a\.attrelid = 'public\.orders'::regclass AND a\.attname = 'order_status'\s+\)/);
  // The trigger definition itself is unchanged.
  assert.match(SQL, /CREATE TRIGGER orders_status_change_guard\s+BEFORE UPDATE OF order_status ON public\.orders\s+FOR EACH ROW\s+WHEN \(OLD\.order_status IS DISTINCT FROM NEW\.order_status\)\s+EXECUTE FUNCTION public\.guard_order_status_change\(\);/);
});
