# Protein Peak Food Cafe

The existing website remains a static HTML/CSS/JavaScript site. Vercel serves
`index.html` and the files in `public/`; serverless functions live in `api/`.

## Local setup

1. Install Node.js (LTS) and npm.
2. Install the project dependencies:

   ```sh
   npm install
   ```

3. Configure `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and
   `SUPABASE_SERVICE_ROLE_KEY` in the local server environment (for example,
   `.env.local`) and in Vercel's server environment. Keep the service-role key
   server-side only; never add it to browser code or expose it in responses.
4. Start the website and API with the Vercel CLI:

   ```sh
   npx vercel dev
   ```

5. Open `http://localhost:3000` for the website and request
   `http://localhost:3000/api/health` for the configuration check.

The publishable key is intended for use with Supabase's public client. Never put
a Supabase secret/service-role key in the browser or commit private credentials.

## Guest orders

`POST /api/orders` validates guest checkout data against the server-side copy of
the eight orderable products and calculates prices in paise. It inserts the
order and its items through the atomic `create_guest_order` database function.
Guest orders use `customer_id = NULL`; no Supabase Auth account or customer
record is created. Pickup orders are stored as `cash_on_pickup` / `cash_due`;
delivery orders are stored as `online` / `pending`. No payment is processed or
marked paid, and delivery charges remain zero.

The current frontend checkout still submits orders through WhatsApp and does
not call this API. Razorpay is not integrated.

The request body uses `customer: { name, phone }`,
`fulfillment: { type, address?, preferredTime? }`, optional `notes`, and
`items: [{ productId, quantity, options? }]`. Use the product IDs and option
names from the current menu; for example, Fruit Fusion supports `spread`,
`sweetener`, and an `addons` array. Prices and totals supplied by clients are
ignored.

Before enabling the endpoint, review and manually apply
[`supabase/migrations/20261207163600_guest_orders.sql`](./supabase/migrations/20261207163600_guest_orders.sql)
once to the existing Supabase database. The migration runs transactionally,
locks `public.orders`, adds the preferred-time and customer-notes columns, and
installs the `create_guest_order` RPC. The RPC inserts an order and its items
atomically; its execution is revoked from `PUBLIC`, `anon`, and `authenticated`,
and granted to `service_role`. Existing RLS policies are not changed.

The migration leaves `public.orders.order_number` and its existing identity
sequence untouched. PostgreSQL generates each order number through that
identity column; the migration does not create or initialize a regular sequence
or set a column default. The migration is not run automatically by this project.

Run the automated tests with:

```sh
npm test
```

## Deploy to Vercel

1. Import this repository into Vercel and deploy it as a static site with its
   `api/` functions.
2. In the Vercel project settings, add `SUPABASE_URL`,
   `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` as server
   environment variables.
3. Redeploy after adding or changing environment variables.
4. Verify the deployed site and request `https://<your-domain>/api/health`.

`.env.local` is excluded from Git. Keep server secrets out of source control.
