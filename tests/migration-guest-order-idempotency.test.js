// Static checks of the M3 migration source (guest-order idempotency:
// public.guest_order_requests and public.create_guest_order_idempotent).
//
// These tests read the SQL text only. They catch drafting mistakes and
// regressions, but they do NOT prove PostgreSQL runtime behaviour: the
// advisory lock, the primary-key backstop and the replay must still be
// exercised against a real database (STAGING, after separate approval).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const FILE = "20261226120000_guest_order_idempotency.sql";
const M2_FILE = "20261222120000_admin_order_status_rpc.sql";
const GUEST_ORDER_FILE = "20261207191100_guest_order_catalog_validation.sql";
const RAW = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
const M2_RAW = fs.readFileSync(path.join(MIGRATIONS, M2_FILE), "utf8");
// SQL without -- comments (no "--" appears inside a string literal here).
const SQL = RAW.replace(/--[^\n]*/g, "");

const ARG_TYPES = "uuid, text, text, text, text, text, text, text, text, text, jsonb";
const SIGNATURE = `public.create_guest_order_idempotent(${ARG_TYPES})`;
// Verified fingerprints from the M1/M2 postflight (J01, J02, J06).
const J01 = "100344288df93d8f901fc6985df24325";
const J02 = "28d941e672999b4c90f90246fa058efa";
const J06 = "2ebf4d5c3c25f8093a895a053a050b81";

const squash = (text) => text.replace(/\s+/g, " ").trim();
const md5 = (text) => crypto.createHash("md5").update(text, "utf8").digest("hex");

function block(name) {
  const match = SQL.match(new RegExp(`DO \\$${name}\\$([\\s\\S]*?)\\$${name}\\$;`));
  assert.ok(match, `DO block $${name}$ not found`);
  return match[1];
}

function statementsMatching(pattern) {
  return SQL.split(";").map((s) => s.trim()).filter((s) => pattern.test(s));
}

const FN = (() => {
  const pattern = /CREATE FUNCTION public\.create_guest_order_idempotent\(([\s\S]*?)\)\s*RETURNS TABLE \(([\s\S]*?)\)\s*([\s\S]*?)AS \$function\$([\s\S]*?)\$function\$;/;
  const match = SQL.match(pattern);
  assert.ok(match, "CREATE FUNCTION public.create_guest_order_idempotent not found");
  const raw = RAW.match(/AS \$function\$([\s\S]*?)\$function\$;/);
  return { params: match[1], returns: match[2], attributes: match[3], body: match[4], rawBody: raw[1] };
})();
const BODY = FN.body;
const PRECONDITIONS = block("preconditions");
const VERIFICATION = block("verification");

// ---------------------------------------------------------------------------
// File and transaction
// ---------------------------------------------------------------------------

test("M3 is one new timestamped migration after M2, in one transaction", () => {
  const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
  assert.match(FILE, /^\d{14}_[a-z0-9_]+\.sql$/);
  assert.equal(files.at(-1), FILE, "sorts after every existing migration");
  assert.ok(files.indexOf(M2_FILE) >= 0 && files.indexOf(M2_FILE) < files.indexOf(FILE), "runs after M2");
  assert.equal(new Set(files.map((name) => name.slice(0, 14))).size, files.length, "timestamp is unique");
  assert.match(SQL.trim(), /^BEGIN;/);
  assert.match(SQL.trim(), /COMMIT;$/);
  assert.equal((SQL.match(/^\s*BEGIN;/gm) || []).length, 1);
  assert.equal((SQL.match(/^\s*COMMIT;/gm) || []).length, 1);
  assert.doesNotMatch(SQL, /\bROLLBACK\b|\bSAVEPOINT\b/);
  assert.match(SQL, /^SET LOCAL lock_timeout = '5s';$/m);
  assert.match(SQL, /^SET LOCAL search_path = '';$/m);
  assert.doesNotMatch(RAW, /\r/, "LF line endings");
  assert.doesNotMatch(RAW, /[^\x00-\x7f]/, "ASCII only");
});

test("the order is: preconditions, snapshot, table, function, grants, verification", () => {
  const positions = [
    SQL.indexOf("DO $preconditions$"),
    SQL.indexOf("CREATE TEMPORARY TABLE m3_existing_objects ON COMMIT DROP"),
    SQL.indexOf("CREATE TABLE public.guest_order_requests"),
    SQL.indexOf("CREATE FUNCTION public.create_guest_order_idempotent"),
    SQL.indexOf("GRANT EXECUTE ON FUNCTION public.create_guest_order_idempotent"),
    SQL.indexOf("DO $verification$"),
    SQL.lastIndexOf("COMMIT;"),
  ];
  assert.ok(positions.every((p) => p >= 0), JSON.stringify(positions));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

// ---------------------------------------------------------------------------
// Preconditions
// ---------------------------------------------------------------------------

test("preconditions require postgres, the expected objects and the verified J01, J02 and J06 fingerprints", () => {
  const flat = squash(PRECONDITIONS);
  assert.match(flat, /IF current_user <> 'postgres' THEN/);
  assert.match(flat, /to_regclass\('public\.orders'\) IS NULL OR pg_catalog\.to_regclass\('public\.order_items'\) IS NULL/);
  assert.match(flat, /to_regprocedure\( 'public\.create_guest_order\(text,text,text,text,text,text,text,text,jsonb\)' \) IS NULL/);
  assert.match(flat, /ARRAY\['anon', 'authenticated', 'service_role'\]::name\[\]/);
  // J01: same expression as the postflight's orders_columns.
  assert.ok(flat.includes(
    "SELECT pg_catalog.md5(pg_catalog.string_agg( pg_catalog.format('%s:%s:%s:%s:%s', a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')), '|' ORDER BY a.attnum))"
  ));
  assert.ok(flat.includes(`IS DISTINCT FROM '${J01}' THEN RAISE EXCEPTION 'J01:`));
  // J02: orders constraints.
  assert.ok(flat.includes(
    "SELECT pg_catalog.md5(pg_catalog.string_agg( c.conname || '=' || pg_catalog.pg_get_constraintdef(c.oid), '|' ORDER BY c.conname)) FROM pg_catalog.pg_constraint AS c WHERE c.conrelid = 'public.orders'::regclass"
  ));
  assert.ok(flat.includes(`IS DISTINCT FROM '${J02}' THEN RAISE EXCEPTION 'J02:`));
  // J06: md5 of (definition md5 | owner | ACL) of create_guest_order.
  assert.ok(flat.includes(
    "SELECT pg_catalog.md5( pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' || p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, ''))"
  ));
  assert.ok(flat.includes(`IS DISTINCT FROM '${J06}' THEN RAISE EXCEPTION 'J06:`));
});

test("preconditions require M1 and the exact committed M2 function, and refuse existing M3 objects", () => {
  const flat = squash(PRECONDITIONS);
  assert.match(flat, /to_regclass\('public\.order_status_history'\) IS NULL OR pg_catalog\.to_regclass\('public\.admin_audit_log'\) IS NULL/);
  const m2Body = M2_RAW.match(/AS \$function\$([\s\S]*?)\$function\$;/)[1];
  const m2Md5 = md5(m2Body.replace(/\r/g, ""));
  assert.equal(m2Md5, "554ac71d6b77cc5e4b63bbbb2300b42d", "the committed M2 body");
  assert.ok(flat.includes(`to_regprocedure('public.admin_update_order_status(uuid,text,text,text)') ) IS DISTINCT FROM '${m2Md5}'`));
  assert.match(flat, /FROM pg_catalog\.pg_class AS c WHERE c\.relname = 'guest_order_requests'/);
  assert.match(flat, /FROM pg_catalog\.pg_proc AS p WHERE p\.proname = 'create_guest_order_idempotent'/);
});

// ---------------------------------------------------------------------------
// Claim table
// ---------------------------------------------------------------------------

test("guest_order_requests has the approved columns and constraints, and no foreign key", () => {
  const table = SQL.match(/CREATE TABLE public\.guest_order_requests \(([\s\S]*?)\n\);/);
  assert.ok(table, "CREATE TABLE public.guest_order_requests not found");
  const lines = table[1].split("\n").map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(lines, [
    "request_id uuid PRIMARY KEY,",
    "order_id uuid NOT NULL,",
    "request_fingerprint text NOT NULL,",
    "created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),",
    "CONSTRAINT guest_order_requests_order_id_key UNIQUE (order_id),",
    "CONSTRAINT guest_order_requests_fingerprint_format",
    "CHECK (request_fingerprint ~ '^[0-9a-f]{64}$')",
  ]);
  // No foreign key (it would add RI triggers to public.orders). The only
  // REFERENCES in the file is the privilege name in the verification block.
  assert.doesNotMatch(table[1], /REFERENCES|FOREIGN KEY/i);
  assert.doesNotMatch(SQL, /REFERENCES\s+public\.|FOREIGN KEY\s*\(|ADD CONSTRAINT/);
});

test("guest_order_requests is postgres-owned, has RLS on, no policies, no triggers and no privileges", () => {
  assert.match(SQL, /^ALTER TABLE public\.guest_order_requests OWNER TO postgres;$/m);
  assert.match(SQL, /^ALTER TABLE public\.guest_order_requests ENABLE ROW LEVEL SECURITY;$/m);
  assert.doesNotMatch(SQL, /FORCE ROW LEVEL SECURITY/);
  const revokes = statementsMatching(/^REVOKE\b.*\bTABLE\b/);
  assert.equal(revokes.length, 1);
  assert.equal(squash(revokes[0]), "REVOKE ALL ON TABLE public.guest_order_requests FROM PUBLIC, anon, authenticated, service_role");
  assert.doesNotMatch(SQL, /GRANT [^;]*ON TABLE/);
  assert.doesNotMatch(SQL, /CREATE POLICY|CREATE TRIGGER|CREATE RULE|ALTER DEFAULT PRIVILEGES/);
  // Order: create, owner, RLS, revoke.
  const created = SQL.indexOf("CREATE TABLE public.guest_order_requests");
  const owner = SQL.indexOf("ALTER TABLE public.guest_order_requests OWNER TO postgres");
  const rls = SQL.indexOf("ALTER TABLE public.guest_order_requests ENABLE ROW LEVEL SECURITY");
  const revoke = SQL.indexOf("REVOKE ALL ON TABLE public.guest_order_requests");
  assert.ok(created < owner && owner < rls && rls < revoke);
});

// ---------------------------------------------------------------------------
// Function: signature, security, privileges
// ---------------------------------------------------------------------------

test("the function has the exact signature, result columns and SECURITY DEFINER properties", () => {
  assert.equal(
    squash(FN.params),
    "p_client_request_id uuid, p_request_fingerprint text, p_customer_name text, p_customer_phone text, "
      + "p_fulfillment_type text, p_delivery_address text, p_payment_method text, p_payment_status text, "
      + "p_preferred_time text, p_customer_notes text, p_items jsonb"
  );
  assert.equal(
    squash(FN.returns),
    "order_id uuid, order_number bigint, subtotal_paise bigint, total_paise bigint, order_status text, "
      + "payment_method text, payment_status text, replayed boolean, request_matches boolean"
  );
  assert.equal(squash(FN.attributes), "LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s'");
  assert.doesNotMatch(FN.attributes, /STRICT|STABLE|IMMUTABLE|LEAKPROOF|SECURITY INVOKER/);
  assert.doesNotMatch(FN.params, /DEFAULT/);
  assert.equal((SQL.match(/CREATE (OR REPLACE )?FUNCTION/g) || []).length, 1, "creates exactly one function");
  assert.doesNotMatch(SQL, /CREATE OR REPLACE/, "never replaces an existing object");
});

test("the function is owned by postgres, revoked from everyone and granted only to service_role", () => {
  const escaped = SIGNATURE.replace(/[().]/g, "\\$&");
  assert.match(SQL, new RegExp(`ALTER FUNCTION ${escaped} OWNER TO postgres;`));
  const revokes = statementsMatching(/^REVOKE\b.*\bFUNCTION\b/s);
  assert.equal(revokes.length, 1);
  assert.equal(squash(revokes[0]), `REVOKE ALL ON FUNCTION ${SIGNATURE} FROM PUBLIC, anon, authenticated, service_role`);
  const grants = statementsMatching(/^GRANT\b/);
  assert.equal(grants.length, 1);
  assert.equal(squash(grants[0]), `GRANT EXECUTE ON FUNCTION ${SIGNATURE} TO service_role`);
  assert.doesNotMatch(SQL, /TO (anon|authenticated|PUBLIC)\b/);
  const created = SQL.indexOf("CREATE FUNCTION public.create_guest_order_idempotent");
  const owner = SQL.indexOf("ALTER FUNCTION public.create_guest_order_idempotent");
  const revoke = SQL.indexOf("REVOKE ALL ON FUNCTION public.create_guest_order_idempotent");
  const grant = SQL.indexOf("GRANT EXECUTE ON FUNCTION public.create_guest_order_idempotent");
  assert.ok(created < owner && owner < revoke && revoke < grant);
});

// ---------------------------------------------------------------------------
// Function body
// ---------------------------------------------------------------------------

test("inputs are validated with 22023 before the lock is taken", () => {
  const flat = squash(BODY);
  assert.ok(flat.includes("IF p_client_request_id IS NULL THEN RAISE EXCEPTION 'A client request id is required' USING ERRCODE = '22023';"));
  assert.ok(flat.includes("IF p_request_fingerprint IS NULL OR p_request_fingerprint !~ '^[0-9a-f]{64}$' THEN"));
  assert.ok(BODY.indexOf("p_request_fingerprint !~") < BODY.indexOf("pg_advisory_xact_lock"));
});

test("the advisory lock is taken before the claim lookup; the order is created before the claim is inserted", () => {
  const steps = [
    BODY.indexOf("IF p_client_request_id IS NULL THEN"),
    BODY.indexOf("PERFORM pg_catalog.pg_advisory_xact_lock("),
    BODY.indexOf("FROM public.guest_order_requests AS r"),
    BODY.indexOf("FROM public.create_guest_order("),
    BODY.indexOf("INSERT INTO public.guest_order_requests AS r"),
  ];
  assert.ok(steps.every((p) => p >= 0), JSON.stringify(steps));
  assert.deepEqual([...steps].sort((a, b) => a - b), steps);
  assert.equal((BODY.match(/pg_advisory_xact_lock/g) || []).length, 1, "one lock");
  assert.equal((BODY.match(/FROM public\.guest_order_requests AS r/g) || []).length, 1, "one lookup");
  assert.equal((BODY.match(/INSERT INTO public\.guest_order_requests/g) || []).length, 1, "one claim insert");
  assert.equal((BODY.match(/public\.create_guest_order\(/g) || []).length, 1, "one order creation");
  // Transaction-scoped lock keyed by the request id; no session lock.
  assert.match(squash(BODY), /pg_advisory_xact_lock\( 1347375155, pg_catalog\.hashtext\(p_client_request_id::text\) \);/);
  assert.doesNotMatch(BODY, /pg_advisory_lock\b|pg_try_advisory/);
});

test("an existing claim returns the original order, current status and fingerprint match, without writing", () => {
  const flat = squash(BODY);
  const replay = flat.slice(flat.indexOf("IF FOUND THEN"), flat.indexOf("SELECT g.order_id"));
  assert.ok(replay.includes(
    "RETURN QUERY SELECT o.id, o.order_number, o.subtotal_paise, o.total_paise, o.order_status, o.payment_method, o.payment_status, true, v_claim_fingerprint = p_request_fingerprint FROM public.orders AS o WHERE o.id = v_claim_order_id;"
  ));
  assert.ok(replay.includes("RETURN; END IF;"), "returns before creating anything");
  assert.doesNotMatch(replay, /INSERT|UPDATE|DELETE|create_guest_order\(/);
  assert.ok(flat.includes("WHERE r.request_id = p_client_request_id;"));
});

test("a new request calls the unchanged create_guest_order with the nine arguments in order", () => {
  const flat = squash(BODY);
  assert.ok(flat.includes(
    "SELECT g.order_id INTO v_new_order_id FROM public.create_guest_order( p_customer_name, p_customer_phone, p_fulfillment_type, p_delivery_address, p_payment_method, p_payment_status, p_preferred_time, p_customer_notes, p_items ) AS g;"
  ));
  assert.ok(flat.includes(
    "INSERT INTO public.guest_order_requests AS r (request_id, order_id, request_fingerprint) VALUES (p_client_request_id, v_new_order_id, p_request_fingerprint);"
  ));
  assert.ok(flat.includes(
    "RETURN QUERY SELECT o.id, o.order_number, o.subtotal_paise, o.total_paise, o.order_status, o.payment_method, o.payment_status, false, true FROM public.orders AS o WHERE o.id = v_new_order_id;"
  ));
});

test("errors are never swallowed: no exception handler, no ON CONFLICT, no direct writes to orders", () => {
  assert.doesNotMatch(BODY, /\bEXCEPTION\s+WHEN\b/, "a failure rolls the whole call back");
  assert.doesNotMatch(BODY, /ON CONFLICT/, "a duplicate claim raises 23505");
  assert.doesNotMatch(BODY, /INSERT INTO public\.(orders|order_items)\b|UPDATE public\.|DELETE FROM/);
  assert.doesNotMatch(BODY, /\bEXECUTE\b/, "no dynamic SQL");
});

test("the function never touches settings or the M1 status-change marker", () => {
  // The stored body must pass the postflight scans M01-M03 (which look at
  // prosrc, comments included); the rest of the file never calls set_config
  // and mentions the marker name only inside its own scan.
  assert.doesNotMatch(FN.rawBody, /set_config|admin_status_change/i);
  assert.doesNotMatch(SQL, /set_config\s*\(/i, "no set_config call anywhere in M3");
  assert.equal((SQL.match(/admin_status_change/g) || []).length, 1, "only the verification scan names the marker");
  assert.doesNotMatch(BODY, /\bSET\s+(LOCAL|SESSION)\b/i);
  assert.doesNotMatch(SQL, /session_replication_role/);
});

test("the verification block pins the exact reviewed function body", () => {
  const bodyMd5 = md5(FN.rawBody.replace(/\r/g, ""));
  assert.ok(squash(VERIFICATION).includes(`IS DISTINCT FROM '${bodyMd5}' THEN RAISE EXCEPTION 'Verification: create_guest_order_idempotent body differs`));
});

// ---------------------------------------------------------------------------
// Existing objects unchanged
// ---------------------------------------------------------------------------

test("the pricing function and the orders table are not changed", () => {
  assert.doesNotMatch(SQL, /CREATE (OR REPLACE )?FUNCTION public\.create_guest_order\(/);
  assert.doesNotMatch(SQL, /ALTER FUNCTION public\.create_guest_order\(/);
  assert.doesNotMatch(SQL, /(REVOKE|GRANT) [^;]*FUNCTION public\.create_guest_order\(/);
  assert.doesNotMatch(SQL, /v_addon_price|AS catalogue\(/, "no prices in M3");
  assert.doesNotMatch(SQL, /ALTER TABLE (ONLY )?public\.(orders|order_items)\b/);
  assert.doesNotMatch(SQL, /\bON (TABLE )?public\.(orders|order_items)\b/);
  assert.doesNotMatch(SQL, /orders_order_status_check/);
  // The pricing test still reads the catalogue from the guest-order migration.
  const latest = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort()
    .filter((name) => /CREATE OR REPLACE FUNCTION public\.create_guest_order\(/.test(fs.readFileSync(path.join(MIGRATIONS, name), "utf8")))
    .at(-1);
  assert.equal(latest, GUEST_ORDER_FILE);
});

test("the verification block re-checks J01, J02, J06, orders triggers, grants, RLS and row counts", () => {
  const flat = squash(VERIFICATION);
  assert.ok(SQL.indexOf("GRANT EXECUTE ON FUNCTION public.create_guest_order_idempotent") < SQL.indexOf("DO $verification$"), "runs after every change");
  for (const fragment of [
    `pg_catalog.md5(v_after.orders_columns) IS DISTINCT FROM '${J01}'`,
    `pg_catalog.md5(v_after.orders_constraints) IS DISTINCT FROM '${J02}'`,
    `) IS DISTINCT FROM '${J06}' THEN RAISE EXCEPTION 'Verification: create_guest_order changed (J06)'`,
    "v_after.orders_triggers IS DISTINCT FROM v_before.orders_triggers",
    "v_after.orders_acl_and_rls IS DISTINCT FROM v_before.orders_acl_and_rls",
    "v_after.orders_policies IS DISTINCT FROM v_before.orders_policies",
    "v_after.order_items_columns IS DISTINCT FROM v_before.order_items_columns",
    "v_after.existing_functions IS DISTINCT FROM v_before.existing_functions",
    "v_after.orders_rows IS DISTINCT FROM v_before.orders_rows",
    "(SELECT pg_catalog.count(*) FROM public.guest_order_requests) <> 0",
    // Table security.
    "AND c.relowner = 'postgres'::regrole AND c.relrowsecurity AND NOT c.relforcerowsecurity",
    "(SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> 0",
    "ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']",
    "a.attacl IS NOT NULL",
    "EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = v_table)",
    "'c:CHECK ((request_fingerprint ~ ''^[0-9a-f]{64}$''::text)) | p:PRIMARY KEY (request_id) | u:UNIQUE (order_id)'",
    // Function security.
    "AND p.prosecdef",
    "AND p.pronargs = 11",
    ") = ARRAY['lock_timeout=5s', 'search_path=\"\"']::text[]",
    "NOT (acl.grantee = 'service_role'::regrole AND acl.privilege_type = 'EXECUTE' AND NOT acl.is_grantable)",
    "pg_catalog.has_function_privilege('anon', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('authenticated', v_function, 'EXECUTE')",
  ]) {
    assert.ok(flat.includes(fragment), fragment);
  }
  // The orders trigger snapshot includes internal triggers (postflight J08).
  assert.ok(!/NOT t\.tgisinternal/.test(SQL.slice(SQL.indexOf("AS orders_policies"), SQL.indexOf("AS orders_triggers"))));
});

// Regression (STAGING apply 2026-12-26, "guest_order_requests columns
// differ"): format('%s', boolean) prints t/f, never true/false, so the
// expected column string must use t/f.
test("the column check expects PostgreSQL t/f output for NOT NULL, not true/false", () => {
  const flat = squash(VERIFICATION);
  const check = flat.match(
    /pg_catalog\.format\('%s %s %s', a\.attname, pg_catalog\.format_type\(a\.atttypid, a\.atttypmod\), a\.attnotnull\), ', ' ORDER BY a\.attnum\) FROM pg_catalog\.pg_attribute AS a WHERE a\.attrelid = v_table AND a\.attnum > 0 AND NOT a\.attisdropped \) IS DISTINCT FROM '([^']*)' THEN RAISE EXCEPTION 'Verification: guest_order_requests columns differ';/
  );
  assert.ok(check, "the column check (names, types and NOT NULL via a.attnotnull) is present");
  const expected = check[1];
  assert.equal(
    expected,
    "request_id uuid t, order_id uuid t, request_fingerprint text t, created_at timestamp with time zone t"
  );
  const columns = expected.split(", ");
  assert.equal(columns.length, 4);
  for (const column of columns) {
    assert.match(column, / [tf]$/, `NOT NULL flag of "${column}" is PostgreSQL boolean output`);
    assert.doesNotMatch(column, /\b(true|false)$/);
  }
  // The same boolean is never compared as text anywhere in the verification.
  assert.doesNotMatch(flat, /uuid (true|false)|text (true|false)|time zone (true|false)/);
});

test("the verification probes expect 22023 for bad input and leave no claims", () => {
  const flat = squash(VERIFICATION);
  assert.equal((flat.match(/IF v_state IS DISTINCT FROM '22023' THEN/g) || []).length, 3);
  assert.ok(flat.includes("PERFORM * FROM public.create_guest_order_idempotent( NULL,"));
  assert.ok(flat.includes("pg_catalog.repeat('A', 64)"), "uppercase fingerprint probe");
  assert.ok(flat.includes("'[]'::jsonb"), "empty items probe");
});
