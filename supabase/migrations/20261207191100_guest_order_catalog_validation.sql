BEGIN;

CREATE OR REPLACE FUNCTION public.create_guest_order(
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
  total_paise bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_order_id uuid;
  v_order_number bigint;
  v_subtotal numeric := 0;
  v_item jsonb;
  v_customisations jsonb;
  v_addons jsonb;
  v_addon jsonb;
  v_normalized_addons jsonb;
  v_normalized_customisations jsonb;
  v_validated_items jsonb := '[]'::jsonb;
  v_seen_addons text[];
  v_product_id text;
  v_canonical_name text;
  v_base_price bigint;
  v_quantity_text text;
  v_quantity_numeric numeric;
  v_quantity integer;
  v_expected_unit_price numeric;
  v_addon_name text;
  v_addon_price bigint;
  v_addon_total numeric;
  v_spread text;
  v_sweetener text;
BEGIN
  IF p_customer_name IS NULL OR pg_catalog.btrim(p_customer_name) = '' THEN
    RAISE EXCEPTION 'Customer name is required' USING ERRCODE = '22023';
  END IF;

  IF p_customer_phone IS NULL OR pg_catalog.btrim(p_customer_phone) = '' THEN
    RAISE EXCEPTION 'Customer phone is required' USING ERRCODE = '22023';
  END IF;

  IF p_fulfillment_type IS NULL
     OR p_fulfillment_type NOT IN ('pickup', 'delivery') THEN
    RAISE EXCEPTION 'Invalid fulfillment type' USING ERRCODE = '22023';
  END IF;

  IF p_fulfillment_type = 'delivery'
     AND (p_delivery_address IS NULL OR pg_catalog.btrim(p_delivery_address) = '') THEN
    RAISE EXCEPTION 'Delivery address is required' USING ERRCODE = '22023';
  END IF;

  IF p_payment_method IS NULL
     OR p_payment_status IS NULL
     OR (
       p_fulfillment_type = 'pickup'
       AND (
         p_payment_method IS DISTINCT FROM 'cash_on_pickup'
         OR p_payment_status IS DISTINCT FROM 'cash_due'
       )
     )
     OR (
       p_fulfillment_type = 'delivery'
       AND (
         p_payment_method IS DISTINCT FROM 'online'
         OR p_payment_status IS DISTINCT FROM 'pending'
       )
     ) THEN
    RAISE EXCEPTION 'Invalid payment state for fulfillment type' USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL
     OR pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'At least one order item is required' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one order item is required' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT entry.item
    FROM pg_catalog.jsonb_array_elements(p_items) AS entry(item)
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Invalid order item data' USING ERRCODE = '22023';
    END IF;

    IF pg_catalog.jsonb_typeof(v_item -> 'product_id') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Order item product_id is required' USING ERRCODE = '22023';
    END IF;
    v_product_id := v_item ->> 'product_id';

    SELECT catalogue.canonical_name, catalogue.base_price_paise
    INTO v_canonical_name, v_base_price
    FROM (
      VALUES
        ('b1'::text, 'Chickpea Delight'::text, 4900::bigint),
        ('b2', 'Nutri Fusion', 5900),
        ('b3', 'Egg Power Bowl', 6900),
        ('s1', 'Energy Bite Sandwich', 7900),
        ('s2', 'Dry Fruit Crunch Sandwich', 8900),
        ('o1', 'Peanut Banana Oats', 9900),
        ('o2', 'Royal Harvest Oat', 12900),
        ('o3', 'Fruit Fusion', 10900)
    ) AS catalogue(product_id, canonical_name, base_price_paise)
    WHERE catalogue.product_id = v_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Unavailable product_id: %', v_product_id
        USING ERRCODE = '22023';
    END IF;

    v_quantity_text := v_item ->> 'quantity';
    IF pg_catalog.jsonb_typeof(v_item -> 'quantity') IS DISTINCT FROM 'number'
       OR v_quantity_text !~ '^[1-9][0-9]*$'
       OR pg_catalog.char_length(v_quantity_text) > 10 THEN
      RAISE EXCEPTION 'Invalid order item quantity' USING ERRCODE = '22023';
    END IF;
    v_quantity_numeric := v_quantity_text::numeric;
    IF v_quantity_numeric > 2147483647 THEN
      RAISE EXCEPTION 'Order item quantity is out of range' USING ERRCODE = '22023';
    END IF;
    v_quantity := v_quantity_numeric::integer;

    v_customisations := v_item -> 'customisations';
    IF pg_catalog.jsonb_typeof(v_customisations) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Order item customisations must be an object' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM pg_catalog.jsonb_object_keys(v_customisations) AS option_keys(option_name)
      WHERE option_keys.option_name NOT IN ('addons', 'spread', 'sweetener')
    ) THEN
      RAISE EXCEPTION 'Invalid customisation field' USING ERRCODE = '22023';
    END IF;

    v_addons := v_customisations -> 'addons';
    IF v_addons IS NULL THEN
      v_addons := '[]'::jsonb;
    ELSIF pg_catalog.jsonb_typeof(v_addons) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Order item add-ons must be an array' USING ERRCODE = '22023';
    END IF;

    v_seen_addons := ARRAY[]::text[];
    v_normalized_addons := '[]'::jsonb;
    v_addon_total := 0;

    FOR v_addon IN
      SELECT addon.value
      FROM pg_catalog.jsonb_array_elements(v_addons) AS addon(value)
    LOOP
      IF pg_catalog.jsonb_typeof(v_addon) IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'Add-on names must be strings' USING ERRCODE = '22023';
      END IF;

      v_addon_name := v_addon #>> '{}';
      IF v_addon_name = 'Dry Fruits' THEN
        v_addon_name := 'Dry Fruits (1 Scoop)';
      END IF;

      IF v_addon_name = ANY(v_seen_addons) THEN
        RAISE EXCEPTION 'Duplicate add-on: %', v_addon_name
          USING ERRCODE = '22023';
      END IF;

      v_addon_price := CASE v_addon_name
        WHEN 'Dry Fruits (1 Scoop)' THEN 1000::bigint
        WHEN 'Honey' THEN 1500
        WHEN 'Chocolate Syrup' THEN 1500
        WHEN 'Peanut Butter' THEN 2000
        WHEN 'Chocolate Butter' THEN 2000
        WHEN 'Protein Powder' THEN 2000
        WHEN 'Yoga Bar Oats' THEN 2000
        ELSE NULL
      END;

      IF v_addon_price IS NULL THEN
        RAISE EXCEPTION 'Unavailable add-on: %', v_addon_name
          USING ERRCODE = '22023';
      END IF;

      v_seen_addons := pg_catalog.array_append(v_seen_addons, v_addon_name);
      v_addon_total := v_addon_total + v_addon_price::numeric;
      v_normalized_addons :=
        v_normalized_addons || pg_catalog.jsonb_build_array(v_addon_name);
    END LOOP;

    IF v_product_id = 'o3' THEN
      IF v_customisations -> 'spread' IS NULL THEN
        v_spread := 'Peanut Butter';
      ELSE
        IF pg_catalog.jsonb_typeof(v_customisations -> 'spread') IS DISTINCT FROM 'string' THEN
          RAISE EXCEPTION 'Fruit Fusion spread must be a string' USING ERRCODE = '22023';
        END IF;
        v_spread := v_customisations ->> 'spread';
      END IF;

      IF v_spread IS DISTINCT FROM 'Peanut Butter'
         AND v_spread IS DISTINCT FROM 'Chocolate Butter' THEN
        RAISE EXCEPTION 'Unavailable Fruit Fusion spread' USING ERRCODE = '22023';
      END IF;

      IF v_customisations -> 'sweetener' IS NULL THEN
        v_sweetener := 'Honey';
      ELSE
        IF pg_catalog.jsonb_typeof(v_customisations -> 'sweetener') IS DISTINCT FROM 'string' THEN
          RAISE EXCEPTION 'Fruit Fusion sweetener must be a string' USING ERRCODE = '22023';
        END IF;
        v_sweetener := v_customisations ->> 'sweetener';
      END IF;

      IF v_sweetener IS DISTINCT FROM 'Honey'
         AND v_sweetener IS DISTINCT FROM 'Chocolate Syrup' THEN
        RAISE EXCEPTION 'Unavailable Fruit Fusion sweetener' USING ERRCODE = '22023';
      END IF;

      v_normalized_customisations := pg_catalog.jsonb_build_object(
        'addons', v_normalized_addons,
        'spread', v_spread,
        'sweetener', v_sweetener
      );
    ELSE
      IF v_customisations -> 'spread' IS NOT NULL
         OR v_customisations -> 'sweetener' IS NOT NULL THEN
        RAISE EXCEPTION 'Fruit Fusion customisations are not valid for this product'
          USING ERRCODE = '22023';
      END IF;

      v_normalized_customisations := pg_catalog.jsonb_build_object(
        'addons', v_normalized_addons
      );
    END IF;

    v_expected_unit_price := v_base_price::numeric + v_addon_total;
    IF v_expected_unit_price < 1
       OR v_expected_unit_price > 9223372036854775807::numeric THEN
      RAISE EXCEPTION 'Order item unit price exceeds supported range'
        USING ERRCODE = '22003';
    END IF;

    v_subtotal := v_subtotal
      + v_quantity_numeric * v_expected_unit_price;
    IF v_subtotal > 9223372036854775807 THEN
      RAISE EXCEPTION 'Order total exceeds supported range' USING ERRCODE = '22003';
    END IF;

    v_validated_items := v_validated_items || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'item_name', v_canonical_name,
        'quantity', v_quantity,
        'unit_price_paise', v_expected_unit_price::bigint,
        'customisations', v_normalized_customisations
      )
    );
  END LOOP;

  INSERT INTO public.orders AS new_order (
    customer_id,
    customer_name,
    customer_phone,
    fulfillment_type,
    delivery_address,
    payment_method,
    payment_status,
    subtotal_paise,
    total_paise,
    preferred_time,
    customer_notes
  )
  VALUES (
    NULL,
    pg_catalog.btrim(p_customer_name),
    pg_catalog.btrim(p_customer_phone),
    p_fulfillment_type,
    CASE WHEN p_fulfillment_type = 'delivery'
      THEN pg_catalog.btrim(p_delivery_address)
      ELSE NULL
    END,
    p_payment_method,
    p_payment_status,
    v_subtotal::bigint,
    v_subtotal::bigint,
    NULLIF(pg_catalog.btrim(p_preferred_time), ''),
    NULLIF(pg_catalog.btrim(p_customer_notes), '')
  )
  RETURNING new_order.id, new_order.order_number
  INTO v_order_id, v_order_number;

  INSERT INTO public.order_items (
    order_id,
    item_name,
    quantity,
    unit_price_paise,
    customisations
  )
  SELECT
    v_order_id,
    entry.item ->> 'item_name',
    (entry.item ->> 'quantity')::integer,
    (entry.item ->> 'unit_price_paise')::bigint,
    entry.item -> 'customisations'
  FROM pg_catalog.jsonb_array_elements(v_validated_items) AS entry(item);

  RETURN QUERY
  SELECT v_order_id, v_order_number, v_subtotal::bigint, v_subtotal::bigint;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_guest_order(
  text, text, text, text, text, text, text, text, jsonb
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.create_guest_order(
  text, text, text, text, text, text, text, text, jsonb
) TO service_role;

COMMIT;
