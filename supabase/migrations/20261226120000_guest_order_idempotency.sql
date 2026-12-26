-- M3: idempotent guest-order creation.
--
-- Adds public.guest_order_requests (one claim per client request id) and
-- public.create_guest_order_idempotent(), which wraps the UNCHANGED
-- public.create_guest_order(). A retried checkout request carrying the same
-- request id returns the order created the first time instead of creating a
-- second one. It changes no existing table, policy, grant, trigger or
-- function.
--
-- Contract (one call = one transaction; any error rolls everything back):
--   public.create_guest_order_idempotent(p_client_request_id uuid,
--     p_request_fingerprint text, <the nine create_guest_order arguments>)
--   RETURNS TABLE (order_id, order_number, subtotal_paise, total_paise,
--                  order_status, payment_method, payment_status,
--                  replayed, request_matches)
--   1. p_client_request_id must not be NULL; p_request_fingerprint must be a
--      lowercase SHA-256 hex digest (64 characters). Otherwise 22023.
--   2. A transaction-level advisory lock on the request id serialises calls
--      that carry the same id (lock_timeout 5s -> 55P03).
--   3. The claim is looked up only after the lock is held. If it exists, the
--      original order is returned as it is NOW (current status and payment
--      state) with replayed = true; request_matches says whether the stored
--      fingerprint equals the supplied one. Nothing is written.
--   4. Otherwise public.create_guest_order() is called with the nine
--      arguments exactly as given (all validation and pricing stay there),
--      the claim row is inserted in the same transaction, and the new order
--      is returned with replayed = false, request_matches = true.
--   5. The request_id primary key is the backstop: if two transactions ever
--      passed the lock at once, the second claim insert fails with 23505 and
--      its order is rolled back with it.
--
-- Why order_id has no foreign key: a foreign key to public.orders would add
-- two internal RI triggers to public.orders and change the verified orders
-- state (postflight J08). Uniqueness still guarantees one claim per order.
--
-- Errors (SQLSTATE -> HTTP status in api/orders.js):
--   22023 -> 400  invalid request id, fingerprint or order data
--   55P03 -> 503  another call with the same request id held the lock > 5s
--   23505 -> 503  the primary-key backstop fired (concurrent duplicate)
--   anything else -> 500
--
-- MANDATORY MANUAL CHECKS BEFORE RUNNING:
--   1. M1 and M2 are applied and the M1/M2 postflight (86 checks) passed.
--   2. Run against the intended project (STAGING first), as postgres:
--        psql "<direct host, port 5432>" -X -v ON_ERROR_STOP=1 \
--          -f supabase/migrations/20261226120000_guest_order_idempotency.sql
--      Never use -1 / --single-transaction or the transaction-mode pooler:
--      this file's own BEGIN/COMMIT is the transaction.

BEGIN;

-- Never queue behind live traffic for long. Transaction-local.
SET LOCAL lock_timeout = '5s';

-- Empty search_path for the whole transaction, so catalog definitions are
-- deparsed fully qualified and compare equal with the postflight values.
SET LOCAL search_path = '';

-- ---------------------------------------------------------------------------
-- A. Preconditions: fail before changing anything if the database differs.
-- ---------------------------------------------------------------------------
DO $preconditions$
DECLARE
  v_role name;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Run this migration as postgres (current role: %)', current_user;
  END IF;

  IF pg_catalog.to_regclass('public.orders') IS NULL
     OR pg_catalog.to_regclass('public.order_items') IS NULL THEN
    RAISE EXCEPTION 'public.orders or public.order_items is missing';
  END IF;
  IF pg_catalog.to_regprocedure(
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'
  ) IS NULL THEN
    RAISE EXCEPTION 'public.create_guest_order() is missing';
  END IF;

  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']::name[]
  LOOP
    IF pg_catalog.to_regrole(v_role) IS NULL THEN
      RAISE EXCEPTION 'Expected role % is missing', v_role;
    END IF;
  END LOOP;

  -- J01: public.orders columns, exactly as the M1/M2 postflight computes it.
  IF (
    SELECT pg_catalog.md5(pg_catalog.string_agg(
      pg_catalog.format('%s:%s:%s:%s:%s',
        a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
        a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')),
      '|' ORDER BY a.attnum))
    FROM pg_catalog.pg_attribute AS a
    LEFT JOIN pg_catalog.pg_attrdef AS d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.orders'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  ) IS DISTINCT FROM '100344288df93d8f901fc6985df24325' THEN
    RAISE EXCEPTION 'J01: public.orders columns differ from the verified state';
  END IF;

  -- J02: public.orders constraints.
  IF (
    SELECT pg_catalog.md5(pg_catalog.string_agg(
      c.conname || '=' || pg_catalog.pg_get_constraintdef(c.oid), '|' ORDER BY c.conname))
    FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = 'public.orders'::regclass
  ) IS DISTINCT FROM '28d941e672999b4c90f90246fa058efa' THEN
    RAISE EXCEPTION 'J02: public.orders constraints differ from the verified state';
  END IF;

  -- J06: create_guest_order definition, owner and ACL.
  IF (
    SELECT pg_catalog.md5(
      pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
      p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, ''))
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(
      'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)')
  ) IS DISTINCT FROM '2ebf4d5c3c25f8093a895a053a050b81' THEN
    RAISE EXCEPTION 'J06: create_guest_order definition, owner or grants differ from the verified state';
  END IF;

  -- Migration state: M1 tables and the committed M2 function are present.
  IF pg_catalog.to_regclass('public.order_status_history') IS NULL
     OR pg_catalog.to_regclass('public.admin_audit_log') IS NULL THEN
    RAISE EXCEPTION 'M1 is not applied: order_status_history or admin_audit_log is missing';
  END IF;
  IF (
    SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), ''))
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure('public.admin_update_order_status(uuid,text,text,text)')
  ) IS DISTINCT FROM '554ac71d6b77cc5e4b63bbbb2300b42d' THEN
    RAISE EXCEPTION 'M2 is not applied: admin_update_order_status is missing or differs from the committed M2';
  END IF;

  -- Nothing this migration creates may already exist.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS c
    WHERE c.relname = 'guest_order_requests'
  ) THEN
    RAISE EXCEPTION 'A relation named guest_order_requests already exists';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    WHERE p.proname = 'create_guest_order_idempotent'
  ) THEN
    RAISE EXCEPTION 'A function named create_guest_order_idempotent already exists';
  END IF;
END;
$preconditions$;

-- Snapshot of existing objects; the verification block proves they are unchanged.
CREATE TEMPORARY TABLE m3_existing_objects ON COMMIT DROP AS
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
    SELECT COALESCE(pg_catalog.string_agg(
      t.tgname || '=' || t.tgisinternal::text || ':' || t.tgenabled::text || ':' || t.tgfoid::regprocedure::text,
      '|' ORDER BY t.tgname), '')
    FROM pg_catalog.pg_trigger AS t
    WHERE t.tgrelid = 'public.orders'::regclass
  ) AS orders_triggers,
  (
    SELECT pg_catalog.string_agg(
      pg_catalog.format('%s:%s:%s:%s:%s',
        a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
        a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')),
      '|' ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute AS a
    LEFT JOIN pg_catalog.pg_attrdef AS d
      ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.order_items'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  ) AS order_items_columns,
  (
    SELECT pg_catalog.string_agg(
      p.oid::regprocedure::text || '=' || pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
      p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, ''),
      '#' ORDER BY p.oid::regprocedure::text)
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid IN (
      pg_catalog.to_regprocedure('public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'),
      pg_catalog.to_regprocedure('public.is_admin()'),
      pg_catalog.to_regprocedure('public.guard_order_status_change()'),
      pg_catalog.to_regprocedure('public.reject_audit_modification()'),
      pg_catalog.to_regprocedure('public.admin_update_order_status(uuid,text,text,text)')
    )
  ) AS existing_functions,
  (SELECT pg_catalog.count(*) FROM public.orders) AS orders_rows,
  (SELECT pg_catalog.count(*) FROM public.order_items) AS order_items_rows;

-- ---------------------------------------------------------------------------
-- B. The request-claim table.
-- ---------------------------------------------------------------------------
CREATE TABLE public.guest_order_requests (
  request_id uuid PRIMARY KEY,
  order_id uuid NOT NULL,
  request_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT guest_order_requests_order_id_key UNIQUE (order_id),
  CONSTRAINT guest_order_requests_fingerprint_format
    CHECK (request_fingerprint ~ '^[0-9a-f]{64}$')
);

ALTER TABLE public.guest_order_requests OWNER TO postgres;
ALTER TABLE public.guest_order_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.guest_order_requests FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.guest_order_requests IS
  'One claim per guest checkout request id (M3). Written only by public.create_guest_order_idempotent(). order_id deliberately has no foreign key.';

-- ---------------------------------------------------------------------------
-- C. The idempotent wrapper.
-- ---------------------------------------------------------------------------
-- Every column reference inside the body is table-qualified: the RETURNS
-- TABLE names (order_id, order_number, ...) are also PL/pgSQL variables, and
-- an unqualified column of the same name would be ambiguous.
CREATE FUNCTION public.create_guest_order_idempotent(
  p_client_request_id uuid,
  p_request_fingerprint text,
  p_customer_name text,
  p_customer_phone text,
  p_fulfillment_type text,
  p_delivery_address text,
  p_payment_method text,
  p_payment_status text,
  p_preferred_time text,
  p_customer_notes text,
  p_items jsonb
)
RETURNS TABLE (
  order_id uuid,
  order_number bigint,
  subtotal_paise bigint,
  total_paise bigint,
  order_status text,
  payment_method text,
  payment_status text,
  replayed boolean,
  request_matches boolean
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $function$
DECLARE
  v_claim_order_id uuid;
  v_claim_fingerprint text;
  v_new_order_id uuid;
BEGIN
  -- 1. Inputs.
  IF p_client_request_id IS NULL THEN
    RAISE EXCEPTION 'A client request id is required' USING ERRCODE = '22023';
  END IF;
  IF p_request_fingerprint IS NULL
     OR p_request_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'The request fingerprint must be a lowercase SHA-256 hex digest'
      USING ERRCODE = '22023';
  END IF;

  -- 2. Serialise calls that carry the same request id.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    1347375155,
    pg_catalog.hashtext(p_client_request_id::text)
  );

  -- 3. Existing claim: return the original order as it is now.
  SELECT r.order_id, r.request_fingerprint
    INTO v_claim_order_id, v_claim_fingerprint
    FROM public.guest_order_requests AS r
   WHERE r.request_id = p_client_request_id;

  IF FOUND THEN
    RETURN QUERY
    SELECT o.id, o.order_number, o.subtotal_paise, o.total_paise,
           o.order_status, o.payment_method, o.payment_status,
           true, v_claim_fingerprint = p_request_fingerprint
      FROM public.orders AS o
     WHERE o.id = v_claim_order_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The order recorded for this request no longer exists'
        USING ERRCODE = 'P0002';
    END IF;
    RETURN;
  END IF;

  -- 4. New request: the unchanged guest-order function validates, prices and
  --    inserts the order and its items.
  SELECT g.order_id
    INTO v_new_order_id
    FROM public.create_guest_order(
      p_customer_name,
      p_customer_phone,
      p_fulfillment_type,
      p_delivery_address,
      p_payment_method,
      p_payment_status,
      p_preferred_time,
      p_customer_notes,
      p_items
    ) AS g;

  IF v_new_order_id IS NULL THEN
    RAISE EXCEPTION 'The guest order was not created' USING ERRCODE = 'P0002';
  END IF;

  -- 5. The claim, in the same transaction as the order.
  INSERT INTO public.guest_order_requests AS r
    (request_id, order_id, request_fingerprint)
  VALUES
    (p_client_request_id, v_new_order_id, p_request_fingerprint);

  -- 6. Result: the stored order row.
  RETURN QUERY
  SELECT o.id, o.order_number, o.subtotal_paise, o.total_paise,
         o.order_status, o.payment_method, o.payment_status,
         false, true
    FROM public.orders AS o
   WHERE o.id = v_new_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The guest order was not created' USING ERRCODE = 'P0002';
  END IF;
  RETURN;
END;
$function$;

ALTER FUNCTION public.create_guest_order_idempotent(uuid, text, text, text, text, text, text, text, text, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_guest_order_idempotent(uuid, text, text, text, text, text, text, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_guest_order_idempotent(uuid, text, text, text, text, text, text, text, text, text, jsonb)
  TO service_role;

-- ---------------------------------------------------------------------------
-- D. Verification: raise if any expectation fails (rolls everything back).
-- ---------------------------------------------------------------------------
DO $verification$
DECLARE
  v_table regclass;
  v_function regprocedure;
  v_before pg_temp.m3_existing_objects%ROWTYPE;
  v_after pg_temp.m3_existing_objects%ROWTYPE;
  v_state text;
BEGIN
  v_table := pg_catalog.to_regclass('public.guest_order_requests');
  v_function := pg_catalog.to_regprocedure(
    'public.create_guest_order_idempotent(uuid,text,text,text,text,text,text,text,text,text,jsonb)');
  IF v_table IS NULL THEN
    RAISE EXCEPTION 'Verification: public.guest_order_requests was not created';
  END IF;
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Verification: public.create_guest_order_idempotent was not created';
  END IF;

  -- Table: plain, permanent, postgres-owned, RLS on (not forced), no policies.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c
    WHERE c.oid = v_table
      AND c.relkind = 'r'
      AND c.relpersistence = 'p'
      AND c.relowner = 'postgres'::regrole
      AND c.relrowsecurity
      AND NOT c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'Verification: guest_order_requests kind, owner or RLS differs';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> 0 THEN
    RAISE EXCEPTION 'Verification: guest_order_requests must have no policies';
  END IF;

  -- Columns, constraints (primary key, unique order_id, fingerprint check;
  -- no foreign key) and no triggers.
  IF (
    SELECT pg_catalog.string_agg(
      pg_catalog.format('%s %s %s', a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull),
      ', ' ORDER BY a.attnum)
    FROM pg_catalog.pg_attribute AS a
    WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped
  ) IS DISTINCT FROM
    'request_id uuid t, order_id uuid t, request_fingerprint text t, created_at timestamp with time zone t' THEN
    RAISE EXCEPTION 'Verification: guest_order_requests columns differ';
  END IF;
  IF (
    SELECT pg_catalog.string_agg(c.contype::text || ':' || pg_catalog.pg_get_constraintdef(c.oid), ' | ' ORDER BY c.contype, c.conname)
    FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = v_table
  ) IS DISTINCT FROM
    'c:CHECK ((request_fingerprint ~ ''^[0-9a-f]{64}$''::text)) | p:PRIMARY KEY (request_id) | u:UNIQUE (order_id)' THEN
    RAISE EXCEPTION 'Verification: guest_order_requests constraints differ';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = v_table) THEN
    RAISE EXCEPTION 'Verification: guest_order_requests must have no triggers';
  END IF;

  -- Table privileges: none for PUBLIC or the application roles (directly,
  -- through membership or per column); no grantee besides the owner.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class AS c
    CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))) AS acl
    WHERE c.oid = v_table AND acl.grantee <> c.relowner
  ) THEN
    RAISE EXCEPTION 'Verification: guest_order_requests has a grant to a role other than its owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute AS a
    WHERE a.attrelid = v_table AND a.attacl IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Verification: guest_order_requests has column privileges';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role']::name[]) AS v(role_name)
    CROSS JOIN pg_catalog.unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS pr(privilege)
    WHERE pg_catalog.has_table_privilege(v.role_name, v_table, pr.privilege)
  ) THEN
    RAISE EXCEPTION 'Verification: an application role has a privilege on guest_order_requests';
  END IF;

  -- Function: one signature, exact arguments and result, every
  -- security-relevant property.
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
    WHERE p.proname = 'create_guest_order_idempotent'
  ) <> 1 THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent must have exactly one signature';
  END IF;
  IF pg_catalog.pg_get_function_identity_arguments(v_function)
       IS DISTINCT FROM 'p_client_request_id uuid, p_request_fingerprint text, p_customer_name text, p_customer_phone text, p_fulfillment_type text, p_delivery_address text, p_payment_method text, p_payment_status text, p_preferred_time text, p_customer_notes text, p_items jsonb'
     OR pg_catalog.pg_get_function_result(v_function)
       IS DISTINCT FROM 'TABLE(order_id uuid, order_number bigint, subtotal_paise bigint, total_paise bigint, order_status text, payment_method text, payment_status text, replayed boolean, request_matches boolean)' THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent signature differs: (%) -> %',
      pg_catalog.pg_get_function_identity_arguments(v_function), pg_catalog.pg_get_function_result(v_function);
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
    WHERE p.oid = v_function
      AND p.pronamespace = 'public'::regnamespace
      AND p.proowner = 'postgres'::regrole
      AND p.prokind = 'f'
      AND p.prosecdef
      AND l.lanname = 'plpgsql'
      AND p.provolatile = 'v'
      AND NOT p.proisstrict
      AND NOT p.proleakproof
      AND p.proretset
      AND p.pronargs = 11
      AND p.pronargdefaults = 0
      AND (
        SELECT pg_catalog.array_agg(setting.config_item ORDER BY setting.config_item COLLATE "C")
        FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
      ) = ARRAY['lock_timeout=5s', 'search_path=""']::text[]
  ) THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent owner, security, language, volatility or settings differ';
  END IF;

  -- The exact reviewed body (md5 of the text between the $function$
  -- delimiters in this file, carriage returns removed).
  IF (
    SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), ''))
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = v_function
  ) IS DISTINCT FROM '4aa0dc4f7a229cf7c65cf9ef911ea383' THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent body differs from the reviewed migration';
  END IF;

  -- EXECUTE: service_role only. No PUBLIC, anon or authenticated; no other
  -- grantee besides the owner.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    WHERE p.oid = v_function
      AND acl.grantee <> p.proowner
      AND NOT (acl.grantee = 'service_role'::regrole AND acl.privilege_type = 'EXECUTE' AND NOT acl.is_grantable)
  ) THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent has an unexpected grant';
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification: service_role cannot execute create_guest_order_idempotent';
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_function, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification: anon or authenticated can execute create_guest_order_idempotent';
  END IF;

  -- The M1/M2 marker scans (postflight M01-M03) still hold: the new function
  -- neither mentions the marker nor sets any pop.* or other setting.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
    WHERE p.oid = v_function
      AND (
        pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'admin_status_change') > 0
        OR pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'set_config') > 0
        OR p.prosrc ~* 'set\s+(local\s+|session\s+)?"?pop\.'
      )
  ) THEN
    RAISE EXCEPTION 'Verification: create_guest_order_idempotent mentions the status-change marker or a setting change';
  END IF;

  -- Behaviour probes, each undone: invalid inputs are refused with 22023
  -- before anything is written, and a request whose order data is invalid
  -- leaves no claim and no order.
  v_state := NULL;
  BEGIN
    PERFORM * FROM public.create_guest_order_idempotent(
      NULL, pg_catalog.repeat('a', 64), 'Probe', '9999999999', 'pickup', NULL,
      'cash_on_pickup', 'cash_due', NULL, NULL, '[{"product_id":"b1","quantity":1,"customisations":{"addons":[]}}]'::jsonb);
    RAISE EXCEPTION 'probe returned' USING ERRCODE = 'PM3OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '22023' THEN
    RAISE EXCEPTION 'Verification: a NULL request id returned SQLSTATE % instead of 22023', v_state;
  END IF;

  v_state := NULL;
  BEGIN
    PERFORM * FROM public.create_guest_order_idempotent(
      pg_catalog.gen_random_uuid(), pg_catalog.repeat('A', 64), 'Probe', '9999999999', 'pickup', NULL,
      'cash_on_pickup', 'cash_due', NULL, NULL, '[{"product_id":"b1","quantity":1,"customisations":{"addons":[]}}]'::jsonb);
    RAISE EXCEPTION 'probe returned' USING ERRCODE = 'PM3OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '22023' THEN
    RAISE EXCEPTION 'Verification: an invalid fingerprint returned SQLSTATE % instead of 22023', v_state;
  END IF;

  v_state := NULL;
  BEGIN
    PERFORM * FROM public.create_guest_order_idempotent(
      pg_catalog.gen_random_uuid(), pg_catalog.repeat('a', 64), 'Probe', '9999999999', 'pickup', NULL,
      'cash_on_pickup', 'cash_due', NULL, NULL, '[]'::jsonb);
    RAISE EXCEPTION 'probe returned' USING ERRCODE = 'PM3OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '22023' THEN
    RAISE EXCEPTION 'Verification: an order without items returned SQLSTATE % instead of 22023', v_state;
  END IF;

  IF (SELECT pg_catalog.count(*) FROM public.guest_order_requests) <> 0 THEN
    RAISE EXCEPTION 'Verification: the migration must not leave request claims';
  END IF;

  -- Existing objects are exactly as before, and no rows were written.
  SELECT * INTO v_before FROM pg_temp.m3_existing_objects;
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
      SELECT COALESCE(pg_catalog.string_agg(
        t.tgname || '=' || t.tgisinternal::text || ':' || t.tgenabled::text || ':' || t.tgfoid::regprocedure::text,
        '|' ORDER BY t.tgname), '')
      FROM pg_catalog.pg_trigger AS t
      WHERE t.tgrelid = 'public.orders'::regclass
    ),
    (
      SELECT pg_catalog.string_agg(
        pg_catalog.format('%s:%s:%s:%s:%s',
          a.attnum, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod),
          a.attnotnull, COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')),
        '|' ORDER BY a.attnum)
      FROM pg_catalog.pg_attribute AS a
      LEFT JOIN pg_catalog.pg_attrdef AS d
        ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.order_items'::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    ),
    (
      SELECT pg_catalog.string_agg(
        p.oid::regprocedure::text || '=' || pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
        p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, ''),
        '#' ORDER BY p.oid::regprocedure::text)
      FROM pg_catalog.pg_proc AS p
      WHERE p.oid IN (
        pg_catalog.to_regprocedure('public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'),
        pg_catalog.to_regprocedure('public.is_admin()'),
        pg_catalog.to_regprocedure('public.guard_order_status_change()'),
        pg_catalog.to_regprocedure('public.reject_audit_modification()'),
        pg_catalog.to_regprocedure('public.admin_update_order_status(uuid,text,text,text)')
      )
    ),
    (SELECT pg_catalog.count(*) FROM public.orders),
    (SELECT pg_catalog.count(*) FROM public.order_items)
  INTO v_after;

  IF v_after.orders_columns IS DISTINCT FROM v_before.orders_columns
     OR pg_catalog.md5(v_after.orders_columns) IS DISTINCT FROM '100344288df93d8f901fc6985df24325' THEN
    RAISE EXCEPTION 'Verification: public.orders columns changed (J01)';
  END IF;
  IF v_after.orders_constraints IS DISTINCT FROM v_before.orders_constraints
     OR pg_catalog.md5(v_after.orders_constraints) IS DISTINCT FROM '28d941e672999b4c90f90246fa058efa' THEN
    RAISE EXCEPTION 'Verification: public.orders constraints changed (J02)';
  END IF;
  IF v_after.orders_acl_and_rls IS DISTINCT FROM v_before.orders_acl_and_rls THEN
    RAISE EXCEPTION 'Verification: public.orders grants or RLS settings changed';
  END IF;
  IF v_after.orders_policies IS DISTINCT FROM v_before.orders_policies THEN
    RAISE EXCEPTION 'Verification: public.orders policies changed';
  END IF;
  IF v_after.orders_triggers IS DISTINCT FROM v_before.orders_triggers THEN
    RAISE EXCEPTION 'Verification: public.orders triggers (user or internal) changed';
  END IF;
  IF v_after.order_items_columns IS DISTINCT FROM v_before.order_items_columns THEN
    RAISE EXCEPTION 'Verification: public.order_items columns changed';
  END IF;
  IF v_after.existing_functions IS DISTINCT FROM v_before.existing_functions THEN
    RAISE EXCEPTION 'Verification: create_guest_order, is_admin, an M1 trigger function or the M2 function changed';
  END IF;
  IF (
    SELECT pg_catalog.md5(
      pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || '|' ||
      p.proowner::regrole::text || '|' || COALESCE(p.proacl::text, ''))
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(
      'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)')
  ) IS DISTINCT FROM '2ebf4d5c3c25f8093a895a053a050b81' THEN
    RAISE EXCEPTION 'Verification: create_guest_order changed (J06)';
  END IF;
  IF v_after.orders_rows IS DISTINCT FROM v_before.orders_rows
     OR v_after.order_items_rows IS DISTINCT FROM v_before.order_items_rows THEN
    RAISE EXCEPTION 'Verification: the migration must not create orders or order items';
  END IF;
END;
$verification$;

COMMIT;
