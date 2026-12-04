# A Piece Of Cake

Full-stack bakery ordering app built with Node.js, Express, Supabase Postgres in production, and SQLite for local development.

## Local development

1. Install Node.js 26 and run `npm install`.
2. Copy `.env.example` to `.env`. Set a manager email and a private password of at least 16 characters.
3. Keep `DATABASE_URL` empty to use the local `bakery.db`, or set it to a Supabase Postgres connection string to use Supabase locally.
4. Run `npm run dev` and open <http://localhost:3000>.

Customers can register from the sign-in dialog. Manager accounts are created from `MANAGER_EMAIL` and `MANAGER_PASSWORD`; manager registration is not public. The configured manager password is synchronized when the server starts.

The old built-in demo manager/customer credentials are disabled at startup. Configure your own manager credentials in `.env` before signing in as a manager.

## Vercel and Supabase setup

SQLite files and in-memory sessions are not persistent in Vercel Functions. Production must use Supabase Postgres and the persistent session table provided by the app.

In Supabase, open your project and choose **Connect → Transaction pooler** to get its Postgres connection string (port 6543), which is intended for serverless deployments. Then, in the Vercel project settings, add these environment variables for every environment you use:

- `DATABASE_URL`: Supabase Postgres pooler connection string.
- `SESSION_SECRET`: a unique random secret of at least 32 characters.
- `MANAGER_EMAIL`: the manager sign-in email.
- `MANAGER_PASSWORD`: a private password between 16 and 72 characters.

Do not commit `.env` or paste private keys/passwords into chat. The schema and initial menu are created automatically when the API first connects. If the required Vercel variables are missing, the frontend remains available but the API responds with a setup error.

The app connects directly to Supabase Postgres using the server-side `DATABASE_URL`; do not expose this connection string in browser code. Changing from another database does not copy its existing users or orders. The Supabase database starts with the app schema and initial menu.

If Vercel logs report a certificate-chain error, download the CA certificate from **Supabase → Database Settings → SSL Configuration** and add it as the optional `DATABASE_SSL_CA` environment variable in Vercel. Keep certificate verification enabled; do not disable TLS verification. After changing environment variables, redeploy so the new values are applied.

## Orders, delivery, and payments

- Customers can register, sign in, retain a cart across page refreshes, and place pickup or delivery requests.
- Delivery requests include the address. The manager confirms serviceability, any delivery fee, and the payment method before accepting.
- Pickup supports cash or UPI at pickup. Delivery payment is arranged with the manager.
- Payments are recorded manually; the manager marks them unpaid, paid, or refunded. No online payment gateway or automatic payment verification is enabled.
- Customers can view a status timeline for their own orders. The page refreshes order status automatically while the tracking view is open.
- Managers can review orders, set delivery charges, update order progress, record payment status, and manage prices and availability.

Delivery dispatch, driver tracking, email/WhatsApp notifications, and online payments require separate third-party services and are not enabled.
