# A Piece Of Cake

Full-stack bakery ordering app built with Node.js, Express, Supabase Postgres in production, and SQLite for local development.

## Local development

1. Install Node.js 26 and run `npm install`.
2. Copy `.env.example` to `.env`. Set a manager email and a private password of at least 16 characters.
3. Keep `DATABASE_URL` empty to use the local `bakery.db`, or set it to a Supabase Postgres connection string to use Supabase locally.
4. Run `npm run dev` and open <http://localhost:3000>.

Customers can register from the sign-in dialog. Manager accounts are created from `MANAGER_EMAIL` and `MANAGER_PASSWORD`; manager registration is not public. The configured manager password is synchronized on the first database-backed API request.

The old built-in demo manager/customer credentials are disabled when the database initializes. Configure your own manager credentials in `.env` before signing in as a manager.

## Vercel and Supabase setup

SQLite files and in-memory sessions are not persistent in Vercel Functions. Production must use Supabase Postgres and the persistent session table provided by the app.

In Supabase, open your project and choose **Connect → Transaction pooler** to get its Postgres connection string (port 6543), which is intended for serverless deployments. A direct Supabase endpoint can time out from a serverless function when it is IPv6-only; the transaction pooler is the recommended Vercel endpoint. Then, in the Vercel project settings, add these environment variables for every environment you use:

- `DATABASE_URL`: Supabase Postgres transaction-pooler connection string. It takes precedence over `POSTGRES_URL`.
- `POSTGRES_URL`: supported as a fallback if `DATABASE_URL` is not set.
- `SESSION_SECRET`: a unique random secret of at least 32 characters.
- `MANAGER_EMAIL`: the manager sign-in email.
- `MANAGER_PASSWORD`: a private password between 16 and 72 characters.

Do not commit `.env` or paste private keys/passwords into chat. The schema and initial menu are created lazily on the first API request that needs the database. Concurrent requests share one initialization attempt; failed attempts can retry after a short cooldown. Schema setup and manager provisioning are protected by a transaction-scoped PostgreSQL advisory lock, which works with Supabase transaction pooling.

The app connects to Supabase Postgres using the server-side connection string; do not expose it in browser code. Changing from another database does not copy its existing users or orders. The Supabase database starts with the app schema and initial menu.

If Vercel logs report a certificate-chain error, download the CA certificate from **Supabase → Database Settings → SSL Configuration** and add it as the optional `DATABASE_SSL_CA` environment variable in Vercel. Keep certificate verification enabled; do not disable TLS verification. After changing environment variables, redeploy so the new values are applied.

Vercel serves files in `public/` through its CDN. The Express function handles dynamic requests; opening the home page and static assets does not initialize or connect to the database. Database failure logs include only a safe error code, endpoint category, and whether a CA certificate is configured—not a URL or credentials.

## Orders, delivery, and payments

- Customers can register, sign in, retain a cart across page refreshes, and place pickup or delivery requests.
- Delivery requests include the address. The manager confirms serviceability, any delivery fee, and the payment method before accepting.
- Pickup supports cash or UPI at pickup. Delivery payment is arranged with the manager.
- Payments are recorded manually; the manager marks them unpaid, paid, or refunded. No online payment gateway or automatic payment verification is enabled.
- Customers can view a status timeline for their own orders. The page refreshes order status automatically while the tracking view is open.
- Managers can review orders, set delivery charges, update order progress, record payment status, and manage prices and availability.

Delivery dispatch, driver tracking, email/WhatsApp notifications, and online payments require separate third-party services and are not enabled.
