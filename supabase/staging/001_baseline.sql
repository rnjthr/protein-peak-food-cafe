-- Staging-only baseline for a new Supabase project.
-- Apply before the timestamped guest-order migrations.

BEGIN;

CREATE TABLE public.customers (
  id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  full_name text NOT NULL,
  phone text UNIQUE,
  created_at timestamptz DEFAULT pg_catalog.now()
);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'customer'
    CONSTRAINT profiles_role_check CHECK (role IN ('customer', 'admin')),
  created_at timestamptz DEFAULT pg_catalog.now()
);

CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  customer_id uuid REFERENCES public.customers (id) ON DELETE SET NULL,
  customer_name text NOT NULL,
  customer_phone text NOT NULL,
  fulfillment_type text NOT NULL
    CONSTRAINT orders_fulfillment_type_check
      CHECK (fulfillment_type IN ('pickup', 'delivery')),
  delivery_address text,
  payment_method text NOT NULL
    CONSTRAINT orders_payment_method_check
      CHECK (payment_method IN ('online', 'cash_on_pickup')),
  payment_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT orders_payment_status_check
      CHECK (payment_status IN ('pending', 'paid', 'failed', 'refunded', 'cash_due')),
  order_status text NOT NULL DEFAULT 'pending'
    CONSTRAINT orders_order_status_check
      CHECK (order_status IN ('pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled')),
  subtotal_paise bigint NOT NULL
    CONSTRAINT orders_subtotal_paise_check CHECK (subtotal_paise >= 0),
  total_paise bigint NOT NULL
    CONSTRAINT orders_total_paise_check CHECK (total_paise >= 0),
  created_at timestamptz DEFAULT pg_catalog.now(),
  updated_at timestamptz DEFAULT pg_catalog.now()
);

CREATE TABLE public.order_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders (id) ON DELETE CASCADE,
  item_name text NOT NULL,
  quantity integer NOT NULL
    CONSTRAINT order_items_quantity_check CHECK (quantity > 0),
  unit_price_paise bigint NOT NULL
    CONSTRAINT order_items_unit_price_paise_check CHECK (unit_price_paise >= 0),
  customisations jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT pg_catalog.now()
);

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders (id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'razorpay',
  provider_order_id text,
  provider_payment_id text UNIQUE,
  amount_paise bigint NOT NULL
    CONSTRAINT payments_amount_paise_check CHECK (amount_paise >= 0),
  payment_method text NOT NULL
    CONSTRAINT payments_payment_method_check
      CHECK (payment_method IN ('upi', 'card', 'cash_on_pickup')),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT payments_status_check
      CHECK (status IN ('pending', 'paid', 'failed', 'refunded', 'cash_due')),
  created_at timestamptz DEFAULT pg_catalog.now(),
  updated_at timestamptz DEFAULT pg_catalog.now()
);

CREATE INDEX idx_order_items_order_id
  ON public.order_items (order_id);
CREATE INDEX idx_orders_created_at
  ON public.orders (created_at DESC);
CREATE INDEX idx_orders_customer_id
  ON public.orders (customer_id);
CREATE INDEX idx_payments_order_id
  ON public.payments (order_id);

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles AS profile
    WHERE profile.id = auth.uid()
      AND profile.role = 'admin'
  );
$function$;

ALTER FUNCTION public.is_admin() OWNER TO postgres;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated;

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

CREATE POLICY customers_select_self_or_admin
  ON public.customers
  FOR SELECT
  TO authenticated
  USING (id = (SELECT auth.uid()) OR (SELECT public.is_admin()));

CREATE POLICY profiles_select_self_or_admin
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (id = (SELECT auth.uid()) OR (SELECT public.is_admin()));

CREATE POLICY orders_select_owner_or_admin
  ON public.orders
  FOR SELECT
  TO authenticated
  USING (customer_id = (SELECT auth.uid()) OR (SELECT public.is_admin()));

CREATE POLICY order_items_select_owner_or_admin
  ON public.order_items
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.orders AS customer_order
      WHERE customer_order.id = order_items.order_id
        AND (
          customer_order.customer_id = (SELECT auth.uid())
          OR (SELECT public.is_admin())
        )
    )
  );

CREATE POLICY payments_select_owner_or_admin
  ON public.payments
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.orders AS customer_order
      WHERE customer_order.id = payments.order_id
        AND (
          customer_order.customer_id = (SELECT auth.uid())
          OR (SELECT public.is_admin())
        )
    )
  );

REVOKE CREATE ON SCHEMA public FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA public TO authenticated, service_role;

REVOKE ALL ON TABLE
  public.customers,
  public.profiles,
  public.orders,
  public.order_items,
  public.payments
FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT ON TABLE
  public.customers,
  public.profiles,
  public.orders,
  public.order_items,
  public.payments
TO authenticated;

GRANT SELECT ON TABLE public.customers TO service_role;

COMMIT;
