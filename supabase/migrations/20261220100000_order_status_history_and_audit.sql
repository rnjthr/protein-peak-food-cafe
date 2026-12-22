-- M1: order status history, admin audit log and database safeguards.
--
-- Adds two append-only, admin-readable tables and a guard that stops
-- orders.order_status from changing except through the approved admin
-- function (M2). It changes no existing rows, policies or grants, and does
-- not touch public.create_guest_order() or public.is_admin().
--
-- Status-change marker (used by M2, read by the guard trigger):
--   Name:  pop.admin_status_change   (custom, transaction-local setting)
--   Value: the UUID (text) of the one order being changed.
--   M2, a SECURITY DEFINER function, will after verifying public.is_admin(),
--   validating input and locking the order row:
--     PERFORM pg_catalog.set_config('pop.admin_status_change', p_order_id::text, true);
--     UPDATE public.orders ... WHERE id = p_order_id;
--     PERFORM pg_catalog.set_config('pop.admin_status_change', '', true);
--   is_local = true limits the value to the current transaction; an error
--   rolls it back with everything else. The guard accepts a change only for
--   the order named by the marker AND only when public.is_admin() is true.
--   No client-facing function may set this marker. The verification below
--   runs best-effort STATIC scans of function source (pg_proc.prosrc) and
--   fails if any function other than the guard names the marker, sets a
--   pop.* setting (SET or function-level SET), or if any function in an
--   API-exposed schema mentions set_config. M2 must extend that allowlist
--   itself. These scans are NOT proof: they cannot see SQL built at run
--   time from fragments, indirect calls (through other functions,
--   operators, views, casts or triggers), C-language or other opaque
--   functions, extension code, or any other way of setting the marker or
--   bypassing the trigger. A clean scan does not replace manual check 2.
--
-- Security boundary:
--   This migration protects against the application roles (anon,
--   authenticated, service_role) and against accidental changes. Direct SQL
--   by postgres, a superuser or any database owner (SQL editor, CLI,
--   dashboard) is OUTSIDE the application security boundary: such a session
--   can set the marker and a JWT claim, disable triggers or alter tables.
--   Restrict and audit who holds those credentials.
--
-- MANDATORY MANUAL CHECKS BEFORE RUNNING (cannot be verified reliably here):
--   1. In the Supabase dashboard (Data API settings), the exposed schemas are
--      exactly graphql_public and public (the reviewed list). Hosted
--      Supabase does not reliably store this list in the database (it may
--      come from server configuration instead), so the operator confirms
--      the reviewed list for this run (see EXECUTION below); a missing,
--      stored, malformed, different or stale confirmation stops the
--      migration. The preconditions also read the pgrst.db_schemas setting
--      (and the legacy name pgrst.db_schema, in any letter case) from all
--      four scopes that can apply to the authenticator role: current
--      database + authenticator, all databases + authenticator, current
--      database + all roles, all databases + all roles. More than one entry
--      in a scope, an unparseable value, conflicting lists, or a list that
--      differs from the reviewed list stops the migration. If nothing is
--      stored, a WARNING says the operator confirmation is relied on.
--   2. Manual security review (the static scans cannot prove these):
--      a. every function in every API-exposed schema;
--      b. every SECURITY DEFINER function, in any schema;
--      c. dynamic SQL (EXECUTE, format(), string concatenation) and indirect
--         calls (functions calling functions, triggers, views, operators);
--      d. extension functions and non-PL/pgSQL functions (C, SQL, plv8, ...),
--         whose source cannot be scanned meaningfully;
--      e. any function or path able to UPDATE public.orders or to set
--         pop.admin_status_change (set_config, SET, ALTER ... SET).
--      None may let a client set the marker or change order_status.
--   3. This is run against the intended project (STAGING first), as postgres,
--      in a single transaction. lock_timeout is 5s: if public.orders is busy,
--      the migration fails and rolls back; rerun at a quieter moment.
--
-- EXECUTION (strict operator confirmation of the exposed schemas):
--   Run with psql on ONE connection, setting the confirmation as session
--   settings in the same psql command, immediately before the file:
--     psql "<connection: direct host or session-mode pooler, port 5432>" \
--       -X -v ON_ERROR_STOP=1 \
--       -c "SELECT pg_catalog.set_config('m1.confirmed_exposed_schemas', 'graphql_public,public', false), pg_catalog.set_config('m1.confirmed_at', pg_catalog.clock_timestamp()::text, false);" \
--       -f supabase/migrations/20261220100000_order_status_history_and_audit.sql
--   Rules:
--     - the value is exactly the reviewed list from manual check 1, lower
--       case, comma-separated, no spaces or quotes; anything else stops
--       the migration;
--     - both values must be set with set_config(..., false) on this
--       connection, after it has started, as above. Refused: a role or
--       database setting (ALTER ROLE / ALTER DATABASE ... SET); a
--       confirmation older than this server connection
--       (pg_stat_activity.backend_start), such as a startup option or
--       PGOPTIONS; one later than this file's BEGIN; and one more than 60
--       seconds older than this file's BEGIN;
--     - this does NOT prove a fresh client session. Through a session-mode
--       pooler, backend_start is the start of the pooled server connection,
--       not of this client: a confirmation left on a reused server
--       connection by an earlier client, less than 60 seconds ago, is not
--       detected. Prefer the direct host;
--     - never use -1 / --single-transaction, the transaction-mode pooler
--       (port 6543), PGOPTIONS or the SQL editor: this file's own
--       BEGIN/COMMIT is the transaction;
--     - enter the password at the prompt; never put it in the command;
--     - on success the verification clears both settings (they stay empty
--       for the rest of the session), so any rerun needs a new confirmation.

BEGIN;

-- Never queue behind live traffic for long: CREATE TRIGGER on public.orders
-- needs a SHARE ROW EXCLUSIVE lock. Transaction-local; on timeout the whole
-- migration rolls back.
SET LOCAL lock_timeout = '5s';

-- Empty search_path for the whole transaction (transaction-local): the
-- snapshot below and the verification block then deparse catalog
-- definitions (pg_get_constraintdef, pg_get_expr, ...) with the same name
-- qualification, so unchanged objects compare equal. Every statement here
-- is fully schema-qualified; temporary tables still resolve through pg_temp.
SET LOCAL search_path = '';

-- ---------------------------------------------------------------------------
-- A. Preconditions: fail before changing anything if the database differs.
-- ---------------------------------------------------------------------------
DO $preconditions$
DECLARE
  v_status_attnum smallint;
  v_constraint_count integer;
  v_constraint_def text;
  v_role name;
  -- The reviewed exposed-schema list, sorted (COLLATE "C").
  v_expected_schemas text[] := ARRAY['graphql_public', 'public'];
  v_confirmed text;
  v_confirmed_list text[];
  v_confirmed_at_text text;
  v_confirmed_at timestamptz;
  v_backend_start timestamptz;
  v_authenticator oid;
  v_database oid;
  v_scope record;
  v_raw text;
  v_parsed text[];
  v_found_scopes text[] := ARRAY[]::text[];
  v_found_lists text[] := ARRAY[]::text[];
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Run this migration as postgres (current role: %)', current_user;
  END IF;

  IF pg_catalog.to_regclass('public.orders') IS NULL THEN
    RAISE EXCEPTION 'public.orders is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c
    WHERE c.oid = 'public.orders'::regclass
      AND c.relkind IN ('r', 'p')
      AND c.relowner = 'postgres'::regrole
  ) THEN
    RAISE EXCEPTION 'public.orders is not a postgres-owned table';
  END IF;

  IF pg_catalog.to_regprocedure('public.is_admin()') IS NULL THEN
    RAISE EXCEPTION 'public.is_admin() is missing';
  END IF;
  IF pg_catalog.to_regprocedure(
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'
  ) IS NULL THEN
    RAISE EXCEPTION 'public.create_guest_order() is missing';
  END IF;

  -- orders.id must be the uuid primary key that order_status_history references.
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint AS c
    JOIN pg_catalog.pg_attribute AS a
      ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'public.orders'::regclass
      AND c.contype = 'p'
      AND pg_catalog.array_length(c.conkey, 1) = 1
      AND a.attname = 'id'
      AND a.atttypid = 'uuid'::regtype
  ) THEN
    RAISE EXCEPTION 'public.orders.id is not a uuid primary key';
  END IF;

  -- orders.order_status: NOT NULL text, limited by exactly one CHECK
  -- constraint that is exactly the expected six-status definition.
  SELECT a.attnum
  INTO v_status_attnum
  FROM pg_catalog.pg_attribute AS a
  WHERE a.attrelid = 'public.orders'::regclass
    AND a.attname = 'order_status'
    AND NOT a.attisdropped
    AND a.attnotnull
    AND a.atttypid = 'text'::regtype;
  IF v_status_attnum IS NULL THEN
    RAISE EXCEPTION 'public.orders.order_status is missing or is not NOT NULL text';
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_constraint_count
  FROM pg_catalog.pg_constraint AS c
  WHERE c.conrelid = 'public.orders'::regclass
    AND c.contype = 'c'
    AND v_status_attnum = ANY (c.conkey);
  IF v_constraint_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one CHECK constraint on orders.order_status, found %',
      v_constraint_count;
  END IF;

  -- The constraint must be exactly the repository definition
  -- (supabase/staging/001_baseline.sql; no migration alters it):
  --   CONSTRAINT orders_order_status_check
  --     CHECK (order_status IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled'))
  -- which PostgreSQL stores and deparses as the expression below. Comparing
  -- the whole deparsed expression (not just its quoted strings) rejects any
  -- broader, altered or extra logic, e.g. an added OR branch. The
  -- constraint must also cover order_status alone and be validated and
  -- enforced on this table. A semantically equal but differently written
  -- constraint also fails: review it manually; never weaken this check.
  SELECT pg_catalog.pg_get_constraintdef(c.oid)
  INTO v_constraint_def
  FROM pg_catalog.pg_constraint AS c
  WHERE c.conrelid = 'public.orders'::regclass
    AND c.contype = 'c'
    AND c.conname = 'orders_order_status_check'
    AND c.conkey = ARRAY[v_status_attnum]::smallint[]
    AND c.convalidated
    AND c.conislocal;
  IF v_constraint_def IS DISTINCT FROM
     'CHECK ((order_status = ANY (ARRAY[''pending''::text, ''confirmed''::text, '
     || '''preparing''::text, ''ready''::text, ''completed''::text, ''cancelled''::text])))' THEN
    RAISE EXCEPTION 'orders_order_status_check is missing or differs from the expected definition: %',
      COALESCE(v_constraint_def, '(no validated constraint orders_order_status_check on order_status alone)');
  END IF;

  -- The status guard assumes application roles cannot UPDATE orders at all.
  -- Check each role and every role it is a member of (inherited or
  -- reachable through SET ROLE), at table and column level, plus PUBLIC.
  -- Existing permissions are never revoked here: if this fails, harden
  -- public.orders first (separate review), then rerun.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::name[]
  LOOP
    IF pg_catalog.to_regrole(v_role) IS NULL THEN
      RAISE EXCEPTION 'Expected role % is missing', v_role;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_roles AS r
      WHERE pg_catalog.pg_has_role(v_role, r.oid, 'MEMBER')
        AND (
          pg_catalog.has_table_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
          OR pg_catalog.has_any_column_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
        )
    ) THEN
      RAISE EXCEPTION '% (directly, through a granted role, or at column level) can UPDATE public.orders; refusing to continue',
        v_role;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS c
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
    ) AS acl
    WHERE c.oid = 'public.orders'::regclass
      AND acl.grantee = 0
      AND acl.privilege_type = 'UPDATE'
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute AS a
    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
    WHERE a.attrelid = 'public.orders'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
      AND acl.grantee = 0
      AND acl.privilege_type = 'UPDATE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC can UPDATE public.orders; refusing to continue';
  END IF;

  -- Operator confirmation of the exposed Data API schemas (manual check 1
  -- and EXECUTION in the header). Fail closed if it is stored persistently,
  -- missing, malformed, different from the reviewed list, or stale.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_db_role_setting AS s
    CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS setting(config_item)
    WHERE pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1)) LIKE 'm1.%'
  ) THEN
    RAISE EXCEPTION 'An m1.* setting is stored as a role or database setting; remove it. The confirmation must be a session setting made for this run only';
  END IF;

  -- Custom (placeholder) settings never appear in pg_settings, so their
  -- source cannot be read. Instead: both values must be present here, and
  -- the confirmation timestamp is compared below with the start of this
  -- server connection, read from this backend's own pg_stat_activity row.
  IF COALESCE(pg_catalog.current_setting('m1.confirmed_exposed_schemas', true), '') = ''
     OR COALESCE(pg_catalog.current_setting('m1.confirmed_at', true), '') = '' THEN
    RAISE EXCEPTION 'Exposed-schema confirmation missing: set m1.confirmed_exposed_schemas and m1.confirmed_at with set_config(..., false) on this connection immediately before this file (see EXECUTION in the header)';
  END IF;

  SELECT a.backend_start
  INTO v_backend_start
  FROM pg_catalog.pg_stat_activity AS a
  WHERE a.pid = pg_catalog.pg_backend_pid();
  IF v_backend_start IS NULL THEN
    RAISE EXCEPTION 'The start time of this connection (pg_stat_activity.backend_start) cannot be read; refusing to continue';
  END IF;

  v_confirmed := pg_catalog.current_setting('m1.confirmed_exposed_schemas', true);
  IF v_confirmed IS NULL
     OR v_confirmed !~ '^[a-z_][a-z0-9_]*(,[a-z_][a-z0-9_]*)*$' THEN
    RAISE EXCEPTION 'm1.confirmed_exposed_schemas is malformed: "%" (expected lower-case schema names separated by commas, without spaces or quotes)',
      COALESCE(v_confirmed, '');
  END IF;
  v_confirmed_list := pg_catalog.string_to_array(v_confirmed, ',');
  IF pg_catalog.cardinality(v_confirmed_list) <> (
    SELECT pg_catalog.count(DISTINCT u.schema_name)
    FROM pg_catalog.unnest(v_confirmed_list) AS u(schema_name)
  ) THEN
    RAISE EXCEPTION 'm1.confirmed_exposed_schemas lists a schema more than once: "%"', v_confirmed;
  END IF;
  IF (
    SELECT pg_catalog.array_agg(u.schema_name ORDER BY u.schema_name COLLATE "C")
    FROM pg_catalog.unnest(v_confirmed_list) AS u(schema_name)
  ) IS DISTINCT FROM v_expected_schemas THEN
    RAISE EXCEPTION 'm1.confirmed_exposed_schemas "%" differs from the reviewed list "%"; stop and repeat manual check 1',
      v_confirmed, pg_catalog.array_to_string(v_expected_schemas, ',');
  END IF;

  -- The timestamp text must begin with a digit, as clock_timestamp()::text
  -- does. This refuses NULL, empty and whitespace-prefixed values and the
  -- special input words (now, today, epoch, infinity, ...): 'now' would
  -- convert to this transaction's start and pass the freshness check below
  -- without being a real confirmation.
  v_confirmed_at_text := pg_catalog.current_setting('m1.confirmed_at', true);
  IF v_confirmed_at_text IS NULL OR v_confirmed_at_text !~ '^[0-9]' THEN
    RAISE EXCEPTION 'm1.confirmed_at is malformed: "%" (expected a timestamp beginning with a digit, as produced by clock_timestamp()::text; special values such as now are refused)',
      COALESCE(v_confirmed_at_text, '');
  END IF;

  BEGIN
    v_confirmed_at := pg_catalog.current_setting('m1.confirmed_at', true)::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'm1.confirmed_at is malformed: "%"',
      COALESCE(pg_catalog.current_setting('m1.confirmed_at', true), '');
  END;
  -- now() is the start of this transaction (this file's BEGIN).
  IF v_confirmed_at IS NULL
     OR v_confirmed_at > pg_catalog.now()
     OR v_confirmed_at < pg_catalog.now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'Exposed-schema confirmation is stale or in the future (confirmed at %, transaction started at %); confirm again immediately before running',
      v_confirmed_at, pg_catalog.now();
  END IF;
  -- The confirmation must be no older than this server connection: values
  -- fixed before it started (startup options, PGOPTIONS, role, database or
  -- configuration-file settings) carry an earlier timestamp. This does NOT
  -- prove a fresh client session: through a session-mode pooler,
  -- backend_start is the start of the reused server connection, so a value
  -- left there by an earlier client (within the 60-second window) passes.
  IF v_confirmed_at < v_backend_start THEN
    RAISE EXCEPTION 'Exposed-schema confirmation (%) is older than this connection (started at %); confirm again on this connection immediately before running',
      v_confirmed_at, v_backend_start;
  END IF;

  -- Stored PostgREST exposed-schema settings, in every scope that can apply
  -- to the authenticator role. Setting names are matched case-insensitively
  -- and the legacy singular name is included. More than one entry in a
  -- scope, an unparseable value, conflicting lists, or a list that differs
  -- from the reviewed one stops the migration.
  v_authenticator := pg_catalog.to_regrole('authenticator')::oid;
  IF v_authenticator IS NULL THEN
    RAISE EXCEPTION 'Role authenticator is missing; the Data API configuration cannot be inspected';
  END IF;
  SELECT d.oid
  INTO v_database
  FROM pg_catalog.pg_database AS d
  WHERE d.datname = pg_catalog.current_database();

  FOR v_scope IN
    SELECT *
    FROM (VALUES
      (1, 'current database + authenticator', v_database, v_authenticator),
      (2, 'all databases + authenticator', 0::oid, v_authenticator),
      (3, 'current database + all roles', v_database, 0::oid),
      (4, 'all databases + all roles', 0::oid, 0::oid)
    ) AS scope(priority, label, database_oid, role_oid)
    ORDER BY scope.priority
  LOOP
    IF (
      SELECT pg_catalog.count(*)
      FROM pg_catalog.pg_db_role_setting AS s
      CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS setting(config_item)
      WHERE s.setdatabase = v_scope.database_oid
        AND s.setrole = v_scope.role_oid
        AND pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1))
            IN ('pgrst.db_schemas', 'pgrst.db_schema')
    ) > 1 THEN
      RAISE EXCEPTION 'More than one pgrst.db_schemas / pgrst.db_schema entry in scope "%"; refusing to continue',
        v_scope.label;
    END IF;

    v_raw := NULL;
    SELECT pg_catalog.substr(setting.config_item, pg_catalog.strpos(setting.config_item, '=') + 1)
    INTO v_raw
    FROM pg_catalog.pg_db_role_setting AS s
    CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS setting(config_item)
    WHERE s.setdatabase = v_scope.database_oid
      AND s.setrole = v_scope.role_oid
      AND pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1))
          IN ('pgrst.db_schemas', 'pgrst.db_schema');
    CONTINUE WHEN v_raw IS NULL;

    v_parsed := pg_catalog.string_to_array(
      pg_catalog.regexp_replace(v_raw, '[[:space:]"]', '', 'g'), ',');
    IF COALESCE(pg_catalog.cardinality(v_parsed), 0) = 0 OR '' = ANY (v_parsed) THEN
      RAISE EXCEPTION 'Stored exposed-schema value "%" in scope "%" cannot be parsed; refusing to continue',
        v_raw, v_scope.label;
    END IF;
    SELECT pg_catalog.array_agg(d.schema_name ORDER BY d.schema_name COLLATE "C")
    INTO v_parsed
    FROM (
      SELECT DISTINCT u.schema_name
      FROM pg_catalog.unnest(v_parsed) AS u(schema_name)
    ) AS d;

    v_found_scopes := v_found_scopes || v_scope.label::text;
    v_found_lists := v_found_lists || pg_catalog.array_to_string(v_parsed, ',');
  END LOOP;

  IF pg_catalog.cardinality(v_found_lists) > 0 THEN
    IF (
      SELECT pg_catalog.count(DISTINCT u.schema_list)
      FROM pg_catalog.unnest(v_found_lists) AS u(schema_list)
    ) > 1 THEN
      RAISE EXCEPTION 'Conflicting stored exposed-schema lists for authenticator (scopes: %; lists: %); refusing to continue',
        pg_catalog.array_to_string(v_found_scopes, '; '), pg_catalog.array_to_string(v_found_lists, ' | ');
    END IF;
    IF v_found_lists[1] IS DISTINCT FROM pg_catalog.array_to_string(v_expected_schemas, ',') THEN
      RAISE EXCEPTION 'Stored exposed-schema list "%" (scopes: %) differs from the reviewed list "%"; refusing to continue',
        v_found_lists[1], pg_catalog.array_to_string(v_found_scopes, '; '),
        pg_catalog.array_to_string(v_expected_schemas, ',');
    END IF;
    RAISE NOTICE 'Stored exposed-schema list "%" (scopes: %) matches the reviewed list and the operator confirmation',
      v_found_lists[1], pg_catalog.array_to_string(v_found_scopes, '; ');
  ELSE
    RAISE WARNING 'No pgrst.db_schemas or pgrst.db_schema setting is stored for authenticator in any scope; relying on the operator confirmation "%" (manual check 1)',
      v_confirmed;
  END IF;

  -- Nothing this migration creates may already exist.
  IF pg_catalog.to_regclass('public.order_status_history') IS NOT NULL
     OR pg_catalog.to_regclass('public.admin_audit_log') IS NOT NULL THEN
    RAISE EXCEPTION 'order_status_history or admin_audit_log already exists';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('reject_audit_modification', 'guard_order_status_change')
  ) THEN
    RAISE EXCEPTION 'A function named reject_audit_modification or guard_order_status_change already exists';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger AS t
    WHERE t.tgrelid = 'public.orders'::regclass
      AND t.tgname = 'orders_status_change_guard'
  ) THEN
    RAISE EXCEPTION 'Trigger orders_status_change_guard already exists';
  END IF;
END;
$preconditions$;

-- Snapshot of existing objects; the verification block proves they are unchanged.
CREATE TEMPORARY TABLE m1_existing_objects ON COMMIT DROP AS
SELECT
  (
    SELECT pg_catalog.string_agg(
      pg_catalog.format('%s:%s:%s:%s:%s',
        a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
        a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')),
      '|' ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute AS a
    LEFT JOIN pg_catalog.pg_attrdef AS d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.orders'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  ) AS orders_columns,
  (
    SELECT pg_catalog.string_agg(
      c.conname || '=' || pg_catalog.pg_get_constraintdef(c.oid), '|' ORDER BY c.conname)
    FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = 'public.orders'::regclass
  ) AS orders_constraints,
  (
    SELECT COALESCE(c.relacl::text, '') || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity
    FROM pg_catalog.pg_class AS c
    WHERE c.oid = 'public.orders'::regclass
  ) AS orders_acl_and_rls,
  (
    SELECT COALESCE(pg_catalog.string_agg(
      p.polname || ':' || p.polcmd::text || ':' || p.polroles::text || ':' ||
      COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ':' ||
      COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''),
      '|' ORDER BY p.polname), '')
    FROM pg_catalog.pg_policy AS p
    WHERE p.polrelid = 'public.orders'::regclass
  ) AS orders_policies,
  (
    SELECT COALESCE(pg_catalog.string_agg(t.tgname, '|' ORDER BY t.tgname), '')
    FROM pg_catalog.pg_trigger AS t
    WHERE t.tgrelid = 'public.orders'::regclass
      AND NOT t.tgisinternal
  ) AS orders_triggers,
  (
    SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
      p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, '')
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(
      'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)')
  ) AS create_guest_order_state,
  (
    SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
      p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, '')
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
  ) AS is_admin_state;

-- ---------------------------------------------------------------------------
-- B. Order status history (no backfill: only real changes are recorded).
-- ---------------------------------------------------------------------------
CREATE TABLE public.order_status_history (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  -- RESTRICT: an order with history cannot be deleted, so history survives.
  order_id uuid NOT NULL
    REFERENCES public.orders (id) ON DELETE RESTRICT,
  change_type text NOT NULL DEFAULT 'transition',
  from_status text NOT NULL,
  to_status text NOT NULL,
  -- Snapshot of auth.uid() of the administrator; deliberately no foreign key,
  -- so account changes neither block nor erase the record.
  changed_by uuid NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  reason text,
  CONSTRAINT order_status_history_change_type_check
    CHECK (change_type IN ('transition', 'correction')),
  CONSTRAINT order_status_history_from_status_check
    CHECK (from_status IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled')),
  CONSTRAINT order_status_history_to_status_check
    CHECK (to_status IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled')),
  CONSTRAINT order_status_history_status_changes
    CHECK (from_status <> to_status),
  -- 3 to 500 characters; no leading or trailing whitespace of any kind
  -- ([[:space:]]: space, tab, newline, carriage return, vertical tab, form
  -- feed), and not whitespace only. Whitespace inside the text is allowed.
  CONSTRAINT order_status_history_reason_length
    CHECK (
      reason IS NULL
      OR (
        pg_catalog.char_length(reason) BETWEEN 3 AND 500
        AND reason !~ '^[[:space:]]'
        AND reason !~ '[[:space:]]$'
        AND reason ~ '[^[:space:]]'
      )
    ),
  CONSTRAINT order_status_history_reason_required
    CHECK (
      (to_status <> 'cancelled' AND change_type <> 'correction')
      OR reason IS NOT NULL
    )
);

CREATE INDEX order_status_history_order_changed_idx
  ON public.order_status_history (order_id, changed_at);
CREATE INDEX order_status_history_changed_by_idx
  ON public.order_status_history (changed_by, changed_at DESC);

-- ---------------------------------------------------------------------------
-- C. Admin audit log (no customer data: details keys are restricted).
-- ---------------------------------------------------------------------------
CREATE TABLE public.admin_audit_log (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  -- Snapshot of auth.uid(); deliberately no foreign key.
  actor_id uuid NOT NULL,
  action text NOT NULL,
  target_table text NOT NULL,
  target_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT admin_audit_log_action_check
    CHECK (action IN ('order_status_updated')),
  CONSTRAINT admin_audit_log_target_table_check
    CHECK (target_table IN ('orders')),
  CONSTRAINT admin_audit_log_details_object
    CHECK (pg_catalog.jsonb_typeof(details) = 'object'),
  CONSTRAINT admin_audit_log_details_size
    CHECK (pg_catalog.octet_length(details::text) <= 2048),
  -- Only these keys: never names, phone numbers, addresses, tokens or reason text.
  CONSTRAINT admin_audit_log_details_keys
    CHECK (
      (details - ARRAY['from_status', 'to_status', 'history_id', 'change_type', 'reason_provided']::text[])
        = '{}'::jsonb
    )
);

CREATE INDEX admin_audit_log_actor_created_idx
  ON public.admin_audit_log (actor_id, created_at DESC);
CREATE INDEX admin_audit_log_action_created_idx
  ON public.admin_audit_log (action, created_at DESC);
CREATE INDEX admin_audit_log_target_created_idx
  ON public.admin_audit_log (target_table, target_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- D. Append-only protection for both audit tables.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.reject_audit_modification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  RAISE EXCEPTION '% on %.% is not allowed: audit records are append-only',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$function$;

ALTER FUNCTION public.reject_audit_modification() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reject_audit_modification()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER order_status_history_append_only
  BEFORE UPDATE OR DELETE ON public.order_status_history
  FOR EACH ROW EXECUTE FUNCTION public.reject_audit_modification();
CREATE TRIGGER order_status_history_no_truncate
  BEFORE TRUNCATE ON public.order_status_history
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_audit_modification();
CREATE TRIGGER admin_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.admin_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.reject_audit_modification();
CREATE TRIGGER admin_audit_log_no_truncate
  BEFORE TRUNCATE ON public.admin_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_audit_modification();

-- ---------------------------------------------------------------------------
-- E. Read-only access: admins may SELECT; nobody else gets anything.
-- ---------------------------------------------------------------------------
ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY order_status_history_select_admin
  ON public.order_status_history
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT public.is_admin()));

CREATE POLICY admin_audit_log_select_admin
  ON public.admin_audit_log
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING ((SELECT public.is_admin()));

-- Explicit: never rely on default privileges or on an earlier hardening run.
REVOKE ALL PRIVILEGES ON TABLE
  public.order_status_history,
  public.admin_audit_log
FROM PUBLIC, anon, authenticated, service_role;

DO $column_revokes$
DECLARE
  v_table_name text;
  v_columns text;
BEGIN
  FOREACH v_table_name IN ARRAY ARRAY['order_status_history', 'admin_audit_log']
  LOOP
    SELECT pg_catalog.string_agg(pg_catalog.format('%I', a.attname), ', ' ORDER BY a.attnum)
    INTO v_columns
    FROM pg_catalog.pg_attribute AS a
    WHERE a.attrelid = pg_catalog.to_regclass('public.' || v_table_name)
      AND a.attnum > 0
      AND NOT a.attisdropped;

    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES (%s) ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role',
      v_columns,
      v_table_name
    );
  END LOOP;
END;
$column_revokes$;

GRANT SELECT ON TABLE
  public.order_status_history,
  public.admin_audit_log
TO authenticated;

-- ---------------------------------------------------------------------------
-- F. Order status guard: order_status changes only through the M2 function.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.guard_order_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
BEGIN
  -- The trigger's WHEN clause already limits it to real status changes;
  -- repeat the test so the function is safe on its own.
  IF NEW.order_status IS NOT DISTINCT FROM OLD.order_status THEN
    RETURN NEW;
  END IF;

  -- The approved function marks the one order it is changing, in this
  -- transaction only (see the header of this migration).
  IF pg_catalog.current_setting('pop.admin_status_change', true)
     IS DISTINCT FROM OLD.id::text THEN
    RAISE EXCEPTION 'Order status can only be changed through the approved administrator function'
      USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(public.is_admin(), false) THEN
    RAISE EXCEPTION 'Administrator access required to change order status'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.guard_order_status_change() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.guard_order_status_change()
  FROM PUBLIC, anon, authenticated, service_role;

-- Fires only for UPDATEs that actually change order_status; INSERTs
-- (guest checkout) and updates of other columns are unaffected.
CREATE TRIGGER orders_status_change_guard
  BEFORE UPDATE OF order_status ON public.orders
  FOR EACH ROW
  WHEN (OLD.order_status IS DISTINCT FROM NEW.order_status)
  EXECUTE FUNCTION public.guard_order_status_change();

-- ---------------------------------------------------------------------------
-- G. Verification: raise if any expectation fails (rolls everything back).
-- ---------------------------------------------------------------------------
DO $verification$
DECLARE
  v_table_name text;
  v_table regclass;
  v_role name;
  v_privilege text;
  v_privileges text[] := ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  v_function regprocedure;
  v_trigger record;
  v_before pg_temp.m1_existing_objects%ROWTYPE;
  v_after pg_temp.m1_existing_objects%ROWTYPE;
  v_expected record;
  v_probe record;
  v_actual text;
  v_actual_list text[];
  v_state text;
  v_constraint text;
  -- The reviewed exposed-schema list (same as in the preconditions, where
  -- the operator confirmation and any stored setting must equal it).
  v_exposed_schemas text[] := ARRAY['graphql_public', 'public'];
BEGIN
  -- Deterministic catalog output: with an empty search_path (transaction-
  -- local), pg_get_indexdef/pg_get_triggerdef schema-qualify every name.
  -- Every statement in this migration is fully qualified, so nothing else
  -- depends on the search_path.
  PERFORM pg_catalog.set_config('search_path', '', true);

  -- MAINTAIN exists from PostgreSQL 17.
  IF pg_catalog.current_setting('server_version_num')::integer >= 170000 THEN
    v_privileges := v_privileges || 'MAINTAIN'::text;
  END IF;

  FOREACH v_table_name IN ARRAY ARRAY['public.order_status_history', 'public.admin_audit_log']
  LOOP
    v_table := pg_catalog.to_regclass(v_table_name);
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'Verification: % was not created', v_table_name;
    END IF;

    -- Ownership and RLS.
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
      WHERE c.oid = v_table
        AND c.relowner = 'postgres'::regrole
        AND c.relrowsecurity
        AND NOT c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'Verification: % must be postgres-owned with RLS enabled and not forced',
        v_table_name;
    END IF;

    -- Exactly one policy: permissive SELECT for authenticated using is_admin().
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> 1
       OR NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = v_table
           AND p.polcmd = 'r'
           AND p.polpermissive
           AND p.polroles = ARRAY['authenticated'::regrole]::oid[]
           AND p.polwithcheck IS NULL
           AND pg_catalog.strpos(pg_catalog.pg_get_expr(p.polqual, p.polrelid), 'is_admin()') > 0
       ) THEN
      RAISE EXCEPTION 'Verification: % must have exactly one admin SELECT policy and no write policies',
        v_table_name;
    END IF;

    -- PUBLIC has no table privilege; no column-level ACLs exist at all.
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS c
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
      ) AS acl
      WHERE c.oid = v_table AND acl.grantee = 0
    ) THEN
      RAISE EXCEPTION 'Verification: PUBLIC has a privilege on %', v_table_name;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_attribute AS a
      WHERE a.attrelid = v_table
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attacl IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'Verification: % has column-level grants', v_table_name;
    END IF;

    -- authenticated: SELECT only.
    IF NOT pg_catalog.has_table_privilege('authenticated', v_table, 'SELECT') THEN
      RAISE EXCEPTION 'Verification: authenticated lacks SELECT on %', v_table_name;
    END IF;
    FOREACH v_privilege IN ARRAY v_privileges
    LOOP
      IF pg_catalog.has_table_privilege('authenticated', v_table, v_privilege) THEN
        RAISE EXCEPTION 'Verification: authenticated has % on %', v_privilege, v_table_name;
      END IF;
    END LOOP;
    FOREACH v_privilege IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES']
    LOOP
      IF pg_catalog.has_any_column_privilege('authenticated', v_table, v_privilege) THEN
        RAISE EXCEPTION 'Verification: authenticated has column % on %', v_privilege, v_table_name;
      END IF;
    END LOOP;

    -- anon and service_role: nothing at all.
    FOREACH v_role IN ARRAY ARRAY['anon'::name, 'service_role'::name]
    LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'SELECT') THEN
        RAISE EXCEPTION 'Verification: % has SELECT on %', v_role, v_table_name;
      END IF;
      FOREACH v_privilege IN ARRAY v_privileges
      LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'Verification: % has % on %', v_role, v_privilege, v_table_name;
        END IF;
      END LOOP;
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']
      LOOP
        IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'Verification: % has column % on %', v_role, v_privilege, v_table_name;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- History references orders with ON DELETE RESTRICT; neither table
  -- references auth.users or any other table.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = 'public.order_status_history'::regclass
      AND c.contype = 'f'
      AND c.confrelid = 'public.orders'::regclass
      AND c.confdeltype = 'r'
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS c
    WHERE c.contype = 'f'
      AND (
        (c.conrelid = 'public.order_status_history'::regclass AND c.confrelid <> 'public.orders'::regclass)
        OR c.conrelid = 'public.admin_audit_log'::regclass
      )
  ) THEN
    RAISE EXCEPTION 'Verification: unexpected foreign keys on the audit tables';
  END IF;

  -- Exact structure of both tables: column names and order, types,
  -- nullability, defaults (pg_catalog. prefix ignored), no identity or
  -- generated columns; exact CHECK constraint names; primary key; foreign
  -- key details; and the exact set of index definitions.
  FOR v_expected IN
    SELECT *
    FROM (VALUES
      (
        'public.order_status_history'::regclass,
        'id uuid not null gen_random_uuid(), '
        || 'order_id uuid not null -, '
        || 'change_type text not null ''transition''::text, '
        || 'from_status text not null -, '
        || 'to_status text not null -, '
        || 'changed_by uuid not null -, '
        || 'changed_at timestamp with time zone not null now(), '
        || 'reason text null -',
        ARRAY[
          'order_status_history_change_type_check',
          'order_status_history_from_status_check',
          'order_status_history_reason_length',
          'order_status_history_reason_required',
          'order_status_history_status_changes',
          'order_status_history_to_status_check'
        ]::text[],
        1,
        ARRAY[
          'CREATE INDEX order_status_history_changed_by_idx ON public.order_status_history USING btree (changed_by, changed_at DESC)',
          'CREATE INDEX order_status_history_order_changed_idx ON public.order_status_history USING btree (order_id, changed_at)',
          'CREATE UNIQUE INDEX order_status_history_pkey ON public.order_status_history USING btree (id)'
        ]::text[]
      ),
      (
        'public.admin_audit_log'::regclass,
        'id uuid not null gen_random_uuid(), '
        || 'actor_id uuid not null -, '
        || 'action text not null -, '
        || 'target_table text not null -, '
        || 'target_id uuid null -, '
        || 'details jsonb not null ''{}''::jsonb, '
        || 'created_at timestamp with time zone not null now()',
        ARRAY[
          'admin_audit_log_action_check',
          'admin_audit_log_details_keys',
          'admin_audit_log_details_object',
          'admin_audit_log_details_size',
          'admin_audit_log_target_table_check'
        ]::text[],
        0,
        ARRAY[
          'CREATE INDEX admin_audit_log_action_created_idx ON public.admin_audit_log USING btree (action, created_at DESC)',
          'CREATE INDEX admin_audit_log_actor_created_idx ON public.admin_audit_log USING btree (actor_id, created_at DESC)',
          'CREATE INDEX admin_audit_log_target_created_idx ON public.admin_audit_log USING btree (target_table, target_id, created_at DESC)',
          'CREATE UNIQUE INDEX admin_audit_log_pkey ON public.admin_audit_log USING btree (id)'
        ]::text[]
      )
    ) AS expected(table_oid, columns, check_names, foreign_keys, index_defs)
  LOOP
    SELECT pg_catalog.string_agg(
      pg_catalog.format('%s %s %s %s',
        a.attname,
        pg_catalog.format_type(a.atttypid, a.atttypmod),
        CASE WHEN a.attnotnull THEN 'not null' ELSE 'null' END,
        COALESCE(pg_catalog.replace(pg_catalog.pg_get_expr(d.adbin, d.adrelid), 'pg_catalog.', ''), '-'))
      || CASE WHEN a.attidentity <> '' OR a.attgenerated <> '' THEN ' IDENTITY-OR-GENERATED' ELSE '' END,
      ', ' ORDER BY a.attnum)
    INTO v_actual
    FROM pg_catalog.pg_attribute AS a
    LEFT JOIN pg_catalog.pg_attrdef AS d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = v_expected.table_oid
      AND a.attnum > 0
      AND NOT a.attisdropped;
    IF v_actual IS DISTINCT FROM v_expected.columns THEN
      RAISE EXCEPTION 'Verification: % columns differ. Expected [%] found [%]',
        v_expected.table_oid, v_expected.columns, v_actual;
    END IF;

    SELECT pg_catalog.array_agg(c.conname::text ORDER BY c.conname::text COLLATE "C")
    INTO v_actual_list
    FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = v_expected.table_oid
      AND c.contype = 'c'
      AND c.convalidated;
    IF v_actual_list IS DISTINCT FROM v_expected.check_names THEN
      RAISE EXCEPTION 'Verification: % CHECK constraints differ: %', v_expected.table_oid, v_actual_list;
    END IF;

    -- Only primary key, foreign key, CHECK and (PostgreSQL 18+) NOT NULL
    -- constraints; exactly one primary key, on id alone.
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_expected.table_oid
        AND c.contype NOT IN ('p', 'f', 'c', 'n')
    ) OR (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_expected.table_oid AND c.contype = 'p'
    ) <> 1 OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_expected.table_oid
        AND c.contype = 'p'
        AND c.conkey = ARRAY[(
          SELECT a.attnum FROM pg_catalog.pg_attribute AS a
          WHERE a.attrelid = v_expected.table_oid AND a.attname = 'id'
        )]::smallint[]
    ) OR (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = v_expected.table_oid AND c.contype = 'f'
    ) <> v_expected.foreign_keys THEN
      RAISE EXCEPTION 'Verification: % primary key or constraint set differs', v_expected.table_oid;
    END IF;

    SELECT pg_catalog.array_agg(
      pg_catalog.pg_get_indexdef(i.indexrelid)
      ORDER BY pg_catalog.pg_get_indexdef(i.indexrelid) COLLATE "C")
    INTO v_actual_list
    FROM pg_catalog.pg_index AS i
    WHERE i.indrelid = v_expected.table_oid;
    IF v_actual_list IS DISTINCT FROM v_expected.index_defs THEN
      RAISE EXCEPTION 'Verification: % indexes differ: %', v_expected.table_oid, v_actual_list;
    END IF;
  END LOOP;

  -- The one foreign key: order_status_history(order_id) -> orders(id),
  -- ON DELETE RESTRICT, ON UPDATE NO ACTION, MATCH SIMPLE, not deferrable,
  -- validated.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = 'public.order_status_history'::regclass
      AND c.contype = 'f'
      AND c.conkey = ARRAY[(
        SELECT a.attnum FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = 'public.order_status_history'::regclass AND a.attname = 'order_id'
      )]::smallint[]
      AND c.confrelid = 'public.orders'::regclass
      AND c.confkey = ARRAY[(
        SELECT a.attnum FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = 'public.orders'::regclass AND a.attname = 'id'
      )]::smallint[]
      AND c.confdeltype = 'r'
      AND c.confupdtype = 'a'
      AND c.confmatchtype = 's'
      AND NOT c.condeferrable
      AND c.convalidated
  ) THEN
    RAISE EXCEPTION 'Verification: order_status_history.order_id foreign key differs';
  END IF;

  -- Behaviour of every CHECK, NOT NULL and the foreign key, probed with
  -- inserts that are always rolled back (each runs in its own
  -- subtransaction). History probes use a random, non-existent order id:
  -- a row that passes every CHECK must then fail the foreign key (23503).
  -- Audit probes that pass raise the sentinel PM1OK to undo the insert.
  FOR v_probe IN
    SELECT *
    FROM (VALUES
      -- Accepted by every CHECK (then stopped by the foreign key).
      ('history: plain forward transition', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', 'NULL'), '23503', NULL::text[]),
      ('history: 3-character reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'ready', 'completed', '''abc'''), '23503', NULL::text[]),
      ('history: 500-character reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'ready', 'completed', 'pg_catalog.repeat(''x'', 500)'), '23503', NULL::text[]),
      ('history: cancellation with reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'cancelled', '''Customer asked to cancel'''), '23503', NULL::text[]),
      ('history: correction with reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'correction', 'completed', 'ready', '''Marked completed by mistake'''), '23503', NULL::text[]),
      ('history: internal spaces, tab and newline', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'cancelled', '''Customer asked'' || pg_catalog.chr(9) || ''to cancel'' || pg_catalog.chr(10) || ''today'''), '23503', NULL::text[]),
      -- Rejected by exactly one named CHECK.
      ('history: unknown from_status', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'shipped', 'confirmed', 'NULL'), '23514', ARRAY['order_status_history_from_status_check']),
      ('history: unknown to_status', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'shipped', 'NULL'), '23514', ARRAY['order_status_history_to_status_check']),
      ('history: unchanged status', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'pending', 'NULL'), '23514', ARRAY['order_status_history_status_changes']),
      ('history: unknown change_type', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'rollback', 'pending', 'confirmed', 'NULL'), '23514', ARRAY['order_status_history_change_type_check']),
      ('history: 2-character reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', '''ab'''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: 501-character reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', 'pg_catalog.repeat(''x'', 501)'), '23514', ARRAY['order_status_history_reason_length']),
      ('history: reason with surrounding spaces', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', ''' padded '''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: whitespace-only reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', '''     '''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: leading space', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', ''' Customer asked'''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: trailing space', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', '''Customer asked '''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: leading tab', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', 'pg_catalog.chr(9) || ''Customer asked'''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: trailing tab', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', '''Customer asked'' || pg_catalog.chr(9)'), '23514', ARRAY['order_status_history_reason_length']),
      ('history: leading newline', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', 'pg_catalog.chr(10) || ''Customer asked'''), '23514', ARRAY['order_status_history_reason_length']),
      ('history: trailing newline', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', '''Customer asked'' || pg_catalog.chr(10)'), '23514', ARRAY['order_status_history_reason_length']),
      ('history: tab and newline only reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'confirmed', 'pg_catalog.chr(9) || pg_catalog.chr(10) || pg_catalog.chr(13) || pg_catalog.chr(9)'), '23514', ARRAY['order_status_history_reason_length']),
      ('history: cancellation without reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'transition', 'pending', 'cancelled', 'NULL'), '23514', ARRAY['order_status_history_reason_required']),
      ('history: correction without reason', pg_catalog.format(
        'INSERT INTO public.order_status_history (order_id, change_type, from_status, to_status, changed_by, reason) VALUES (pg_catalog.gen_random_uuid(), %L, %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'correction', 'completed', 'ready', 'NULL'), '23514', ARRAY['order_status_history_reason_required']),
      ('history: missing changed_by',
        'INSERT INTO public.order_status_history (order_id, from_status, to_status, changed_by) VALUES (pg_catalog.gen_random_uuid(), ''pending'', ''confirmed'', NULL)',
        '23502', NULL::text[]),
      -- Audit log.
      ('audit: empty details', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders', '''{}''::jsonb'), 'PM1OK', NULL::text[]),
      ('audit: all allowed keys', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders',
        'pg_catalog.jsonb_build_object(''from_status'', ''pending'', ''to_status'', ''confirmed'', ''history_id'', pg_catalog.gen_random_uuid(), ''change_type'', ''transition'', ''reason_provided'', true)'),
        'PM1OK', NULL::text[]),
      ('audit: unknown action', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_deleted', 'orders', '''{}''::jsonb'), '23514', ARRAY['admin_audit_log_action_check']),
      ('audit: unknown target table', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'customers', '''{}''::jsonb'), '23514', ARRAY['admin_audit_log_target_table_check']),
      ('audit: phone number key', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders', 'pg_catalog.jsonb_build_object(''customer_phone'', ''9000000000'')'),
        '23514', ARRAY['admin_audit_log_details_keys']),
      ('audit: reason text key', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders', 'pg_catalog.jsonb_build_object(''reason'', ''Customer asked'')'),
        '23514', ARRAY['admin_audit_log_details_keys']),
      ('audit: details over 2048 bytes', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders', 'pg_catalog.jsonb_build_object(''from_status'', pg_catalog.repeat(''x'', 3000))'),
        '23514', ARRAY['admin_audit_log_details_size']),
      ('audit: details not an object', pg_catalog.format(
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table, target_id, details) VALUES (pg_catalog.gen_random_uuid(), %L, %L, pg_catalog.gen_random_uuid(), %s)',
        'order_status_updated', 'orders', '''[]''::jsonb'),
        '23514', ARRAY['admin_audit_log_details_object', 'admin_audit_log_details_keys']),
      ('audit: missing actor',
        'INSERT INTO public.admin_audit_log (actor_id, action, target_table) VALUES (NULL, ''order_status_updated'', ''orders'')',
        '23502', NULL::text[])
    ) AS probes(label, statement, expected_state, expected_constraints)
  LOOP
    v_state := NULL;
    v_constraint := NULL;
    BEGIN
      EXECUTE v_probe.statement;
      RAISE EXCEPTION 'probe inserted a row' USING ERRCODE = 'PM1OK';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
    END;
    IF v_state IS DISTINCT FROM v_probe.expected_state
       OR (
         v_probe.expected_constraints IS NOT NULL
         AND NOT (COALESCE(v_constraint, '') = ANY (v_probe.expected_constraints))
       ) THEN
      RAISE EXCEPTION 'Verification: probe "%" expected % % but got % %',
        v_probe.label, v_probe.expected_state, COALESCE(v_probe.expected_constraints::text, ''),
        v_state, COALESCE(v_constraint, '');
    END IF;
  END LOOP;

  -- Trigger functions: postgres-owned, invoker rights, empty search_path,
  -- no EXECUTE for PUBLIC or any application role.
  FOREACH v_function IN ARRAY ARRAY[
    'public.reject_audit_modification()'::regprocedure,
    'public.guard_order_status_change()'::regprocedure
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
      WHERE p.oid = v_function
        AND p.proowner = 'postgres'::regrole
        AND NOT p.prosecdef
        AND p.prorettype = 'trigger'::regtype
        AND EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
          WHERE pg_catalog.split_part(setting.config_item, '=', 1) = 'search_path'
            AND pg_catalog.btrim(
              pg_catalog.substr(setting.config_item, pg_catalog.length('search_path=') + 1),
              '"'
            ) = ''
        )
    ) THEN
      RAISE EXCEPTION 'Verification: % owner, security or search_path is wrong', v_function;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS p
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
      ) AS acl
      WHERE p.oid = v_function AND acl.grantee = 0
    ) OR pg_catalog.has_function_privilege('anon', v_function, 'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated', v_function, 'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'Verification: % is executable by PUBLIC or an application role', v_function;
    END IF;
  END LOOP;

  -- Triggers exist, are enabled and have the intended timing and events.
  -- tgtype bits: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16, TRUNCATE=32.
  FOR v_trigger IN
    SELECT *
    FROM (VALUES
      ('public.order_status_history'::regclass, 'order_status_history_append_only'::name, 27, 'public.reject_audit_modification()'::regprocedure),
      ('public.order_status_history'::regclass, 'order_status_history_no_truncate'::name, 34, 'public.reject_audit_modification()'::regprocedure),
      ('public.admin_audit_log'::regclass, 'admin_audit_log_append_only'::name, 27, 'public.reject_audit_modification()'::regprocedure),
      ('public.admin_audit_log'::regclass, 'admin_audit_log_no_truncate'::name, 34, 'public.reject_audit_modification()'::regprocedure),
      ('public.orders'::regclass, 'orders_status_change_guard'::name, 19, 'public.guard_order_status_change()'::regprocedure)
    ) AS expected(table_oid, trigger_name, trigger_type, function_oid)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS t
      WHERE t.tgrelid = v_trigger.table_oid
        AND t.tgname = v_trigger.trigger_name
        AND t.tgtype = v_trigger.trigger_type
        AND t.tgfoid = v_trigger.function_oid
        AND t.tgenabled = 'O'
        AND NOT t.tgisinternal
    ) THEN
      RAISE EXCEPTION 'Verification: trigger % is missing, disabled or wrong', v_trigger.trigger_name;
    END IF;
  END LOOP;

  -- The guard fires only on order_status, and only when it really changes.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger AS t
    WHERE t.tgrelid = 'public.orders'::regclass
      AND t.tgname = 'orders_status_change_guard'
      AND t.tgqual IS NOT NULL
      -- tgattr is an int2vector (lower bound 0), so compare length and text,
      -- never the array directly (array equality also compares bounds).
      AND pg_catalog.array_length(t.tgattr::smallint[], 1) = 1
      AND pg_catalog.array_to_string(t.tgattr::smallint[], ',') = (
        SELECT a.attnum::text FROM pg_catalog.pg_attribute AS a
        WHERE a.attrelid = 'public.orders'::regclass AND a.attname = 'order_status'
      )
  ) THEN
    RAISE EXCEPTION 'Verification: orders_status_change_guard is not limited to order_status changes';
  END IF;

  -- Exact guard definition, compared case-insensitively with parentheses
  -- and repeated whitespace removed (search_path is empty, so names are
  -- schema-qualified): BEFORE, UPDATE OF order_status only, FOR EACH ROW,
  -- the precise WHEN condition and the intended function, with no arguments.
  SELECT pg_catalog.regexp_replace(
    pg_catalog.lower(pg_catalog.regexp_replace(pg_catalog.pg_get_triggerdef(t.oid), '[()]', '', 'g')),
    '\s+', ' ', 'g')
  INTO v_actual
  FROM pg_catalog.pg_trigger AS t
  WHERE t.tgrelid = 'public.orders'::regclass
    AND t.tgname = 'orders_status_change_guard'
    AND t.tgenabled = 'O'
    AND t.tgnargs = 0
    AND NOT t.tgdeferrable;
  IF v_actual IS DISTINCT FROM
     'create trigger orders_status_change_guard before update of order_status on public.orders '
     || 'for each row when old.order_status is distinct from new.order_status '
     || 'execute function public.guard_order_status_change' THEN
    RAISE EXCEPTION 'Verification: orders_status_change_guard definition differs: %', v_actual;
  END IF;

  -- Each trigger function is attached exactly where intended and nowhere else.
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
    WHERE t.tgfoid = 'public.guard_order_status_change()'::regprocedure
  ) <> 1 OR (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
    WHERE t.tgfoid = 'public.reject_audit_modification()'::regprocedure
  ) <> 4 THEN
    RAISE EXCEPTION 'Verification: a trigger function is attached to unexpected triggers';
  END IF;

  -- Status-change marker exposure: best-effort STATIC scans of function
  -- source text. They fail on the suspicious patterns they can see, but a
  -- clean result is NOT proof that the marker cannot be set or the trigger
  -- bypassed: SQL assembled at run time, indirect calls, C-language and
  -- other opaque functions, and extension code are invisible to them. The
  -- manual review in the migration header (check 2) remains mandatory.
  -- (a) In every schema: fail if a function other than the guard mentions
  --     the marker (case-insensitive, "admin_status_change"), contains a SET
  --     of a pop.* setting, or carries a pop.* setting in its configuration.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
    WHERE p.oid <> 'public.guard_order_status_change()'::regprocedure
      AND (
        pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'admin_status_change') > 0
        OR p.prosrc ~* 'set\s+(local\s+|session\s+)?"?pop\.'
        OR EXISTS (
          SELECT 1 FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
          WHERE pg_catalog.lower(setting.config_item) LIKE 'pop.%'
        )
      )
  ) THEN
    RAISE EXCEPTION 'Verification: static scan found a function other than the guard that mentions or sets the status-change marker; review it before adding the status guard';
  END IF;

  -- (b) In API-exposed schemas: fail if any function's source mentions
  --     set_config at all (this also catches some marker names assembled
  --     at run time, but not calls made indirectly or by opaque code).
  --     The exposed schemas are the reviewed list in v_exposed_schemas;
  --     the preconditions already required the operator confirmation, and
  --     every pgrst.db_schemas / pgrst.db_schema setting stored in any of
  --     the four scopes, to equal that list.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = ANY (v_exposed_schemas)
      AND p.oid <> 'public.guard_order_status_change()'::regprocedure
      AND pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'set_config') > 0
  ) THEN
    RAISE EXCEPTION 'Verification: static scan found a function in an API-exposed schema whose source mentions set_config; review it before adding the status guard';
  END IF;

  -- Application roles still cannot UPDATE orders (also checked before any change).
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::name[]
  LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_roles AS r
      WHERE pg_catalog.pg_has_role(v_role, r.oid, 'MEMBER')
        AND (
          pg_catalog.has_table_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
          OR pg_catalog.has_any_column_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
        )
    ) THEN
      RAISE EXCEPTION 'Verification: % can UPDATE public.orders', v_role;
    END IF;
  END LOOP;

  -- Existing objects are exactly as before, apart from the one new trigger.
  SELECT * INTO v_before FROM pg_temp.m1_existing_objects;
  SELECT
    (
      SELECT pg_catalog.string_agg(
        pg_catalog.format('%s:%s:%s:%s:%s',
          a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
          a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')),
        '|' ORDER BY a.attnum)
      FROM pg_catalog.pg_attribute AS a
      LEFT JOIN pg_catalog.pg_attrdef AS d
        ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.orders'::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    ),
    (
      SELECT pg_catalog.string_agg(
        c.conname || '=' || pg_catalog.pg_get_constraintdef(c.oid), '|' ORDER BY c.conname)
      FROM pg_catalog.pg_constraint AS c
      WHERE c.conrelid = 'public.orders'::regclass
    ),
    (
      SELECT COALESCE(c.relacl::text, '') || '|' || c.relrowsecurity || '|' || c.relforcerowsecurity
      FROM pg_catalog.pg_class AS c
      WHERE c.oid = 'public.orders'::regclass
    ),
    (
      SELECT COALESCE(pg_catalog.string_agg(
        p.polname || ':' || p.polcmd::text || ':' || p.polroles::text || ':' ||
        COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ':' ||
        COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''),
        '|' ORDER BY p.polname), '')
      FROM pg_catalog.pg_policy AS p
      WHERE p.polrelid = 'public.orders'::regclass
    ),
    (
      SELECT COALESCE(pg_catalog.string_agg(t.tgname, '|' ORDER BY t.tgname), '')
      FROM pg_catalog.pg_trigger AS t
      WHERE t.tgrelid = 'public.orders'::regclass
        AND NOT t.tgisinternal
        AND t.tgname <> 'orders_status_change_guard'
    ),
    (
      SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
        p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, '')
      FROM pg_catalog.pg_proc AS p
      WHERE p.oid = pg_catalog.to_regprocedure(
        'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)')
    ),
    (
      SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
        p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, '')
      FROM pg_catalog.pg_proc AS p
      WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
    )
  INTO v_after;

  IF v_after.orders_columns IS DISTINCT FROM v_before.orders_columns THEN
    RAISE EXCEPTION 'Verification: public.orders columns changed';
  END IF;
  IF v_after.orders_constraints IS DISTINCT FROM v_before.orders_constraints THEN
    RAISE EXCEPTION 'Verification: public.orders constraints changed';
  END IF;
  IF v_after.orders_acl_and_rls IS DISTINCT FROM v_before.orders_acl_and_rls THEN
    RAISE EXCEPTION 'Verification: public.orders grants or RLS settings changed';
  END IF;
  IF v_after.orders_policies IS DISTINCT FROM v_before.orders_policies THEN
    RAISE EXCEPTION 'Verification: public.orders policies changed';
  END IF;
  IF v_after.orders_triggers IS DISTINCT FROM v_before.orders_triggers THEN
    RAISE EXCEPTION 'Verification: other public.orders triggers changed';
  END IF;
  IF v_after.create_guest_order_state IS DISTINCT FROM v_before.create_guest_order_state THEN
    RAISE EXCEPTION 'Verification: public.create_guest_order() definition, owner or grants changed';
  END IF;
  IF v_after.is_admin_state IS DISTINCT FROM v_before.is_admin_state THEN
    RAISE EXCEPTION 'Verification: public.is_admin() definition, owner or grants changed';
  END IF;

  -- No history or audit rows were created by this migration.
  IF EXISTS (SELECT 1 FROM public.order_status_history)
     OR EXISTS (SELECT 1 FROM public.admin_audit_log) THEN
    RAISE EXCEPTION 'Verification: the migration must not create audit records';
  END IF;

  -- Clear the operator confirmation. These are session settings: after
  -- COMMIT they stay empty for the rest of the session, so a rerun needs a
  -- new confirmation; if anything fails, the rollback restores them.
  PERFORM pg_catalog.set_config('m1.confirmed_exposed_schemas', '', false);
  PERFORM pg_catalog.set_config('m1.confirmed_at', '', false);
END;
$verification$;

COMMIT;
