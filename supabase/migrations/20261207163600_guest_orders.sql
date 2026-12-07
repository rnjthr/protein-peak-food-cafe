BEGIN;

LOCK TABLE public.orders IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS preferred_time text,
  ADD COLUMN IF NOT EXISTS customer_notes text;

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
  v_subtotal numeric;
BEGIN
  IF p_customer_name IS NULL OR pg_catalog.btrim(p_customer_name) = '' THEN
    RAISE EXCEPTION 'Customer name is required' USING ERRCODE = '22023';
  END IF;

  IF p_customer_phone IS NULL OR pg_catalog.btrim(p_customer_phone) = '' THEN
    RAISE EXCEPTION 'Customer phone is required' USING ERRCODE = '22023';
  END IF;

  IF p_fulfillment_type NOT IN ('pickup', 'delivery') THEN
    RAISE EXCEPTION 'Invalid fulfillment type' USING ERRCODE = '22023';
  END IF;

  IF p_fulfillment_type = 'delivery'
     AND (p_delivery_address IS NULL OR pg_catalog.btrim(p_delivery_address) = '') THEN
    RAISE EXCEPTION 'Delivery address is required' USING ERRCODE = '22023';
  END IF;

  IF (p_fulfillment_type = 'pickup'
      AND (p_payment_method <> 'cash_on_pickup' OR p_payment_status <> 'cash_due'))
     OR (p_fulfillment_type = 'delivery'
      AND (p_payment_method <> 'online' OR p_payment_status <> 'pending')) THEN
    RAISE EXCEPTION 'Invalid payment state for fulfillment type' USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL
     OR pg_catalog.jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'At least one order item is required' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'At least one order item is required' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.jsonb_array_elements(p_items) AS entry(item)
    WHERE pg_catalog.jsonb_typeof(entry.item) <> 'object'
       OR COALESCE((entry.item ->> 'item_name') IS NULL, true)
       OR pg_catalog.btrim(entry.item ->> 'item_name') = ''
       OR COALESCE((entry.item ->> 'quantity') !~ '^[1-9][0-9]*$', true)
       OR COALESCE((entry.item ->> 'unit_price_paise') !~ '^(0|[1-9][0-9]*)$', true)
       OR pg_catalog.jsonb_typeof(entry.item -> 'customisations') IS DISTINCT FROM 'object'
       OR (entry.item ->> 'quantity')::numeric > 2147483647
       OR (entry.item ->> 'unit_price_paise')::numeric > 9223372036854775807
  ) THEN
    RAISE EXCEPTION 'Invalid order item data' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(
    pg_catalog.sum(
      (entry.item ->> 'quantity')::numeric
      * (entry.item ->> 'unit_price_paise')::numeric
    ),
    0
  )
  INTO v_subtotal
  FROM pg_catalog.jsonb_array_elements(p_items) AS entry(item);

  IF v_subtotal > 9223372036854775807 THEN
    RAISE EXCEPTION 'Order total exceeds supported range' USING ERRCODE = '22003';
  END IF;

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
  FROM pg_catalog.jsonb_array_elements(p_items) AS entry(item);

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
