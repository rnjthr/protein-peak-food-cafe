-- M2: atomic, audited admin order-status change.
--
-- Adds public.admin_update_order_status(), the only approved way to change
-- orders.order_status. It is the "approved administrator function" that the
-- M1 guard (public.guard_order_status_change, trigger
-- orders_status_change_guard) was written for. It changes no existing table,
-- policy, grant, trigger or function.
--
-- Contract (one call = one transaction; any error rolls everything back):
--   public.admin_update_order_status(p_order_id uuid, p_expected_status text,
--                                    p_new_status text, p_reason text DEFAULT NULL)
--   RETURNS TABLE (order_id, order_status, updated_at, history_id, audit_id)
--   1. The actor is auth.uid() of the caller's verified token: there is no
--      actor parameter. The caller must pass public.is_admin().
--   2. The order row is locked (SELECT ... FOR UPDATE, lock_timeout 5s).
--   3. p_expected_status must equal the locked status (stale view -> PX409).
--   4. Transitions: pending -> confirmed -> preparing -> ready -> completed,
--      one step at a time; cancelled from pending, confirmed, preparing or
--      ready. completed and cancelled are final. No skips, no backwards
--      moves, no corrections.
--   5. Every change except cancellation needs at least one order item, and
--      sum(quantity * unit_price_paise) (numeric) must equal subtotal_paise.
--   6. Cancellation needs a reason: surrounding whitespace is removed, then
--      3-500 characters. Every other change must pass a NULL reason.
--   7. The M1 marker pop.admin_status_change is set (transaction-local) to
--      the locked order's id, only order_status and updated_at are updated
--      (the guard re-checks the marker and is_admin()), and the marker is
--      cleared again.
--   8. One order_status_history row and one admin_audit_log row are
--      inserted. Audit details hold only the M1-approved keys; the reason
--      text itself is never copied into the audit log.
--
-- Errors (SQLSTATE -> HTTP status in the admin API):
--   42501 -> 403  no verified identity, or not an administrator
--   PX404 -> 404  no order with this id
--   PX409 -> 409  status changed since it was read, or the order row stayed
--                 locked longer than lock_timeout (5s)
--   PX422 -> 422  invalid input, transition not allowed, final status,
--                 reason rules broken, or order items fail the integrity check
--   PX codes are deliberately not PT codes: PostgREST answers PX errors with
--   HTTP 400 and the SQLSTATE in "code"; the admin API maps the status.
--
-- Security boundary (unchanged from M1): direct SQL as postgres or another
-- privileged role can still bypass all of this. Restrict those credentials.
--
-- MANDATORY MANUAL CHECKS BEFORE RUNNING:
--   1. M1 is applied and its postflight passed on this database.
--   2. In the Supabase dashboard (Data API settings) the exposed schemas are
--      still exactly graphql_public and public; the static scans below use
--      that reviewed list. Any stored pgrst.db_schemas / pgrst.db_schema
--      setting must equal it, or the migration stops.
--   3. Run against the intended project (STAGING first), as postgres:
--        psql "<direct host, port 5432>" -X -v ON_ERROR_STOP=1 \
--          -f supabase/migrations/20261222120000_admin_order_status_rpc.sql
--      Never use -1 / --single-transaction or the transaction-mode pooler:
--      this file's own BEGIN/COMMIT is the transaction.

BEGIN;

-- Never queue behind live traffic for long. Transaction-local.
SET LOCAL lock_timeout = '5s';

-- Empty search_path for the whole transaction, so catalog definitions are
-- deparsed fully qualified and compare equal before and after.
SET LOCAL search_path = '';

-- ---------------------------------------------------------------------------
-- A. Preconditions: fail before changing anything if the database differs.
-- ---------------------------------------------------------------------------
DO $preconditions$
DECLARE
  v_role name;
  v_column record;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Run this migration as postgres (current role: %)', current_user;
  END IF;

  -- Existing application objects this function depends on.
  IF pg_catalog.to_regclass('public.orders') IS NULL
     OR pg_catalog.to_regclass('public.order_items') IS NULL THEN
    RAISE EXCEPTION 'public.orders or public.order_items is missing';
  END IF;
  IF pg_catalog.to_regprocedure('public.is_admin()') IS NULL THEN
    RAISE EXCEPTION 'public.is_admin() is missing';
  END IF;
  IF pg_catalog.to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'auth.uid() is missing';
  END IF;
  IF pg_catalog.to_regprocedure(
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'
  ) IS NULL THEN
    RAISE EXCEPTION 'public.create_guest_order() is missing';
  END IF;

  -- Columns read or written here, with the exact types relied on.
  FOR v_column IN
    SELECT *
    FROM (VALUES
      ('public.orders', 'id', 'uuid', true),
      ('public.orders', 'order_status', 'text', true),
      ('public.orders', 'subtotal_paise', 'bigint', true),
      ('public.orders', 'updated_at', 'timestamp with time zone', false),
      ('public.order_items', 'order_id', 'uuid', true),
      ('public.order_items', 'quantity', 'integer', true),
      ('public.order_items', 'unit_price_paise', 'bigint', true),
      ('public.order_status_history', 'order_id', 'uuid', true),
      ('public.order_status_history', 'change_type', 'text', true),
      ('public.order_status_history', 'from_status', 'text', true),
      ('public.order_status_history', 'to_status', 'text', true),
      ('public.order_status_history', 'changed_by', 'uuid', true),
      ('public.order_status_history', 'reason', 'text', false),
      ('public.admin_audit_log', 'actor_id', 'uuid', true),
      ('public.admin_audit_log', 'action', 'text', true),
      ('public.admin_audit_log', 'target_table', 'text', true),
      ('public.admin_audit_log', 'target_id', 'uuid', false),
      ('public.admin_audit_log', 'details', 'jsonb', true)
    ) AS expected(table_name, column_name, type_name, not_null)
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute AS a
      WHERE a.attrelid = pg_catalog.to_regclass(v_column.table_name)
        AND a.attname = v_column.column_name
        AND NOT a.attisdropped
        AND pg_catalog.format_type(a.atttypid, a.atttypmod) = v_column.type_name
        AND a.attnotnull = v_column.not_null
    ) THEN
      RAISE EXCEPTION '%.% is missing or is not % %', v_column.table_name, v_column.column_name,
        CASE WHEN v_column.not_null THEN 'NOT NULL' ELSE 'nullable' END, v_column.type_name;
    END IF;
  END LOOP;

  -- The verified M1 objects: both audit tables (postgres-owned, RLS on),
  -- their constraints, the two trigger functions with the exact committed
  -- bodies, and the five enabled triggers.
  IF EXISTS (
    SELECT 1
    FROM (VALUES ('public.order_status_history'), ('public.admin_audit_log')) AS t(table_name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
      WHERE c.oid = pg_catalog.to_regclass(t.table_name)
        AND c.relkind = 'r'
        AND c.relowner = 'postgres'::regrole
        AND c.relrowsecurity
    )
  ) THEN
    RAISE EXCEPTION 'M1 is not applied: order_status_history or admin_audit_log is missing, not postgres-owned or without RLS';
  END IF;
  IF (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_constraint AS c
    WHERE c.contype = 'c'
      AND c.convalidated
      AND (c.conrelid, c.conname) IN (
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_change_type_check'),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_from_status_check'),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_to_status_check'),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_status_changes'),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_reason_length'),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_reason_required'),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_action_check'),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_target_table_check'),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_details_object'),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_details_size'),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_details_keys')
      )
  ) <> 11 THEN
    RAISE EXCEPTION 'M1 is not applied: the audit-table CHECK constraints differ';
  END IF;

  -- Body md5 values are those of the committed M1 migration (aad2fc8),
  -- carriage returns removed.
  IF pg_catalog.to_regprocedure('public.guard_order_status_change()') IS NULL
     OR pg_catalog.to_regprocedure('public.reject_audit_modification()') IS NULL
     OR (
       SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), ''))
       FROM pg_catalog.pg_proc AS p
       WHERE p.oid = pg_catalog.to_regprocedure('public.guard_order_status_change()')
     ) IS DISTINCT FROM '4e974129be359444a0f781c6a61146ff'
     OR (
       SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), ''))
       FROM pg_catalog.pg_proc AS p
       WHERE p.oid = pg_catalog.to_regprocedure('public.reject_audit_modification()')
     ) IS DISTINCT FROM 'ce4e9211c7ab456f98fd45b28ceb7c53' THEN
    RAISE EXCEPTION 'M1 is not applied: the guard or append-only function is missing or differs from the committed M1';
  END IF;
  IF (
    SELECT pg_catalog.count(*)
    FROM pg_catalog.pg_trigger AS t
    WHERE NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND (t.tgrelid, t.tgname, t.tgfoid) IN (
        (pg_catalog.to_regclass('public.orders'), 'orders_status_change_guard',
         pg_catalog.to_regprocedure('public.guard_order_status_change()')),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_append_only',
         pg_catalog.to_regprocedure('public.reject_audit_modification()')),
        (pg_catalog.to_regclass('public.order_status_history'), 'order_status_history_no_truncate',
         pg_catalog.to_regprocedure('public.reject_audit_modification()')),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_append_only',
         pg_catalog.to_regprocedure('public.reject_audit_modification()')),
        (pg_catalog.to_regclass('public.admin_audit_log'), 'admin_audit_log_no_truncate',
         pg_catalog.to_regprocedure('public.reject_audit_modification()'))
      )
  ) <> 5 THEN
    RAISE EXCEPTION 'M1 is not applied: the status guard or an append-only trigger is missing or disabled';
  END IF;

  -- Application roles still cannot UPDATE orders (directly, through a
  -- granted role, or at column level), so the guard is the only door.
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
      RAISE EXCEPTION '% can UPDATE public.orders; refusing to continue', v_role;
    END IF;
  END LOOP;

  -- No stored setting may pre-set the marker or the M1 confirmation, or
  -- switch triggers off (session_replication_role = replica skips the guard).
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_db_role_setting AS s
    CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS setting(config_item)
    WHERE pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1)) LIKE 'pop.%'
       OR pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1)) LIKE 'm1.%'
       OR pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1)) = 'session_replication_role'
  ) THEN
    RAISE EXCEPTION 'A pop.*, m1.* or session_replication_role setting is stored as a role or database setting; remove it first';
  END IF;

  -- Any stored exposed-schema list must equal the reviewed list.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_db_role_setting AS s
    CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS setting(config_item)
    WHERE pg_catalog.lower(pg_catalog.split_part(setting.config_item, '=', 1))
            IN ('pgrst.db_schemas', 'pgrst.db_schema')
      AND (
        SELECT pg_catalog.string_agg(x.schema_name, ',' ORDER BY x.schema_name COLLATE "C")
        FROM pg_catalog.unnest(pg_catalog.string_to_array(
          pg_catalog.lower(pg_catalog.regexp_replace(
            pg_catalog.substr(setting.config_item, pg_catalog.strpos(setting.config_item, '=') + 1),
            '[[:space:]"]', '', 'g')),
          ',')) AS x(schema_name)
      ) IS DISTINCT FROM 'graphql_public,public'
  ) THEN
    RAISE EXCEPTION 'A stored pgrst.db_schemas / pgrst.db_schema setting differs from the reviewed list graphql_public,public';
  END IF;

  -- Nothing this migration creates may already exist (any signature).
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname = 'admin_update_order_status'
  ) THEN
    RAISE EXCEPTION 'A function named public.admin_update_order_status already exists';
  END IF;
END;
$preconditions$;

-- Snapshot of existing objects; the verification block proves they are unchanged.
CREATE TEMPORARY TABLE m2_existing_objects ON COMMIT DROP AS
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
      t.tgname || '=' || pg_catalog.pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text,
      '|' ORDER BY t.tgname), '')
    FROM pg_catalog.pg_trigger AS t
    WHERE t.tgrelid IN (
      'public.orders'::regclass,
      'public.order_status_history'::regclass,
      'public.admin_audit_log'::regclass
    )
      AND NOT t.tgisinternal
  ) AS m1_triggers,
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
      c.oid::regclass::text || '|' || COALESCE(c.relacl::text, '') || '|' ||
      c.relrowsecurity || '|' || c.relforcerowsecurity || '|' ||
      COALESCE((
        SELECT pg_catalog.string_agg(
          p.polname || ':' || p.polcmd::text || ':' || p.polroles::text || ':' ||
          COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ':' ||
          COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''),
          ',' ORDER BY p.polname)
        FROM pg_catalog.pg_policy AS p
        WHERE p.polrelid = c.oid
      ), ''),
      '#' ORDER BY c.oid::regclass::text)
    FROM pg_catalog.pg_class AS c
    WHERE c.oid IN (
      'public.order_items'::regclass,
      'public.order_status_history'::regclass,
      'public.admin_audit_log'::regclass
    )
  ) AS related_tables_acl_rls_policies,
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
      pg_catalog.to_regprocedure('public.reject_audit_modification()')
    )
  ) AS existing_functions,
  (SELECT pg_catalog.count(*) FROM public.order_status_history) AS history_rows,
  (SELECT pg_catalog.count(*) FROM public.admin_audit_log) AS audit_rows;

-- ---------------------------------------------------------------------------
-- B. The admin status-change function.
-- ---------------------------------------------------------------------------
-- Every column reference inside the body is table-qualified: the RETURNS
-- TABLE names (order_id, order_status, updated_at, ...) are also PL/pgSQL
-- variables, and an unqualified column of the same name would be ambiguous.
CREATE FUNCTION public.admin_update_order_status(
  p_order_id uuid,
  p_expected_status text,
  p_new_status text,
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  order_id uuid,
  order_status text,
  updated_at timestamptz,
  history_id uuid,
  audit_id uuid
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $function$
DECLARE
  v_actor uuid;
  v_reason text;
  v_current_status text;
  v_subtotal_paise bigint;
  v_next_status text;
  v_item_count bigint;
  v_item_total_paise numeric;
  v_updated_at timestamptz;
  v_history_id uuid;
  v_audit_id uuid;
BEGIN
  -- 1. Caller identity and admin permission. The actor always comes from the
  --    verified token, never from an argument.
  v_actor := auth.uid();
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to change order status'
      USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.is_admin(), false) THEN
    RAISE EXCEPTION 'Administrator access is required to change order status'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Inputs.
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'An order id is required' USING ERRCODE = 'PX422';
  END IF;
  IF p_expected_status IS NULL
     OR p_expected_status NOT IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'The expected status is not a valid order status' USING ERRCODE = 'PX422';
  END IF;
  IF p_new_status IS NULL
     OR p_new_status NOT IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'The new status is not a valid order status' USING ERRCODE = 'PX422';
  END IF;

  -- Reason: required (3-500 characters once surrounding whitespace of any
  -- kind is removed) for a cancellation; NULL for every other change.
  IF p_new_status = 'cancelled' THEN
    IF p_reason IS NULL OR pg_catalog.char_length(p_reason) > 2000 THEN
      RAISE EXCEPTION 'A cancellation reason of 3 to 500 characters is required' USING ERRCODE = 'PX422';
    END IF;
    v_reason := pg_catalog.regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
    IF pg_catalog.char_length(v_reason) < 3 OR pg_catalog.char_length(v_reason) > 500 THEN
      RAISE EXCEPTION 'A cancellation reason of 3 to 500 characters is required' USING ERRCODE = 'PX422';
    END IF;
  ELSIF p_reason IS NOT NULL THEN
    RAISE EXCEPTION 'A reason is only accepted when cancelling an order' USING ERRCODE = 'PX422';
  END IF;

  -- 3. Lock the order row. Waiting longer than lock_timeout means another
  --    change holds it: report a conflict.
  BEGIN
    SELECT o.order_status, o.subtotal_paise
      INTO v_current_status, v_subtotal_paise
      FROM public.orders AS o
     WHERE o.id = p_order_id
       FOR UPDATE;
  EXCEPTION
    WHEN lock_not_available OR deadlock_detected THEN
      RAISE EXCEPTION 'The order is being changed by someone else; reload and try again'
        USING ERRCODE = 'PX409';
  END;

  -- order_status is NOT NULL, so NULL here means there is no such order.
  IF v_current_status IS NULL THEN
    RAISE EXCEPTION 'Order not found' USING ERRCODE = 'PX404';
  END IF;

  -- 4. Stale view: the status the admin saw is no longer current.
  IF v_current_status <> p_expected_status THEN
    RAISE EXCEPTION 'The order status has changed; reload the order' USING ERRCODE = 'PX409';
  END IF;

  -- 5. Approved transitions only.
  v_next_status := CASE v_current_status
    WHEN 'pending' THEN 'confirmed'
    WHEN 'confirmed' THEN 'preparing'
    WHEN 'preparing' THEN 'ready'
    WHEN 'ready' THEN 'completed'
    ELSE NULL
  END;
  IF v_next_status IS NULL THEN
    RAISE EXCEPTION 'The order is % and can no longer change', v_current_status
      USING ERRCODE = 'PX422';
  END IF;
  IF p_new_status <> 'cancelled' AND p_new_status <> v_next_status THEN
    RAISE EXCEPTION 'An order that is % can only become % or be cancelled', v_current_status, v_next_status
      USING ERRCODE = 'PX422';
  END IF;

  -- 6. Integrity (every change except cancellation): at least one item, and
  --    the items add up exactly to the stored subtotal. numeric arithmetic
  --    cannot overflow. The item rows are share-locked while they are read.
  IF p_new_status <> 'cancelled' THEN
    BEGIN
      PERFORM 1
        FROM public.order_items AS i
       WHERE i.order_id = p_order_id
         FOR SHARE;
    EXCEPTION
      WHEN lock_not_available OR deadlock_detected THEN
        RAISE EXCEPTION 'The order is being changed by someone else; reload and try again'
          USING ERRCODE = 'PX409';
    END;

    SELECT pg_catalog.count(*),
           COALESCE(pg_catalog.sum(i.quantity::numeric * i.unit_price_paise::numeric), 0::numeric)
      INTO v_item_count, v_item_total_paise
      FROM public.order_items AS i
     WHERE i.order_id = p_order_id;

    IF v_item_count < 1 THEN
      RAISE EXCEPTION 'The order has no items; only cancellation is allowed' USING ERRCODE = 'PX422';
    END IF;
    IF v_item_total_paise <> v_subtotal_paise::numeric THEN
      RAISE EXCEPTION 'The order items do not add up to the order subtotal; only cancellation is allowed'
        USING ERRCODE = 'PX422';
    END IF;
  END IF;

  -- 7. Mark this one order for the M1 guard (transaction-local), change only
  --    order_status and updated_at, then clear the marker.
  PERFORM pg_catalog.set_config('pop.admin_status_change', p_order_id::text, true);

  UPDATE public.orders AS o
     SET order_status = p_new_status,
         updated_at = pg_catalog.now()
   WHERE o.id = p_order_id
  RETURNING o.updated_at INTO v_updated_at;

  PERFORM pg_catalog.set_config('pop.admin_status_change', '', true);

  IF v_updated_at IS NULL THEN
    RAISE EXCEPTION 'The order could not be updated; reload and try again' USING ERRCODE = 'PX409';
  END IF;

  -- 8. One history record and one audit record (M1-approved detail keys
  --    only; the reason text stays in the history table).
  INSERT INTO public.order_status_history AS h
    (order_id, change_type, from_status, to_status, changed_by, reason)
  VALUES
    (p_order_id, 'transition', v_current_status, p_new_status, v_actor, v_reason)
  RETURNING h.id INTO v_history_id;

  INSERT INTO public.admin_audit_log AS a
    (actor_id, action, target_table, target_id, details)
  VALUES
    (v_actor, 'order_status_updated', 'orders', p_order_id,
     pg_catalog.jsonb_build_object(
       'from_status', v_current_status,
       'to_status', p_new_status,
       'history_id', v_history_id,
       'change_type', 'transition',
       'reason_provided', v_reason IS NOT NULL))
  RETURNING a.id INTO v_audit_id;

  -- 9. Result.
  order_id := p_order_id;
  order_status := p_new_status;
  updated_at := v_updated_at;
  history_id := v_history_id;
  audit_id := v_audit_id;
  RETURN NEXT;
  RETURN;
END;
$function$;

ALTER FUNCTION public.admin_update_order_status(uuid, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_update_order_status(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_order_status(uuid, text, text, text)
  TO authenticated;

-- ---------------------------------------------------------------------------
-- C. Verification: raise if any expectation fails (rolls everything back).
-- ---------------------------------------------------------------------------
DO $verification$
DECLARE
  v_function regprocedure;
  v_before pg_temp.m2_existing_objects%ROWTYPE;
  v_after pg_temp.m2_existing_objects%ROWTYPE;
  v_state text;
  -- The reviewed exposed-schema list (see manual check 2).
  v_exposed_schemas text[] := ARRAY['graphql_public', 'public'];
BEGIN
  PERFORM pg_catalog.set_config('search_path', '', true);

  v_function := pg_catalog.to_regprocedure('public.admin_update_order_status(uuid,text,text,text)');
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'Verification: public.admin_update_order_status(uuid,text,text,text) was not created';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'admin_update_order_status'
  ) <> 1 THEN
    RAISE EXCEPTION 'Verification: public.admin_update_order_status must have exactly one signature';
  END IF;

  -- Signature, result columns and every security-relevant property.
  IF pg_catalog.pg_get_function_identity_arguments(v_function)
       IS DISTINCT FROM 'p_order_id uuid, p_expected_status text, p_new_status text, p_reason text'
     OR pg_catalog.pg_get_function_result(v_function)
       IS DISTINCT FROM 'TABLE(order_id uuid, order_status text, updated_at timestamp with time zone, history_id uuid, audit_id uuid)' THEN
    RAISE EXCEPTION 'Verification: admin_update_order_status signature differs: (%) -> %',
      pg_catalog.pg_get_function_identity_arguments(v_function), pg_catalog.pg_get_function_result(v_function);
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
    WHERE p.oid = v_function
      AND p.proowner = 'postgres'::regrole
      AND p.prokind = 'f'
      AND p.prosecdef
      AND l.lanname = 'plpgsql'
      AND p.provolatile = 'v'
      AND NOT p.proisstrict
      AND p.proretset
      AND p.pronargs = 4
      AND p.pronargdefaults = 1
      AND (
        SELECT pg_catalog.array_agg(setting.config_item ORDER BY setting.config_item COLLATE "C")
        FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
      ) = ARRAY['lock_timeout=5s', 'search_path=""']::text[]
  ) THEN
    RAISE EXCEPTION 'Verification: admin_update_order_status owner, security, language, volatility or settings differ';
  END IF;

  -- The exact reviewed body (md5 of the text between the $function$
  -- delimiters in this file, carriage returns removed).
  IF (
    SELECT pg_catalog.md5(pg_catalog.replace(p.prosrc, pg_catalog.chr(13), ''))
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = v_function
  ) IS DISTINCT FROM '554ac71d6b77cc5e4b63bbbb2300b42d' THEN
    RAISE EXCEPTION 'Verification: admin_update_order_status body differs from the reviewed migration';
  END IF;

  -- EXECUTE: authenticated only. No PUBLIC, anon or service_role; no other
  -- grantee besides the owner.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    WHERE p.oid = v_function
      AND acl.grantee <> p.proowner
      AND NOT (acl.grantee = 'authenticated'::regrole AND acl.privilege_type = 'EXECUTE' AND NOT acl.is_grantable)
  ) THEN
    RAISE EXCEPTION 'Verification: admin_update_order_status has an unexpected grant';
  END IF;
  IF NOT pg_catalog.has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification: authenticated cannot execute admin_update_order_status';
  END IF;
  IF pg_catalog.has_function_privilege('anon', v_function, 'EXECUTE')
     OR pg_catalog.has_function_privilege('service_role', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'Verification: anon or service_role can execute admin_update_order_status';
  END IF;

  -- Marker exposure: best-effort STATIC scans (not proof; see M1). The
  -- allowlist is exactly the M1 guard (reads the marker) and this function
  -- (sets it).
  -- (a) In every schema: no other function mentions the marker, contains a
  --     SET of a pop.* setting, or carries a pop.* setting in its configuration.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
    WHERE p.oid NOT IN (
        'public.guard_order_status_change()'::regprocedure,
        v_function
      )
      AND (
        pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'admin_status_change') > 0
        OR p.prosrc ~* 'set\s+(local\s+|session\s+)?"?pop\.'
        OR EXISTS (
          SELECT 1
          FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
          WHERE pg_catalog.lower(setting.config_item) LIKE 'pop.%'
        )
      )
  ) THEN
    RAISE EXCEPTION 'Verification: static scan found a function outside the allowlist that mentions or sets the status-change marker';
  END IF;
  -- (b) In API-exposed schemas: no function other than this one mentions
  --     set_config.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname = ANY (v_exposed_schemas)
      AND p.oid <> v_function
      AND pg_catalog.strpos(pg_catalog.lower(p.prosrc), 'set_config') > 0
  ) THEN
    RAISE EXCEPTION 'Verification: static scan found another function in an API-exposed schema that mentions set_config';
  END IF;

  -- Application roles still cannot UPDATE orders.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(ARRAY['anon', 'authenticated', 'service_role']::name[]) AS v(role_name)
    JOIN pg_catalog.pg_roles AS r ON pg_catalog.pg_has_role(v.role_name, r.oid, 'MEMBER')
    WHERE pg_catalog.has_table_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
       OR pg_catalog.has_any_column_privilege(r.oid, 'public.orders'::regclass, 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'Verification: an application role can UPDATE public.orders';
  END IF;

  -- Behaviour probes, each undone: without a verified identity, and with a
  -- non-admin identity, the function refuses with 42501 before it reads or
  -- locks anything (the random order id does not exist, so PX404 would mean
  -- the identity check came too late). Claims are transaction-local.
  PERFORM pg_catalog.set_config('request.jwt.claim.sub', '', true);
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);
  v_state := NULL;
  BEGIN
    PERFORM * FROM public.admin_update_order_status(pg_catalog.gen_random_uuid(), 'pending', 'confirmed', NULL);
    RAISE EXCEPTION 'probe returned' USING ERRCODE = 'PM2OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'Verification: a call without identity returned SQLSTATE % instead of 42501', v_state;
  END IF;

  PERFORM pg_catalog.set_config('request.jwt.claims',
    pg_catalog.jsonb_build_object('sub', pg_catalog.gen_random_uuid(), 'role', 'authenticated')::text, true);
  v_state := NULL;
  BEGIN
    PERFORM * FROM public.admin_update_order_status(pg_catalog.gen_random_uuid(), 'pending', 'confirmed', NULL);
    RAISE EXCEPTION 'probe returned' USING ERRCODE = 'PM2OK';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  PERFORM pg_catalog.set_config('request.jwt.claims', '', true);
  IF v_state IS DISTINCT FROM '42501' THEN
    RAISE EXCEPTION 'Verification: a non-admin call returned SQLSTATE % instead of 42501', v_state;
  END IF;

  -- Existing objects are exactly as before, and no rows were written.
  SELECT * INTO v_before FROM pg_temp.m2_existing_objects;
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
        t.tgname || '=' || pg_catalog.pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text,
        '|' ORDER BY t.tgname), '')
      FROM pg_catalog.pg_trigger AS t
      WHERE t.tgrelid IN (
        'public.orders'::regclass,
        'public.order_status_history'::regclass,
        'public.admin_audit_log'::regclass
      )
        AND NOT t.tgisinternal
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
        c.oid::regclass::text || '|' || COALESCE(c.relacl::text, '') || '|' ||
        c.relrowsecurity || '|' || c.relforcerowsecurity || '|' ||
        COALESCE((
          SELECT pg_catalog.string_agg(
            p.polname || ':' || p.polcmd::text || ':' || p.polroles::text || ':' ||
            COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ':' ||
            COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''),
            ',' ORDER BY p.polname)
          FROM pg_catalog.pg_policy AS p
          WHERE p.polrelid = c.oid
        ), ''),
        '#' ORDER BY c.oid::regclass::text)
      FROM pg_catalog.pg_class AS c
      WHERE c.oid IN (
        'public.order_items'::regclass,
        'public.order_status_history'::regclass,
        'public.admin_audit_log'::regclass
      )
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
        pg_catalog.to_regprocedure('public.reject_audit_modification()')
      )
    ),
    (SELECT pg_catalog.count(*) FROM public.order_status_history),
    (SELECT pg_catalog.count(*) FROM public.admin_audit_log)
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
  IF v_after.m1_triggers IS DISTINCT FROM v_before.m1_triggers THEN
    RAISE EXCEPTION 'Verification: the status guard or an append-only trigger changed';
  END IF;
  IF v_after.order_items_columns IS DISTINCT FROM v_before.order_items_columns THEN
    RAISE EXCEPTION 'Verification: public.order_items columns changed';
  END IF;
  IF v_after.related_tables_acl_rls_policies IS DISTINCT FROM v_before.related_tables_acl_rls_policies THEN
    RAISE EXCEPTION 'Verification: order_items or audit-table grants, RLS settings or policies changed';
  END IF;
  IF v_after.existing_functions IS DISTINCT FROM v_before.existing_functions THEN
    RAISE EXCEPTION 'Verification: create_guest_order, is_admin or an M1 trigger function changed';
  END IF;
  IF v_after.history_rows IS DISTINCT FROM v_before.history_rows
     OR v_after.audit_rows IS DISTINCT FROM v_before.audit_rows THEN
    RAISE EXCEPTION 'Verification: the migration must not create audit records';
  END IF;
END;
$verification$;

COMMIT;
