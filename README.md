# POP Power of Protein

Website and ordering backend for **POP Power of Protein** (short name: **POP**).

The Vercel project is `pop-power-of-protein`. It was renamed from
`protein-peak-food-cafe`; the project ID did not change. Deployments made before
the rename keep their old `protein-peak-food-cafe-*` URLs. The local folder name
also still carries the former name.

The website is a static HTML/CSS/JavaScript site. `npm run build` copies
`index.html`, `admin.html` and the files in `public/` into `dist/` and bundles the
admin page script. Files in `public/` are served from the site root, so pages
reference them as `./<file>` (for example `./pop-logo.png`). The archived
former-brand logo `public/Protein peak logo.svg` is kept in the repository but is
never deployed. Serverless functions live in `api/`.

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

The website checkout's **Place order** button submits the cart to
`POST /api/orders`. The browser sends only product IDs, quantities and chosen
options; the server checks them against its catalogue
([`lib/order-catalog.js`](./lib/order-catalog.js)), works out product, add-on
and order prices itself, and creates the order through the `create_guest_order`
RPC, which also prices items from its own catalogue. The customer sees the order
number on success. If the order is rejected, fails or times out, the cart is
kept and an error explains whether the order status is uncertain.

**Place order on WhatsApp** is a separate fallback the customer chooses. It
opens WhatsApp with a pre-filled order message (items, quantities, add-ons, the
total, and the customer's details) addressed to POP's business number, which is
set once in the `WA` constant in [`index.html`](./index.html). It does not call
the API or create a database order. If an earlier online attempt has an
uncertain status, the customer is warned about possible duplicates before
WhatsApp opens. Razorpay is not integrated.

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

The Vercel project is `pop-power-of-protein` in the `ranjith-002a` team.
`vercel.json` runs `npm ci` and `npm run build` and serves `dist/`.

1. Environment variables are scoped per environment: Production points at the
   MAIN Supabase project; Preview and Development point at STAGING. Set
   `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`
   for each environment in the Vercel project settings.
2. Git-triggered deployments are disabled; deployments are made with the
   Vercel CLI.
3. Preview deployments get URLs of the form
   `https://pop-power-of-protein-<hash>-ranjith-002a.vercel.app`. The STAGING
   Supabase Auth redirect allow-list must include
   `https://pop-power-of-protein-*-ranjith-002a.vercel.app/admin.html` for
   admin password recovery to work on Previews.
4. Redeploy after adding or changing environment variables.
5. Verify the deployed site and request `https://<your-domain>/api/health`.

`.env.local` is excluded from Git. Keep server secrets out of source control.
