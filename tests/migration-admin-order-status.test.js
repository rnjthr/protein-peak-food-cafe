// Static checks of the M2 migration source (public.admin_update_order_status).
//
// These tests read the SQL text only. They catch drafting mistakes and
// regressions, but they do NOT prove PostgreSQL runtime behaviour: locking,
// authorization, the M1 guard interaction and the audit inserts must still be
// exercised against a real database (STAGING, after separate approval).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MIGRATIONS = path.join(ROOT, "supabase", "migrations");
const FILE = "20261222120000_admin_order_status_rpc.sql";
const M1_FILE = "20261220100000_order_status_history_and_audit.sql";
const RAW = fs.readFileSync(path.join(MIGRATIONS, FILE), "utf8");
const M1_RAW = fs.readFileSync(path.join(MIGRATIONS, M1_FILE), "utf8");
// SQL without -- comments (neither migration has "--" inside a string literal).
const SQL = RAW.replace(/--[^\n]*/g, "");
const M1_SQL = M1_RAW.replace(/--[^\n]*/g, "");

const STATUSES = ["pending", "confirmed", "preparing", "ready", "completed", "cancelled"];
const SIGNATURE = "public.admin_update_order_status(uuid, text, text, text)";

function block(name) {
  const match = SQL.match(new RegExp(`DO \\$${name}\\$([\\s\\S]*?)\\$${name}\\$;`));
  assert.ok(match, `DO block $${name}$ not found`);
  return match[1];
}

function statementsMatching(pattern) {
  return SQL.split(";").map((s) => s.trim()).filter((s) => pattern.test(s));
}

const squash = (text) => text.replace(/\s+/g, " ").trim();

// The function, split into its parts. BODY has comments removed; RAW_BODY is
// the exact text PostgreSQL stores as pg_proc.prosrc.
const FN = (() => {
  const pattern = /CREATE FUNCTION public\.admin_update_order_status\(([\s\S]*?)\)\s*RETURNS TABLE \(([\s\S]*?)\)\s*([\s\S]*?)AS \$function\$([\s\S]*?)\$function\$;/;
  const match = SQL.match(pattern);
  assert.ok(match, "CREATE FUNCTION public.admin_update_order_status not found");
  const raw = RAW.match(/AS \$function\$([\s\S]*?)\$function\$;/);
  return { params: match[1], returns: match[2], attributes: match[3], body: match[4], rawBody: raw[1] };
})();
const BODY = FN.body;

const md5 = (text) => crypto.createHash("md5").update(text, "utf8").digest("hex");

// Body of a function created in M1, exactly as stored (comments included).
function m1Body(name) {
  const match = M1_RAW.match(new RegExp(`CREATE FUNCTION public\\.${name}\\(\\)[\\s\\S]*?AS \\$function\\$([\\s\\S]*?)\\$function\\$;`));
  assert.ok(match, `M1 function ${name} not found`);
  return match[1];
}

// ---------------------------------------------------------------------------
// File and transaction
// ---------------------------------------------------------------------------

test("M2 is one new timestamped migration after M1, in one transaction", () => {
  const files = fs.readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
  assert.match(FILE, /^\d{14}_[a-z0-9_]+\.sql$/);
  const M3_FILE = "20261226120000_guest_order_idempotency.sql";
  assert.ok(files.indexOf(FILE) >= 0 && files.indexOf(FILE) < files.indexOf(M3_FILE), "runs before M3 (guest-order idempotency)");
  assert.ok(files.filter((name) => name !== FILE && name !== M3_FILE).every((name) => name < FILE), "sorts after every other existing migration");
  assert.ok(files.indexOf(M1_FILE) >= 0 && files.indexOf(M1_FILE) < files.indexOf(FILE), "runs after M1");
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

// ---------------------------------------------------------------------------
// Signature and properties
// ---------------------------------------------------------------------------

test("the function has the exact signature, result columns and properties", () => {
  assert.equal(squash(FN.params), "p_order_id uuid, p_expected_status text, p_new_status text, p_reason text DEFAULT NULL");
  assert.equal(squash(FN.returns), "order_id uuid, order_status text, updated_at timestamptz, history_id uuid, audit_id uuid");
  assert.equal(squash(FN.attributes), "LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' SET lock_timeout = '5s'");
  assert.doesNotMatch(FN.attributes, /STRICT|STABLE|IMMUTABLE|LEAKPROOF|SECURITY INVOKER/);
  assert.equal((SQL.match(/CREATE (OR REPLACE )?FUNCTION/g) || []).length, 1, "creates exactly one function");
  assert.doesNotMatch(SQL, /CREATE OR REPLACE/, "never replaces an existing object");
});

test("the function is owned by postgres, revoked from everyone and granted only to authenticated", () => {
  assert.match(SQL, new RegExp(`ALTER FUNCTION ${SIGNATURE.replace(/[().]/g, "\\$&")} OWNER TO postgres;`));
  const revokes = statementsMatching(/^REVOKE\b/);
  assert.equal(revokes.length, 1);
  assert.equal(squash(revokes[0]), `REVOKE ALL ON FUNCTION ${SIGNATURE} FROM PUBLIC, anon, authenticated, service_role`);
  const grants = statementsMatching(/^GRANT\b/);
  assert.equal(grants.length, 1);
  assert.equal(squash(grants[0]), `GRANT EXECUTE ON FUNCTION ${SIGNATURE} TO authenticated`);
  assert.doesNotMatch(SQL, /TO (anon|service_role|PUBLIC)\b/);
  assert.doesNotMatch(SQL, /GRANT (ALL|SELECT|INSERT|UPDATE|DELETE|TRUNCATE)\b/);
  assert.doesNotMatch(SQL, /ALTER DEFAULT PRIVILEGES/);
  // Order: create, owner, revoke, grant.
  const created = SQL.indexOf("CREATE FUNCTION public.admin_update_order_status");
  const owner = SQL.indexOf("ALTER FUNCTION public.admin_update_order_status");
  const revoke = SQL.indexOf("REVOKE ALL ON FUNCTION public.admin_update_order_status");
  const grant = SQL.indexOf("GRANT EXECUTE ON FUNCTION public.admin_update_order_status");
  assert.ok(created < owner && owner < revoke && revoke < grant);
});

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

test("there is no actor parameter: the actor comes only from auth.uid()", () => {
  const names = FN.params.split(",").map((param) => param.trim().split(/\s+/)[0]);
  assert.deepEqual(names, ["p_order_id", "p_expected_status", "p_new_status", "p_reason"]);
  for (const name of names) assert.doesNotMatch(name, /actor|user|admin|changed_by|uid/i, name);
  assert.equal((BODY.match(/auth\.uid\(\)/g) || []).length, 1, "auth.uid() is read once");
  assert.match(BODY, /v_actor := auth\.uid\(\);/);
  assert.equal((BODY.match(/v_actor :=/g) || []).length, 1, "v_actor is assigned only from auth.uid()");
  assert.doesNotMatch(BODY, /request\.jwt|current_setting|current_user|session_user/, "no other identity source");
  assert.match(BODY, /\(p_order_id, 'transition', v_current_status, p_new_status, v_actor, v_reason\)/);
  assert.match(BODY, /\(v_actor, 'order_status_updated', 'orders', p_order_id,/);
});

test("the caller's identity and admin permission are checked before anything else", () => {
  assert.match(BODY, /IF v_actor IS NULL THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = '42501';/);
  assert.match(BODY, /IF NOT COALESCE\(public\.is_admin\(\), false\) THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = '42501';/);
  const order = [
    "v_actor := auth.uid();",
    "IF v_actor IS NULL THEN",
    "IF NOT COALESCE(public.is_admin(), false) THEN",
    "IF p_order_id IS NULL THEN",
    "FOR UPDATE;",
  ].map((marker) => BODY.indexOf(marker));
  assert.ok(order.every((index) => index >= 0), "all steps present");
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "identity, admin, inputs, then the lock");
});

// ---------------------------------------------------------------------------
// No dynamic SQL; qualified names
// ---------------------------------------------------------------------------

test("the function uses no dynamic SQL", () => {
  assert.doesNotMatch(BODY, /\bEXECUTE\b/);
  assert.doesNotMatch(BODY, /\bformat\s*\(|quote_(ident|literal|nullable)/);
  assert.doesNotMatch(BODY, /dblink|pg_background|lo_\w+\(/);
  // Elsewhere EXECUTE only appears as a privilege name.
  const uses = [...SQL.matchAll(/\bEXECUTE\b/g)].map((m) => SQL.slice(Math.max(0, m.index - 20), m.index + 25));
  for (const context of uses) {
    assert.match(context, /GRANT EXECUTE ON FUNCTION|'EXECUTE'/, context);
  }
});

test("every object and built-in in the function is schema-qualified, and every column is table-qualified", () => {
  // String literals (messages, 'orders' as the audit target_table) are ignored.
  const noLiterals = BODY.replace(/'(?:[^']|'')*'/g, "''");
  for (const table of ["orders", "order_items", "order_status_history", "admin_audit_log"]) {
    const references = [...noLiterals.matchAll(new RegExp(`\\b${table}\\b`, "g"))];
    assert.ok(references.length > 0, table);
    for (const match of references) {
      assert.equal(noLiterals.slice(match.index - 7, match.index), "public.", `public.${table}`);
    }
  }
  assert.doesNotMatch(BODY, /(?<![.\w])is_admin\(/);
  const builtins = ["char_length", "regexp_replace", "count", "sum", "set_config", "now", "jsonb_build_object"];
  for (const name of builtins) {
    assert.match(BODY, new RegExp(`pg_catalog\\.${name}\\(`), `${name} is used`);
    assert.doesNotMatch(BODY, new RegExp(`(?<![.\\w])${name}\\(`), `${name} is pg_catalog-qualified`);
  }
  // Column names that are also RETURNS TABLE variables, or plain columns, may
  // appear unqualified only as INSERT / SET targets and result assignments.
  const code = BODY.replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\(order_id, change_type, from_status, to_status, changed_by, reason\)/, "")
    .replace(/SET order_status = p_new_status,\s+updated_at = pg_catalog\.now\(\)/, "")
    .replace(/^\s+(order_id|order_status|updated_at|history_id|audit_id) := \w+;$/gm, "");
  const bare = code.match(/(?<![.\w])(order_id|order_status|updated_at|subtotal_paise|quantity|unit_price_paise|id)\b(?!\s*:=)/g);
  assert.equal(bare, null, `unqualified column references: ${bare}`);
});

// ---------------------------------------------------------------------------
// Inputs, lock and concurrency
// ---------------------------------------------------------------------------

test("inputs are validated against the six statuses before the order is locked", () => {
  const list = STATUSES.map((s) => `'${s}'`).join(", ");
  assert.match(BODY, new RegExp(`IF p_expected_status IS NULL\\s+OR p_expected_status NOT IN \\(${list}\\) THEN\\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';`));
  assert.match(BODY, new RegExp(`IF p_new_status IS NULL\\s+OR p_new_status NOT IN \\(${list}\\) THEN\\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';`));
  assert.match(BODY, /IF p_order_id IS NULL THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';/);
  // The same six statuses as M1's history constraints.
  assert.ok(M1_SQL.includes(`CHECK (to_status IN (${list}))`));
  assert.ok(BODY.indexOf("p_new_status NOT IN") < BODY.indexOf("FOR UPDATE"));
});

test("the order row is locked with SELECT ... FOR UPDATE; a lock timeout becomes PX409; a missing order is PX404", () => {
  assert.match(BODY, /BEGIN\s+SELECT o\.order_status, o\.subtotal_paise\s+INTO v_current_status, v_subtotal_paise\s+FROM public\.orders AS o\s+WHERE o\.id = p_order_id\s+FOR UPDATE;\s+EXCEPTION\s+WHEN lock_not_available OR deadlock_detected THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = 'PX409';\s+END;/);
  assert.equal((BODY.match(/FOR UPDATE/g) || []).length, 1);
  assert.doesNotMatch(BODY, /NOWAIT|SKIP LOCKED/, "waits up to lock_timeout instead");
  assert.match(BODY, /IF v_current_status IS NULL THEN\s+RAISE EXCEPTION 'Order not found' USING ERRCODE = 'PX404';/);
  assert.ok(BODY.indexOf("FOR UPDATE") < BODY.indexOf("'PX404'"), "not-found is decided on the locked read");
});

test("a stale expected status is PX409 and is checked after the lock, before the transition rules", () => {
  assert.match(BODY, /IF v_current_status <> p_expected_status THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX409';/);
  const lock = BODY.indexOf("FOR UPDATE");
  const stale = BODY.indexOf("IF v_current_status <> p_expected_status");
  const transitions = BODY.indexOf("v_next_status := CASE");
  assert.ok(lock < stale && stale < transitions);
});

// ---------------------------------------------------------------------------
// Transition matrix
// ---------------------------------------------------------------------------

// The approved matrix: one step forward, or cancel from any non-final status.
const APPROVED = new Set([
  "pending>confirmed", "confirmed>preparing", "preparing>ready", "ready>completed",
  "pending>cancelled", "confirmed>cancelled", "preparing>cancelled", "ready>cancelled",
]);

test("the transition rules allow exactly the approved matrix", () => {
  const caseBlock = BODY.match(/v_next_status := CASE v_current_status([\s\S]*?)END;/);
  assert.ok(caseBlock, "next-status CASE found");
  const next = Object.fromEntries([...caseBlock[1].matchAll(/WHEN '(\w+)' THEN '(\w+)'/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(next, { pending: "confirmed", confirmed: "preparing", preparing: "ready", ready: "completed" });
  assert.match(caseBlock[1], /ELSE NULL\s*$/);
  // Final statuses refuse every change; other targets must be the next step or cancelled.
  assert.match(BODY, /IF v_next_status IS NULL THEN\s+RAISE EXCEPTION '[^']+', v_current_status\s+USING ERRCODE = 'PX422';/);
  assert.match(BODY, /IF p_new_status <> 'cancelled' AND p_new_status <> v_next_status THEN\s+RAISE EXCEPTION '[^']+', v_current_status, v_next_status\s+USING ERRCODE = 'PX422';/);
  // Evaluate the rules as written for all 36 pairs.
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const step = next[from] ?? null;
      const allowed = step !== null && (to === "cancelled" || to === step);
      assert.equal(allowed, APPROVED.has(`${from}>${to}`), `${from} -> ${to}`);
    }
  }
  // v1 has no corrections and records every change as a transition.
  assert.doesNotMatch(BODY, /correction/);
  assert.equal((BODY.match(/'transition'/g) || []).length, 2, "history row and audit details");
});

// ---------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------

test("every non-cancellation change needs items whose numeric total equals the subtotal", () => {
  const integrity = BODY.match(/IF p_new_status <> 'cancelled' THEN([\s\S]*?)\n  END IF;\n/);
  assert.ok(integrity, "integrity block for non-cancellation changes");
  const text = integrity[1];
  assert.match(text, /PERFORM 1\s+FROM public\.order_items AS i\s+WHERE i\.order_id = p_order_id\s+FOR SHARE;/);
  assert.match(text, /EXCEPTION\s+WHEN lock_not_available OR deadlock_detected THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = 'PX409';/);
  assert.match(text, /SELECT pg_catalog\.count\(\*\),\s+COALESCE\(pg_catalog\.sum\(i\.quantity::numeric \* i\.unit_price_paise::numeric\), 0::numeric\)\s+INTO v_item_count, v_item_total_paise\s+FROM public\.order_items AS i\s+WHERE i\.order_id = p_order_id;/);
  assert.match(text, /IF v_item_count < 1 THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';/);
  assert.match(text, /IF v_item_total_paise <> v_subtotal_paise::numeric THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = 'PX422';/);
  assert.match(BODY, /v_item_total_paise numeric;/);
  assert.match(BODY, /v_subtotal_paise bigint;/);
  assert.doesNotMatch(text, /::(bigint|integer|int|float|double|real)\b/, "no lossy cast in the sum");
  // After the transition rules, before any change is made.
  assert.ok(BODY.indexOf("v_next_status := CASE") < BODY.indexOf("FOR SHARE"));
  assert.ok(BODY.indexOf("v_item_total_paise <> v_subtotal_paise") < BODY.indexOf("pg_catalog.set_config"));
});

// ---------------------------------------------------------------------------
// Reason
// ---------------------------------------------------------------------------

test("a cancellation reason is trimmed of all surrounding whitespace and must be 3-500 characters; other changes take NULL", () => {
  assert.match(BODY, /IF p_new_status = 'cancelled' THEN\s+IF p_reason IS NULL OR pg_catalog\.char_length\(p_reason\) > 2000 THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';/);
  assert.match(BODY, /v_reason := pg_catalog\.regexp_replace\(p_reason, '\^\[\[:space:\]\]\+\|\[\[:space:\]\]\+\$', '', 'g'\);/);
  assert.match(BODY, /IF pg_catalog\.char_length\(v_reason\) < 3 OR pg_catalog\.char_length\(v_reason\) > 500 THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';/);
  assert.match(BODY, /ELSIF p_reason IS NOT NULL THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX422';/);
  // The same bounds and whitespace class as M1's history constraint.
  assert.match(M1_SQL, /pg_catalog\.char_length\(reason\) BETWEEN 3 AND 500/);
  assert.match(M1_SQL, /reason !~ '\^\[\[:space:\]\]'/);
  // Only the trimmed value is stored.
  assert.equal((BODY.match(/\bp_reason\b/g) || []).length, 4, "p_reason: the two checks, the trim and the non-cancellation check only");
  assert.ok(BODY.indexOf("v_reason := pg_catalog.regexp_replace") < BODY.indexOf("FOR UPDATE"), "validated before the lock");
});

// ---------------------------------------------------------------------------
// Marker and update
// ---------------------------------------------------------------------------

test("the M1 marker is set for the locked order, the update changes only status and updated_at, then the marker is cleared", () => {
  const set = "PERFORM pg_catalog.set_config('pop.admin_status_change', p_order_id::text, true);";
  const clear = "PERFORM pg_catalog.set_config('pop.admin_status_change', '', true);";
  const update = /UPDATE public\.orders AS o\s+SET order_status = p_new_status,\s+updated_at = pg_catalog\.now\(\)\s+WHERE o\.id = p_order_id\s+RETURNING o\.updated_at INTO v_updated_at;/;
  assert.equal(BODY.split(set).length - 1, 1);
  assert.equal(BODY.split(clear).length - 1, 1);
  assert.match(BODY, update);
  assert.equal((BODY.match(/\bUPDATE public\./g) || []).length, 1, "one UPDATE statement");
  assert.equal((BODY.match(/\bUPDATE\b/g) || []).length, 2, "the UPDATE statement and the FOR UPDATE lock only");
  assert.equal((BODY.match(/set_config/g) || []).length, 2, "only the marker is set");
  const order = [
    BODY.indexOf("FOR UPDATE"),
    BODY.indexOf(set),
    BODY.search(/UPDATE public\.orders AS o/),
    BODY.indexOf(clear),
    BODY.indexOf("INSERT INTO public.order_status_history"),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "lock, set, update, clear, history");
  // is_local = true; the exact marker M1's guard reads and M1's header documents.
  assert.match(m1Body("guard_order_status_change"), /pg_catalog\.current_setting\('pop\.admin_status_change', true\)\s+IS DISTINCT FROM OLD\.id::text/);
  assert.ok(M1_RAW.includes(set.replace("PERFORM ", "").replace(/;$/, "")), "matches the M1 contract");
  assert.ok(M1_RAW.includes(clear.replace("PERFORM ", "").replace(/;$/, "")), "matches the M1 contract");
});

// ---------------------------------------------------------------------------
// History and audit
// ---------------------------------------------------------------------------

test("one history row and one audit row are inserted, the audit details use exactly M1's allowed keys", () => {
  assert.equal((BODY.match(/\bINSERT INTO\b/g) || []).length, 2);
  assert.match(BODY, /INSERT INTO public\.order_status_history AS h\s+\(order_id, change_type, from_status, to_status, changed_by, reason\)\s+VALUES\s+\(p_order_id, 'transition', v_current_status, p_new_status, v_actor, v_reason\)\s+RETURNING h\.id INTO v_history_id;/);
  assert.match(BODY, /INSERT INTO public\.admin_audit_log AS a\s+\(actor_id, action, target_table, target_id, details\)\s+VALUES\s+\(v_actor, 'order_status_updated', 'orders', p_order_id,/);
  assert.match(BODY, /RETURNING a\.id INTO v_audit_id;/);
  assert.ok(BODY.indexOf("INSERT INTO public.order_status_history") < BODY.indexOf("INSERT INTO public.admin_audit_log"));

  const built = BODY.match(/pg_catalog\.jsonb_build_object\(([\s\S]*?)\)\)\s+RETURNING a\.id/);
  assert.ok(built, "audit details object");
  const args = built[1].split(",").map((part) => part.trim());
  assert.equal(args.length % 2, 0);
  const pairs = [];
  for (let i = 0; i < args.length; i += 2) pairs.push([args[i].replace(/^'|'$/g, ""), args[i + 1]]);
  const m1Keys = M1_SQL.match(/details - ARRAY\[([^\]]+)\]::text\[\]\)\s+= '\{\}'::jsonb/)[1]
    .split(",").map((key) => key.trim().replace(/'/g, ""));
  assert.deepEqual(pairs.map(([key]) => key), m1Keys, "exactly the M1 allowlist, in order");
  assert.deepEqual(Object.fromEntries(pairs), {
    from_status: "v_current_status",
    to_status: "p_new_status",
    history_id: "v_history_id",
    change_type: "'transition'",
    reason_provided: "v_reason IS NOT NULL",
  });
  // The reason text never reaches the audit log.
  assert.doesNotMatch(built[1], /v_reason(?! IS NOT NULL)|p_reason/);
});

test("the result returns the updated order and both inserted ids, after every write", () => {
  for (const line of [
    "order_id := p_order_id;",
    "order_status := p_new_status;",
    "updated_at := v_updated_at;",
    "history_id := v_history_id;",
    "audit_id := v_audit_id;",
  ]) {
    assert.ok(BODY.includes(line), line);
    assert.ok(BODY.indexOf(line) > BODY.indexOf("RETURNING a.id INTO v_audit_id;"));
  }
  assert.match(BODY, /RETURN NEXT;\s+RETURN;\s+END;\s*$/);
  assert.match(BODY, /IF v_updated_at IS NULL THEN\s+RAISE EXCEPTION '[^']+' USING ERRCODE = 'PX409';/);
});

// ---------------------------------------------------------------------------
// Atomicity and SQLSTATEs
// ---------------------------------------------------------------------------

test("the function is atomic: no transaction control and no handler that swallows errors", () => {
  assert.doesNotMatch(BODY, /\b(COMMIT|ROLLBACK|SAVEPOINT)\b/);
  assert.doesNotMatch(BODY, /WHEN OTHERS/);
  // Only the two lock waits are caught, and both re-raise as PX409.
  const handlers = [...BODY.matchAll(/EXCEPTION\s+WHEN ([^\n]+) THEN\s+RAISE EXCEPTION '[^']+'\s+USING ERRCODE = '(\w+)';/g)];
  assert.equal(handlers.length, 2);
  for (const [, condition, code] of handlers) {
    assert.equal(condition, "lock_not_available OR deadlock_detected");
    assert.equal(code, "PX409");
  }
  assert.equal((BODY.match(/^\s*EXCEPTION\s*$/gm) || []).length, 2, "two exception handlers");
});

test("SQLSTATEs: 42501 for identity, PX404 missing, PX409 conflicts, PX422 rule violations, nothing else", () => {
  const codes = [...BODY.matchAll(/ERRCODE = '(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(codes)].sort(), ["42501", "PX404", "PX409", "PX422"]);
  const count = (code) => codes.filter((c) => c === code).length;
  assert.equal(count("42501"), 2);
  assert.equal(count("PX404"), 1);
  assert.equal(count("PX409"), 4, "two lock handlers, stale status, update not applied");
  // id, expected status, new status, reason missing/oversized, reason length,
  // reason on a non-cancellation, final status, invalid step, no items, mismatch.
  assert.equal(count("PX422"), 10);
  assert.equal((BODY.match(/RAISE EXCEPTION/g) || []).length, codes.length, "every RAISE sets a SQLSTATE");
  assert.doesNotMatch(BODY, /ERRCODE = 'PT/, "no PostgREST status-override codes");
  for (const mapping of ["42501 -> 403", "PX404 -> 404", "PX409 -> 409", "PX422 -> 422"]) {
    assert.ok(RAW.includes(mapping), `header documents ${mapping}`);
  }
});

// ---------------------------------------------------------------------------
// Preconditions, snapshot and verification
// ---------------------------------------------------------------------------

test("preconditions run first and require the verified M1 objects", () => {
  const pre = block("preconditions");
  assert.ok(SQL.indexOf("DO $preconditions$") < SQL.indexOf("CREATE FUNCTION"), "before any change");
  for (const pattern of [
    /IF current_user <> 'postgres' THEN/,
    /pg_catalog\.to_regprocedure\('auth\.uid\(\)'\) IS NULL/,
    /pg_catalog\.to_regprocedure\('public\.is_admin\(\)'\) IS NULL/,
    /'public\.create_guest_order\(text,text,text,text,text,text,text,text,jsonb\)'/,
    /\('public\.order_items', 'quantity', 'integer', true\)/,
    /\('public\.order_items', 'unit_price_paise', 'bigint', true\)/,
    /\('public\.orders', 'subtotal_paise', 'bigint', true\)/,
    /\('public\.orders', 'order_status', 'text', true\)/,
    /c\.relowner = 'postgres'::regrole\s+AND c\.relrowsecurity/,
    /\) <> 11 THEN/,
    /\) <> 5 THEN/,
    /t\.tgenabled = 'O'/,
    /has_any_column_privilege\(r\.oid, 'public\.orders'::regclass, 'UPDATE'\)/,
    /= 'session_replication_role'/,
    /IN \('pgrst\.db_schemas', 'pgrst\.db_schema'\)/,
    /IS DISTINCT FROM 'graphql_public,public'/,
    /p\.proname = 'admin_update_order_status'/,
  ]) {
    assert.match(pre, pattern);
  }
  // The guard and append-only bodies must be exactly the committed M1 ones.
  assert.ok(pre.includes(`'${md5(m1Body("guard_order_status_change"))}'`), "M1 guard body md5");
  assert.ok(pre.includes(`'${md5(m1Body("reject_audit_modification"))}'`), "M1 append-only body md5");
  // Every M1 CHECK constraint on the two audit tables is required by name.
  const m1Checks = [...M1_SQL.matchAll(/CONSTRAINT ((?:order_status_history|admin_audit_log)_\w+)\s+CHECK/g)].map((m) => m[1]);
  assert.equal(m1Checks.length, 11);
  for (const name of m1Checks) assert.ok(pre.includes(`'${name}'`), name);
  // All five M1 triggers.
  for (const name of [
    "orders_status_change_guard", "order_status_history_append_only", "order_status_history_no_truncate",
    "admin_audit_log_append_only", "admin_audit_log_no_truncate",
  ]) {
    assert.ok(pre.includes(`'${name}'`), name);
  }
});

test("existing objects are snapshotted before the change through an unqualified temporary table", () => {
  assert.match(SQL, /^CREATE TEMPORARY TABLE m2_existing_objects ON COMMIT DROP AS$/m);
  const created = SQL.indexOf("CREATE TEMPORARY TABLE m2_existing_objects");
  assert.ok(SQL.indexOf("$preconditions$;") < created && created < SQL.indexOf("CREATE FUNCTION"));
  const references = SQL.match(/\bm2_existing_objects\b/g) || [];
  const qualified = SQL.match(/\bpg_temp\.m2_existing_objects\b/g) || [];
  assert.equal(qualified.length, 3);
  assert.equal(references.length, qualified.length + 1, "only the CREATE is unqualified");
});

test("the verification block checks the function, its grants, the marker allowlist, behaviour and unchanged objects", () => {
  const verification = block("verification");
  assert.ok(SQL.indexOf("GRANT EXECUTE") < SQL.indexOf("DO $verification$"), "after every change");
  assert.ok(SQL.indexOf("DO $verification$") < SQL.lastIndexOf("COMMIT;"), "inside the transaction");
  for (const pattern of [
    /'p_order_id uuid, p_expected_status text, p_new_status text, p_reason text'/,
    /'TABLE\(order_id uuid, order_status text, updated_at timestamp with time zone, history_id uuid, audit_id uuid\)'/,
    /p\.proowner = 'postgres'::regrole/,
    /AND p\.prosecdef/,
    /l\.lanname = 'plpgsql'/,
    /p\.provolatile = 'v'/,
    /NOT p\.proisstrict/,
    /p\.proretset/,
    /p\.pronargs = 4/,
    /p\.pronargdefaults = 1/,
    /= ARRAY\['lock_timeout=5s', 'search_path=""'\]::text\[\]/,
    /acl\.grantee = 'authenticated'::regrole AND acl\.privilege_type = 'EXECUTE' AND NOT acl\.is_grantable/,
    /has_function_privilege\('authenticated', v_function, 'EXECUTE'\)/,
    /has_function_privilege\('anon', v_function, 'EXECUTE'\)/,
    /has_function_privilege\('service_role', v_function, 'EXECUTE'\)/,
    /v_exposed_schemas text\[\] := ARRAY\['graphql_public', 'public'\]/,
    /p\.oid NOT IN \(\s+'public\.guard_order_status_change\(\)'::regprocedure,\s+v_function\s+\)/,
    /strpos\(pg_catalog\.lower\(p\.prosrc\), 'admin_status_change'\) > 0/,
    /strpos\(pg_catalog\.lower\(p\.prosrc\), 'set_config'\) > 0/,
    /public\.orders columns changed/,
    /public\.orders constraints changed/,
    /public\.orders grants or RLS settings changed/,
    /public\.orders policies changed/,
    /the status guard or an append-only trigger changed/,
    /order_items or audit-table grants, RLS settings or policies changed/,
    /create_guest_order, is_admin or an M1 trigger function changed/,
    /the migration must not create audit records/,
  ]) {
    assert.match(verification, pattern);
  }
  // The stored body must be exactly this file's body.
  assert.ok(verification.includes(`IS DISTINCT FROM '${md5(FN.rawBody)}'`), "body md5 matches this file");
  // Two identity probes, each expecting 42501, with claims reset afterwards.
  assert.equal((verification.match(/PERFORM \* FROM public\.admin_update_order_status\(pg_catalog\.gen_random_uuid\(\), 'pending', 'confirmed', NULL\);/g) || []).length, 2);
  assert.equal((verification.match(/IF v_state IS DISTINCT FROM '42501' THEN/g) || []).length, 2);
  assert.match(verification, /set_config\('request\.jwt\.claims', '', true\);\s+IF v_state IS DISTINCT FROM '42501'/);
  assert.doesNotMatch(verification, /set_config\('[^']+', [^)]*, false\)/, "probe settings are transaction-local");
  assert.ok((verification.match(/RAISE EXCEPTION/g) || []).length >= 20, "every check raises");
});

// ---------------------------------------------------------------------------
// Existing functionality untouched
// ---------------------------------------------------------------------------

test("existing tables, guest checkout and is_admin are not modified", () => {
  assert.doesNotMatch(SQL, /\b(ALTER|DROP|TRUNCATE)\s+TABLE\b/);
  assert.doesNotMatch(SQL, /\bCREATE\s+(TABLE|TRIGGER|POLICY|INDEX|VIEW|RULE|ROLE)\b/);
  assert.doesNotMatch(SQL, /\b(ALTER|DROP)\s+(POLICY|TRIGGER|ROLE)\b/);
  assert.doesNotMatch(SQL, /\bDROP\s+(FUNCTION|SCHEMA|EXTENSION|INDEX|VIEW)\b/);
  assert.equal((SQL.match(/\bDROP\b/g) || []).length, 1, "only the snapshot's ON COMMIT DROP");
  assert.doesNotMatch(SQL, /FUNCTION public\.(create_guest_order|is_admin|guard_order_status_change|reject_audit_modification)\b/);
  assert.doesNotMatch(SQL, /ALTER FUNCTION (?!public\.admin_update_order_status\(uuid, text, text, text\) OWNER TO postgres;)/);
  // Outside the function body there are no data changes.
  const outside = SQL.replace(FN.body, "");
  assert.doesNotMatch(outside, /^\s*(INSERT|UPDATE|DELETE|MERGE|COPY)\b/im);
  // Guest checkout keeps its latest definition (the pricing test relies on it).
  assert.doesNotMatch(SQL, /create_guest_order\([^)]*\)\s*(RETURNS|OWNER|SET|RENAME)/);
  // Pricing lives only in the guest-order migration.
  assert.doesNotMatch(SQL, /_price_paise\s*:=|base_price|addon_price/);
});
