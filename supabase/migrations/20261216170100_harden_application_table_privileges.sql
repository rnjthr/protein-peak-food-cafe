BEGIN;

-- Fail before changing grants if the production objects or ownership differ.
DO $preconditions$
DECLARE
  v_table_name text;
  v_table regclass;
  v_owner oid;
  v_executor_is_superuser boolean;
BEGIN
  SELECT r.rolsuper
  INTO v_executor_is_superuser
  FROM pg_catalog.pg_roles AS r
  WHERE r.rolname = current_user;

  IF current_user <> 'postgres'
     AND COALESCE(v_executor_is_superuser, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Run this migration as postgres or a superuser';
  END IF;

  FOREACH v_table_name IN ARRAY ARRAY[
    'public.customers',
    'public.profiles',
    'public.orders',
    'public.order_items',
    'public.payments'
  ]
  LOOP
    v_table := pg_catalog.to_regclass(v_table_name);
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'Required table is missing: %', v_table_name;
    END IF;

    SELECT c.relowner
    INTO v_owner
    FROM pg_catalog.pg_class AS c
    WHERE c.oid = v_table
      AND c.relkind IN ('r', 'p');

    IF NOT FOUND OR v_owner <> 'postgres'::regrole THEN
      RAISE EXCEPTION 'Expected postgres-owned table is missing or has changed: %',
        v_table_name;
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_table_privilege(
    'postgres', 'public.orders'::regclass, 'INSERT'
  ) OR NOT pg_catalog.has_table_privilege(
    'postgres', 'public.order_items'::regclass, 'INSERT'
  ) THEN
    RAISE EXCEPTION 'The guest-order function owner lacks required INSERT privileges';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
    WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
      AND p.proowner = 'postgres'::regrole
      AND p.prorettype = 'boolean'::regtype
      AND p.pronargs = 0
      AND p.provolatile = 's'
      AND p.prosecdef
      AND l.lanname = 'sql'
      AND pg_catalog.strpos(p.prosrc, 'public.profiles') > 0
      AND pg_catalog.strpos(p.prosrc, 'auth.uid()') > 0
  ) THEN
    RAISE EXCEPTION 'public.is_admin() does not match the audited definition';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(
      'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'
    )
      AND p.proowner = 'postgres'::regrole
      AND p.prosecdef
      AND p.prorettype = 'record'::regtype
      AND p.proretset
      AND pg_catalog.has_function_privilege(
        'service_role', p.oid, 'EXECUTE'
      )
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(
          COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) AS acl
        WHERE acl.grantee = 'service_role'::regrole
          AND acl.privilege_type = 'EXECUTE'
      )
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
        WHERE pg_catalog.split_part(setting.config_item, '=', 1) = 'search_path'
          AND pg_catalog.btrim(
            pg_catalog.substr(
              setting.config_item,
              pg_catalog.length('search_path=') + 1
            ),
            '"'
          ) = ''
      )
  ) THEN
    RAISE EXCEPTION 'create_guest_order() does not match the audited definition';
  END IF;

  IF pg_catalog.has_function_privilege(
    'anon',
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)',
    'EXECUTE'
  ) OR pg_catalog.has_function_privilege(
    'authenticated',
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'create_guest_order() has unexpected application-role execution';
  END IF;

  -- Schema-scoped defaults cannot cancel grants inherited from global defaults.
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_default_acl AS d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
    WHERE d.defaclrole = 'postgres'::regrole
      AND d.defaclobjtype = 'r'
      AND d.defaclnamespace = 0
      AND CASE
        WHEN acl.grantee = 0 THEN true
        ELSE EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS target
          WHERE target.rolname IN ('anon', 'authenticated', 'service_role')
            AND pg_catalog.pg_has_role(target.oid, acl.grantee, 'USAGE')
        )
      END
  ) THEN
    RAISE EXCEPTION
      'Global postgres table defaults grant privileges to PUBLIC or an application role; refusing to alter defaults outside public';
  END IF;
END;
$preconditions$;

REVOKE ALL PRIVILEGES ON TABLE
  public.customers,
  public.profiles,
  public.orders,
  public.order_items,
  public.payments
FROM PUBLIC, anon, authenticated, service_role;

-- Remove column ACLs too; table-level REVOKE does not clear them.
DO $column_revokes$
DECLARE
  v_table_name text;
  v_columns text;
BEGIN
  FOREACH v_table_name IN ARRAY ARRAY[
    'customers',
    'profiles',
    'orders',
    'order_items',
    'payments'
  ]
  LOOP
    SELECT pg_catalog.string_agg(
      pg_catalog.format('%I', a.attname),
      ', ' ORDER BY a.attnum
    )
    INTO v_columns
    FROM pg_catalog.pg_attribute AS a
    WHERE a.attrelid = pg_catalog.to_regclass('public.' || v_table_name)
      AND a.attnum > 0
      AND NOT a.attisdropped;

    IF v_columns IS NULL THEN
      RAISE EXCEPTION 'No columns found for public.%', v_table_name;
    END IF;

    EXECUTE pg_catalog.format(
      'REVOKE ALL PRIVILEGES (%s) ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role',
      v_columns,
      v_table_name
    );
  END LOOP;
END;
$column_revokes$;

GRANT SELECT ON TABLE
  public.customers,
  public.profiles,
  public.orders,
  public.order_items,
  public.payments
TO authenticated;

GRANT SELECT ON TABLE public.customers TO service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL PRIVILEGES ON TABLES
  FROM anon, authenticated, service_role;

-- Change only the function setting; its body, owner and attributes stay intact.
ALTER FUNCTION public.is_admin() SET search_path = '';

REVOKE ALL ON FUNCTION public.is_admin()
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

-- Verify current table ACLs, column ACLs, defaults, and function invariants.
DO $verification$
DECLARE
  v_role name;
  v_table_name text;
  v_table regclass;
  v_privilege text;
BEGIN
  FOREACH v_table_name IN ARRAY ARRAY[
    'public.customers',
    'public.profiles',
    'public.orders',
    'public.order_items',
    'public.payments'
  ]
  LOOP
    v_table := pg_catalog.to_regclass(v_table_name);
    IF v_table IS NULL THEN
      RAISE EXCEPTION 'Required table disappeared: %', v_table_name;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_class AS c
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
      ) AS acl
      WHERE c.oid = v_table
        AND acl.grantee = 0
    ) THEN
      RAISE EXCEPTION 'PUBLIC retains a table privilege on %', v_table_name;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute AS a
      CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
      WHERE a.attrelid = v_table
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND (
          acl.grantee = 0
          OR acl.grantee IN (
            SELECT r.oid
            FROM pg_catalog.pg_roles AS r
            WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
          )
        )
    ) THEN
      RAISE EXCEPTION 'An application role or PUBLIC retains a column ACL on %',
        v_table_name;
    END IF;

    FOREACH v_role IN ARRAY ARRAY[
      'anon'::name,
      'authenticated'::name,
      'service_role'::name
    ]
    LOOP
      FOREACH v_privilege IN ARRAY ARRAY[
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
        'REFERENCES',
        'TRIGGER',
        'MAINTAIN'
      ]
      LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'Unexpected % privilege remains for % on %',
            v_privilege, v_role, v_table_name;
        END IF;

        IF v_privilege IN ('INSERT', 'UPDATE', 'REFERENCES')
           AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'Unexpected column-level % privilege remains for % on %',
            v_privilege, v_role, v_table_name;
        END IF;
      END LOOP;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege(
      'authenticated', v_table, 'SELECT'
    ) THEN
      RAISE EXCEPTION 'Required authenticated SELECT privilege is missing on %',
        v_table_name;
    END IF;

    IF v_table = 'public.customers'::regclass THEN
      IF NOT pg_catalog.has_table_privilege(
        'service_role', v_table, 'SELECT'
      ) THEN
        RAISE EXCEPTION 'Required service_role SELECT privilege is missing on customers';
      END IF;
    ELSIF pg_catalog.has_table_privilege(
      'service_role', v_table, 'SELECT'
    ) OR pg_catalog.has_any_column_privilege(
      'service_role', v_table, 'SELECT'
    ) THEN
      RAISE EXCEPTION 'service_role retains unexpected SELECT access on %',
        v_table_name;
    END IF;

    IF pg_catalog.has_table_privilege(
      'anon', v_table, 'SELECT'
    ) OR pg_catalog.has_any_column_privilege(
      'anon', v_table, 'SELECT'
    ) THEN
      RAISE EXCEPTION 'anon retains unexpected SELECT access on %', v_table_name;
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_table_privilege(
    'postgres', 'public.orders'::regclass, 'INSERT'
  ) OR NOT pg_catalog.has_table_privilege(
    'postgres', 'public.order_items'::regclass, 'INSERT'
  ) THEN
    RAISE EXCEPTION 'Guest-order function owner INSERT privileges were not preserved';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_default_acl AS d
    CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
    WHERE d.defaclrole = 'postgres'::regrole
      AND d.defaclobjtype = 'r'
      AND d.defaclnamespace = 'public'::regnamespace
      AND CASE
        WHEN acl.grantee = 0 THEN true
        ELSE EXISTS (
          SELECT 1
          FROM pg_catalog.pg_roles AS target
          WHERE target.rolname IN ('anon', 'authenticated', 'service_role')
            AND pg_catalog.pg_has_role(target.oid, acl.grantee, 'USAGE')
        )
      END
  ) THEN
    RAISE EXCEPTION
      'PUBLIC or an application role retains postgres table defaults in public';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_language AS l ON l.oid = p.prolang
    WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
      AND p.proowner = 'postgres'::regrole
      AND p.prorettype = 'boolean'::regtype
      AND p.pronargs = 0
      AND p.provolatile = 's'
      AND p.prosecdef
      AND l.lanname = 'sql'
      AND pg_catalog.strpos(p.prosrc, 'public.profiles') > 0
      AND pg_catalog.strpos(p.prosrc, 'auth.uid()') > 0
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
        WHERE pg_catalog.split_part(setting.config_item, '=', 1) = 'search_path'
          AND pg_catalog.btrim(
            pg_catalog.substr(
              setting.config_item,
              pg_catalog.length('search_path=') + 1
            ),
            '"'
          ) = ''
      )
  ) THEN
    RAISE EXCEPTION 'public.is_admin() invariants or empty search_path are missing';
  END IF;

  IF NOT pg_catalog.has_function_privilege(
    'authenticated', 'public.is_admin()', 'EXECUTE'
  ) OR pg_catalog.has_function_privilege(
    'anon', 'public.is_admin()', 'EXECUTE'
  ) OR pg_catalog.has_function_privilege(
    'service_role', 'public.is_admin()', 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'public.is_admin() EXECUTE permissions do not match the intended roles';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
      AND acl.grantee = 'authenticated'::regrole
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'authenticated lacks a direct EXECUTE grant on public.is_admin()';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    CROSS JOIN LATERAL pg_catalog.aclexplode(
      COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
    ) AS acl
    WHERE p.oid = pg_catalog.to_regprocedure('public.is_admin()')
      AND acl.grantee = 0
      AND acl.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'PUBLIC retains EXECUTE on public.is_admin()';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc AS p
    WHERE p.oid = pg_catalog.to_regprocedure(
      'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)'
    )
      AND p.proowner = 'postgres'::regrole
      AND p.prosecdef
      AND p.prorettype = 'record'::regtype
      AND p.proretset
      AND pg_catalog.has_function_privilege(
        'service_role', p.oid, 'EXECUTE'
      )
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(
          COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) AS acl
        WHERE acl.grantee = 'service_role'::regrole
          AND acl.privilege_type = 'EXECUTE'
      )
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(p.proconfig) AS setting(config_item)
        WHERE pg_catalog.split_part(setting.config_item, '=', 1) = 'search_path'
          AND pg_catalog.btrim(
            pg_catalog.substr(
              setting.config_item,
              pg_catalog.length('search_path=') + 1
            ),
            '"'
          ) = ''
      )
  ) THEN
    RAISE EXCEPTION 'create_guest_order() owner, security, search_path or EXECUTE changed';
  END IF;

  IF pg_catalog.has_function_privilege(
    'anon',
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)',
    'EXECUTE'
  ) OR pg_catalog.has_function_privilege(
    'authenticated',
    'public.create_guest_order(text,text,text,text,text,text,text,text,jsonb)',
    'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'create_guest_order() has unexpected application-role execution';
  END IF;
END;
$verification$;

COMMIT;
