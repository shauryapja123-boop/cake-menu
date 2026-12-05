const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Pool } = require('pg');
const path = require('path');
const { createLazyInitializer } = require('./lib/lazy-initializer');

const app = express();
const isVercel = Boolean(process.env.VERCEL);
const isProduction = isVercel || process.env.NODE_ENV === 'production';
const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const databaseSslCa = process.env.DATABASE_SSL_CA
  ? process.env.DATABASE_SSL_CA.replace(/\\n/g, '\n')
  : null;
const poolOptions = databaseUrl
  ? {
      connectionString: databaseUrl,
      max: 1,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    }
  : null;
let pool = null;
let sqlite = null;
const productionConfigErrors = [];

if (isProduction && !databaseUrl) productionConfigErrors.push('DATABASE_URL or POSTGRES_URL');
if (isProduction && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32)) {
  productionConfigErrors.push('SESSION_SECRET (at least 32 characters)');
}
if (isProduction && (!process.env.MANAGER_EMAIL || !process.env.MANAGER_PASSWORD)) {
  productionConfigErrors.push('MANAGER_EMAIL and MANAGER_PASSWORD');
}

if (isVercel) app.set('trust proxy', 1);
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '100kb' }));

function getDatabaseEndpointKind() {
  if (!databaseUrl) return 'unconfigured';
  try {
    const hostname = new URL(databaseUrl).hostname.toLowerCase();
    if (hostname.endsWith('.pooler.supabase.com')) return 'supabase-pooler';
    if (hostname.endsWith('.supabase.co')) return 'supabase-direct';
    return 'custom-postgres';
  } catch {
    return 'invalid-url';
  }
}

function logDatabaseFailure(stage, error) {
  const code = error && typeof error.code === 'string' && /^[A-Z0-9_-]{1,48}$/i.test(error.code)
    ? error.code
    : 'UNKNOWN';
  const name = error && typeof error.name === 'string' && /^[A-Za-z]+Error$/.test(error.name)
    ? error.name
    : 'Error';
  console.error('Bakery database failure', {
    stage,
    code,
    name,
    endpoint: getDatabaseEndpointKind(),
    sslCaConfigured: Boolean(databaseSslCa)
  });
}

function createSql(execute) {
  return async (strings, ...values) => {
    let text = strings[0];
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1]}`;
    }
    const result = await execute(text, values);
    return result.rows;
  };
}

function createPoolOptions() {
  const options = { ...poolOptions };
  if (databaseSslCa) {
    const connectionUrl = new URL(databaseUrl);
    for (const option of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) {
      connectionUrl.searchParams.delete(option);
    }
    options.connectionString = connectionUrl.toString();
    options.ssl = { ca: databaseSslCa, rejectUnauthorized: true };
  }
  return options;
}

function getPool() {
  if (!pool && poolOptions) {
    pool = new Pool(createPoolOptions());
    pool.on('error', error => logDatabaseFailure('idle-pool', error));
  }
  return pool;
}

const sql = databaseUrl
  ? createSql((text, values) => getPool().query(text, values))
  : null;

function getSqlite() {
  if (!sqlite) {
    sqlite = new Database(process.env.SQLITE_PATH || path.join(__dirname, 'bakery.db'));
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
  }
  return sqlite;
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const asyncRoute = handler => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const menuSeed = [
  ...['Magical Unicorn & Rainbow', 'Chocolate Truffle Rosette', 'BMW Sports Edition', 'Fresh Tropical Fruit Delight', 'Cherry Blossom Square', 'Pastel Layered Superhero', 'Red Velvet Celebration Cake', 'Unicorn & Rainbow Cake']
    .map(name => ({ name, category: 'Cakes', variants: { '500g': 490, '1 kg': 980 } })),
  ...['Choco Chip', 'Tutti Frutti', 'Vanilla', 'Double Chocolate']
    .map(name => ({ name: `${name} Muffin`, category: 'Muffins', variants: { '50g': 30, '100g': 60 } })),
  { name: 'Dry Fruit Plum Cake', category: 'Plum Cakes', variants: { '200g': 250, '300g': 270, '500g': 380 } },
  { name: 'Fudgy Chocolate Brownie', category: 'Brownies', variants: { '100g': 50 } },
  { name: 'Tea + Muffin', category: 'Cafe Combos', variants: { '50g muffin': 50, '100g muffin': 80 } },
  { name: 'Coffee + Muffin', category: 'Cafe Combos', variants: { '50g muffin': 50, '100g muffin': 80 } }
];

const nextStatuses = {
  Pending: ['Confirmed', 'Rejected'],
  Confirmed: ['Preparing', 'Rejected'],
  Preparing: ['Ready for pickup', 'Out for delivery', 'Rejected'],
  'Ready for pickup': ['Completed'],
  'Out for delivery': ['Delivered', 'Rejected'],
  Delivered: [],
  Completed: [],
  Rejected: []
};

function parseJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value;
  return JSON.parse(value);
}

function ensureSqliteColumn(table, column, definition) {
  const columns = sqlite.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
  if (!columns.includes(column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

async function seedManager(query = sql) {
  const email = String(process.env.MANAGER_EMAIL || '').trim().toLowerCase();
  const password = process.env.MANAGER_PASSWORD || '';
  if (Boolean(email) !== Boolean(password)) {
    throw new Error('Configure both MANAGER_EMAIL and MANAGER_PASSWORD.');
  }
  if (email) {
    if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 16 || password.length > 72) {
      throw new Error('MANAGER_EMAIL must be valid and MANAGER_PASSWORD must be 16–72 characters.');
    }

    const existing = sql
      ? (await query`SELECT id, password FROM users WHERE email = ${email} LIMIT 1`)[0]
      : sqlite.prepare('SELECT id, password FROM users WHERE email = ?').get(email);
    const passwordHash = existing && await bcrypt.compare(password, existing.password)
      ? existing.password
      : await bcrypt.hash(password, 12);
    if (!existing) {
      if (sql) {
        await query`INSERT INTO users (email, name, password, role) VALUES (${email}, 'Store Manager', ${passwordHash}, 'manager') ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, password = EXCLUDED.password, role = EXCLUDED.role`;
      } else {
        sqlite.prepare('INSERT INTO users (email, name, password, role) VALUES (?, ?, ?, ?)')
          .run(email, 'Store Manager', passwordHash, 'manager');
      }
    } else {
      if (sql) {
        await query`UPDATE users SET name = 'Store Manager', password = ${passwordHash}, role = 'manager' WHERE id = ${existing.id}`;
      } else {
        sqlite.prepare('UPDATE users SET name = ?, password = ?, role = ? WHERE id = ?')
          .run('Store Manager', passwordHash, 'manager', existing.id);
      }
    }
  }

  const allManagers = sql
    ? await query`SELECT email FROM users WHERE role = 'manager'`
    : sqlite.prepare('SELECT email FROM users WHERE role = ?').all('manager');
  for (const manager of allManagers.filter(row => row.email !== email)) {
    const inaccessiblePassword = await bcrypt.hash(crypto.randomBytes(48).toString('base64url'), 12);
    if (sql) await query`UPDATE users SET role = 'customer', password = ${inaccessiblePassword} WHERE email = ${manager.email}`;
    else sqlite.prepare('UPDATE users SET role = ?, password = ? WHERE email = ?')
      .run('customer', inaccessiblePassword, manager.email);
  }

  for (const demoEmail of ['customer@apieceofcake.local', 'manager@apieceofcake.local']) {
    if (demoEmail === email) continue;
    const inaccessiblePassword = await bcrypt.hash(crypto.randomBytes(48).toString('base64url'), 12);
    if (sql) await query`UPDATE users SET password = ${inaccessiblePassword}, role = CASE WHEN role = 'manager' THEN 'customer' ELSE role END WHERE email = ${demoEmail}`;
    else sqlite.prepare("UPDATE users SET password = ?, role = CASE WHEN role = 'manager' THEN 'customer' ELSE role END WHERE email = ?")
      .run(inaccessiblePassword, demoEmail);
  }
}

async function initializeDatabase(query = sql) {
  if (!sql) {
    if (isProduction) throw new Error('Production database is not configured.');
    getSqlite();
  }

  if (sql) {
    await query`CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer')`;
    await query`CREATE TABLE IF NOT EXISTS products (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, variants JSONB NOT NULL, available BOOLEAN NOT NULL DEFAULT TRUE)`;
    await query`CREATE TABLE IF NOT EXISTS orders (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), items JSONB NOT NULL, total INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'Pending', details JSONB NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP, fulfillment TEXT NOT NULL DEFAULT 'pickup', address JSONB, payment_method TEXT NOT NULL DEFAULT 'cash_at_pickup', payment_status TEXT NOT NULL DEFAULT 'unpaid', delivery_fee INTEGER NOT NULL DEFAULT 0)`;
    await query`ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfillment TEXT NOT NULL DEFAULT 'pickup'`;
    await query`ALTER TABLE orders ADD COLUMN IF NOT EXISTS address JSONB`;
    await query`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'cash_at_pickup'`;
    await query`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid'`;
    await query`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee INTEGER NOT NULL DEFAULT 0`;
    await query`CREATE TABLE IF NOT EXISTS order_events (id BIGSERIAL PRIMARY KEY, order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, event_type TEXT NOT NULL, status TEXT, payment_status TEXT, note TEXT, actor_id BIGINT REFERENCES users(id), created TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP)`;
    await query`CREATE TABLE IF NOT EXISTS user_sessions (sid TEXT PRIMARY KEY, sess JSONB NOT NULL, expire TIMESTAMPTZ NOT NULL)`;
    await query`CREATE UNIQUE INDEX IF NOT EXISTS products_name_idx ON products(name)`;
    await query`CREATE INDEX IF NOT EXISTS orders_user_id_idx ON orders(user_id, id DESC)`;
    await query`CREATE INDEX IF NOT EXISTS order_events_order_id_idx ON order_events(order_id, id)`;
    await query`CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions(expire)`;
    await query`UPDATE orders SET status = 'Confirmed' WHERE status = 'Accepted'`;
    await query`UPDATE orders SET status = 'Ready for pickup' WHERE status = 'Ready' AND fulfillment = 'pickup'`;
    await query`INSERT INTO order_events (order_id, event_type, status, note, actor_id) SELECT o.id, 'status', o.status, 'Existing order', o.user_id FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id)`;
    await query`DELETE FROM user_sessions WHERE expire < CURRENT_TIMESTAMP`;
  } else {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, password TEXT, role TEXT);
      CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY, name TEXT, category TEXT, variants TEXT, available INTEGER DEFAULT 1);
      CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, user_id INTEGER, items TEXT, total INTEGER, status TEXT, details TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS order_events (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, event_type TEXT NOT NULL, status TEXT, payment_status TEXT, note TEXT, actor_id INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS user_sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expire TEXT NOT NULL);
    `);
    ensureSqliteColumn('orders', 'fulfillment', "TEXT NOT NULL DEFAULT 'pickup'");
    ensureSqliteColumn('orders', 'address', 'TEXT');
    ensureSqliteColumn('orders', 'payment_method', "TEXT NOT NULL DEFAULT 'cash_at_pickup'");
    ensureSqliteColumn('orders', 'payment_status', "TEXT NOT NULL DEFAULT 'unpaid'");
    ensureSqliteColumn('orders', 'delivery_fee', 'INTEGER NOT NULL DEFAULT 0');
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS orders_user_id_idx ON orders(user_id, id DESC);
      CREATE INDEX IF NOT EXISTS order_events_order_id_idx ON order_events(order_id, id);
      CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions(expire);
      CREATE UNIQUE INDEX IF NOT EXISTS products_name_idx ON products(name);
      UPDATE orders SET status = 'Confirmed' WHERE status = 'Accepted';
      UPDATE orders SET status = 'Ready for pickup' WHERE status = 'Ready' AND fulfillment = 'pickup';
      INSERT INTO order_events (order_id, event_type, status, note, actor_id)
        SELECT o.id, 'status', o.status, 'Existing order', o.user_id FROM orders o
        WHERE NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id);
      DELETE FROM user_sessions WHERE expire < datetime('now');
    `);
  }

  const existingProducts = sql
    ? await query`SELECT id FROM products LIMIT 1`
    : sqlite.prepare('SELECT id FROM products LIMIT 1').all();
  if (!existingProducts.length) {
    for (const product of menuSeed) {
      if (sql) {
        await query`INSERT INTO products (name, category, variants) VALUES (${product.name}, ${product.category}, ${JSON.stringify(product.variants)}::jsonb) ON CONFLICT (name) DO NOTHING`;
      } else {
        sqlite.prepare('INSERT INTO products (name, category, variants) VALUES (?, ?, ?)')
          .run(product.name, product.category, JSON.stringify(product.variants));
      }
    }
  }

  await seedManager(query);
}

async function initializePostgresDatabase() {
  const client = await getPool().connect();
  let transactionStarted = false;
  let releaseError = null;
  try {
    await client.query('BEGIN');
    transactionStarted = true;
    await client.query('SELECT pg_advisory_xact_lock(724092381234::bigint)');
    const transactionSql = createSql((text, values) => client.query(text, values));
    await initializeDatabase(transactionSql);
    await client.query('COMMIT');
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        releaseError = rollbackError;
        logDatabaseFailure('rollback', rollbackError);
      }
    } else {
      releaseError = error;
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

const databaseInitializer = createLazyInitializer(async () => {
  try {
    if (sql) await initializePostgresDatabase();
    else await initializeDatabase();
  } catch (error) {
    logDatabaseFailure('initialize', error);
    throw error;
  }
});

class DatabaseSessionStore extends session.Store {
  get(sid, callback) {
    this.call(() => this.getSession(sid), callback);
  }

  set(sid, sess, callback) {
    this.call(() => this.setSession(sid, sess), callback);
  }

  destroy(sid, callback) {
    this.call(() => this.deleteSession(sid), callback);
  }

  touch(sid, sess, callback) {
    this.call(() => this.touchSession(sid, sess), callback);
  }

  call(operation, callback) {
    operation().then(result => callback && callback(null, result))
      .catch(error => {
        if (callback) callback(error);
        else logDatabaseFailure('session-store', error);
      });
  }

  async getSession(sid) {
    if (sql) {
      const rows = await sql`SELECT sess FROM user_sessions WHERE sid = ${sid} AND expire > CURRENT_TIMESTAMP LIMIT 1`;
      return rows[0] ? parseJson(rows[0].sess, null) : null;
    }
    const row = sqlite.prepare("SELECT sess FROM user_sessions WHERE sid = ? AND expire > datetime('now')").get(sid);
    return row ? parseJson(row.sess, null) : null;
  }

  async setSession(sid, sess) {
    const expiry = sessionExpiry(sess);
    const serialized = JSON.stringify(sess);
    if (sql) {
      await sql`INSERT INTO user_sessions (sid, sess, expire) VALUES (${sid}, ${serialized}::jsonb, ${expiry}) ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`;
    } else {
      sqlite.prepare('INSERT INTO user_sessions (sid, sess, expire) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire')
        .run(sid, serialized, expiry);
    }
  }

  async deleteSession(sid) {
    if (sql) await sql`DELETE FROM user_sessions WHERE sid = ${sid}`;
    else sqlite.prepare('DELETE FROM user_sessions WHERE sid = ?').run(sid);
  }

  async touchSession(sid, sess) {
    const expiry = sessionExpiry(sess);
    if (sql) await sql`UPDATE user_sessions SET expire = ${expiry} WHERE sid = ${sid}`;
    else sqlite.prepare('UPDATE user_sessions SET expire = ? WHERE sid = ?').run(expiry, sid);
  }
}

function sessionExpiry(sess) {
  const expires = sess.cookie && sess.cookie.expires;
  const expiry = expires
    ? new Date(expires)
    : new Date(Date.now() + (Number(sess.cookie && sess.cookie.maxAge) || 86400000));
  if (sql) return expiry.toISOString();
  return expiry.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function databaseGate(req, res, next) {
  if (productionConfigErrors.length) {
    return res.status(503).json({
      error: `Order service setup is incomplete. Configure: ${productionConfigErrors.join(', ')}.`
    });
  }
  databaseInitializer.initialize().then(
    () => next(),
    () => res.status(503).json({ error: 'Order service database is unavailable. Check the deployment database configuration.' })
  );
}

app.use('/api', databaseGate);
app.use('/api', session({
  store: sql || !isProduction ? new DatabaseSessionStore() : undefined,
  secret: process.env.SESSION_SECRET || 'local-development-session-secret-not-for-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    maxAge: 24 * 60 * 60 * 1000
  }
}));
app.use('/api', (req, res, next) => {
  if (!['GET', 'HEAD'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: 'JSON requests are required.' });
  }
  if (!['GET', 'HEAD'].includes(req.method) &&
      (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) {
    return res.status(400).json({ error: 'Send a JSON object with the request.' });
  }
  next();
});

function requireAuth(role) {
  return (req, res, next) => {
    if (!req.session.user) return res.status(401).json({ error: 'Sign in to continue.' });
    if (role && req.session.user.role !== role) return res.status(403).json({ error: 'This action requires a manager account.' });
    next();
  };
}

function toPublicUser(user) {
  return { id: String(user.id), name: user.name, role: user.role };
}

async function findUser(email) {
  if (sql) return (await sql`SELECT id, email, name, password, role FROM users WHERE email = ${email} LIMIT 1`)[0] || null;
  return sqlite.prepare('SELECT id, email, name, password, role FROM users WHERE email = ?').get(email) || null;
}

async function createCustomer(email, name, passwordHash) {
  if (sql) {
    const rows = await sql`INSERT INTO users (email, name, password, role) VALUES (${email}, ${name}, ${passwordHash}, 'customer') RETURNING id, name, role`;
    return rows[0];
  }
  const result = sqlite.prepare('INSERT INTO users (email, name, password, role) VALUES (?, ?, ?, ?)')
    .run(email, name, passwordHash, 'customer');
  return { id: result.lastInsertRowid, name, role: 'customer' };
}

function regenerateSession(req, user) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(error => {
      if (error) return reject(error);
      req.session.user = toPublicUser(user);
      req.session.save(saveError => saveError ? reject(saveError) : resolve(req.session.user));
    });
  });
}

async function getProducts() {
  const rows = sql
    ? await sql`SELECT id, name, category, variants, available FROM products ORDER BY id`
    : sqlite.prepare('SELECT id, name, category, variants, available FROM products ORDER BY id').all();
  return rows.map(product => ({
    ...product,
    id: Number(product.id),
    variants: parseJson(product.variants, {}),
    available: Boolean(product.available)
  }));
}

async function getOrder(id) {
  if (sql) return (await sql`SELECT * FROM orders WHERE id = ${id} LIMIT 1`)[0] || null;
  return sqlite.prepare('SELECT * FROM orders WHERE id = ?').get(id) || null;
}

function normalizeEvent(event) {
  return {
    type: event.type || event.event_type,
    status: event.status || null,
    paymentStatus: event.paymentStatus || event.payment_status || null,
    note: event.note || '',
    created: event.created
  };
}

function normalizeOrder(row, managerView) {
  const order = {
    id: String(row.id),
    total: Number(row.total),
    status: row.status,
    fulfillment: row.fulfillment,
    deliveryFee: Number(row.delivery_fee || 0),
    paymentMethod: row.payment_method,
    paymentStatus: row.payment_status,
    created: row.created,
    items: parseJson(row.items, []),
    details: parseJson(row.details, {}),
    address: parseJson(row.address, null),
    events: parseJson(row.events, []).map(normalizeEvent)
  };
  if (managerView) {
    order.customerName = row.customer_name || order.details.name;
    order.customerEmail = row.customer_email;
    order.allowedStatuses = [row.status, ...(nextStatuses[row.status] || [])]
      .filter(status => status !== 'Ready for pickup' || order.fulfillment === 'pickup')
      .filter(status => status !== 'Out for delivery' && status !== 'Delivered' || order.fulfillment === 'delivery');
  }
  return order;
}

async function listOrders(user) {
  if (sql) {
    const rows = user.role === 'manager'
      ? await sql`SELECT o.*, u.name AS customer_name, u.email AS customer_email, COALESCE((SELECT json_agg(json_build_object('type', e.event_type, 'status', e.status, 'paymentStatus', e.payment_status, 'note', e.note, 'created', e.created) ORDER BY e.id) FROM order_events e WHERE e.order_id = o.id), '[]'::json) AS events FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 100`
      : await sql`SELECT o.*, NULL::text AS customer_name, NULL::text AS customer_email, COALESCE((SELECT json_agg(json_build_object('type', e.event_type, 'status', e.status, 'paymentStatus', e.payment_status, 'note', e.note, 'created', e.created) ORDER BY e.id) FROM order_events e WHERE e.order_id = o.id), '[]'::json) AS events FROM orders o WHERE o.user_id = ${user.id} ORDER BY o.id DESC LIMIT 100`;
    return rows.map(row => normalizeOrder(row, user.role === 'manager'));
  }

  const rows = user.role === 'manager'
    ? sqlite.prepare('SELECT o.*, u.name AS customer_name, u.email AS customer_email FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT 100').all()
    : sqlite.prepare('SELECT o.*, NULL AS customer_name, NULL AS customer_email FROM orders o WHERE o.user_id = ? ORDER BY o.id DESC LIMIT 100').all(user.id);
  return rows.map(row => normalizeOrder({
    ...row,
    events: sqlite.prepare('SELECT event_type AS type, status, payment_status AS paymentStatus, note, created FROM order_events WHERE order_id = ? ORDER BY id').all(row.id)
  }, user.role === 'manager'));
}

function validPhone(phone) {
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15;
}

async function insertOrder(order, user) {
  const itemsJson = JSON.stringify(order.items);
  const detailsJson = JSON.stringify(order.details);
  const addressJson = order.address == null ? null : JSON.stringify(order.address);
  if (sql) {
    const rows = await sql`
      WITH created AS (
        INSERT INTO orders (user_id, items, total, status, details, fulfillment, address, payment_method, payment_status, delivery_fee)
        VALUES (${user.id}::bigint, ${itemsJson}::jsonb, ${order.total}, 'Pending', ${detailsJson}::jsonb, ${order.fulfillment}, ${addressJson}::jsonb, ${order.paymentMethod}, 'unpaid', 0)
        RETURNING id, status
      )
      INSERT INTO order_events (order_id, event_type, status, note, actor_id)
      SELECT id, 'status', status, 'Order placed', ${user.id}::bigint FROM created
      RETURNING order_id AS id
    `;
    return String(rows[0].id);
  }

  const create = sqlite.transaction(() => {
    const result = sqlite.prepare('INSERT INTO orders (user_id, items, total, status, details, fulfillment, address, payment_method, payment_status, delivery_fee) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(user.id, itemsJson, order.total, 'Pending', detailsJson, order.fulfillment, addressJson, order.paymentMethod, 'unpaid', 0);
    sqlite.prepare('INSERT INTO order_events (order_id, event_type, status, note, actor_id) VALUES (?, ?, ?, ?, ?)')
      .run(result.lastInsertRowid, 'status', 'Pending', 'Order placed', user.id);
    return result.lastInsertRowid;
  });
  return String(create());
}

app.post('/api/register', asyncRoute(async (req, res) => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const password = req.body.password;
  if (!/^\S+@\S+\.\S+$/.test(email) || name.length < 2 || name.length > 100 || typeof password !== 'string' || password.length < 10 || password.length > 72) {
    throw new ApiError(400, 'Enter a valid email, a name (2–100 characters), and a password (10–72 characters).');
  }
  const passwordHash = await bcrypt.hash(password, 12);
  let user;
  try {
    user = await createCustomer(email, name, passwordHash);
  } catch (error) {
    if (error.code === '23505' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new ApiError(409, 'An account with that email already exists.');
    }
    throw error;
  }
  res.json(await regenerateSession(req, user));
}));

app.post('/api/login', asyncRoute(async (req, res) => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = req.body.password;
  const user = email ? await findUser(email) : null;
  if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.password)) {
    throw new ApiError(401, 'Email or password is incorrect.');
  }
  res.json(await regenerateSession(req, user));
}));

app.post('/api/logout', asyncRoute(async (req, res) => {
  if (!req.session) return res.json({ ok: true });
  await new Promise((resolve, reject) => req.session.destroy(error => error ? reject(error) : resolve()));
  res.clearCookie('connect.sid', { path: '/' });
  res.json({ ok: true });
}));

app.get('/api/me', (req, res) => res.json(req.session.user || null));

app.get('/api/products', asyncRoute(async (req, res) => res.json(await getProducts())));

app.post('/api/orders', requireAuth('customer'), asyncRoute(async (req, res) => {
  const { items, details, fulfillment = 'pickup', address } = req.body;
  if (!details || typeof details !== 'object' || Array.isArray(details)) {
    throw new ApiError(400, 'Enter your contact details.');
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    throw new ApiError(400, 'Your cart is empty or contains too many items.');
  }
  if (!['pickup', 'delivery'].includes(fulfillment)) {
    throw new ApiError(400, 'Choose pickup or delivery.');
  }
  const phone = typeof details?.phone === 'string' ? details.phone.trim() : '';
  if (!validPhone(phone)) throw new ApiError(400, 'Enter a valid phone number.');

  let cleanAddress = null;
  if (fulfillment === 'delivery') {
    cleanAddress = {
      line1: String(address?.line1 || '').trim(),
      area: String(address?.area || '').trim(),
      city: String(address?.city || '').trim(),
      postalCode: String(address?.postalCode || '').trim()
    };
    if (cleanAddress.line1.length < 5 || cleanAddress.line1.length > 180 ||
        cleanAddress.area.length < 2 || cleanAddress.area.length > 100 ||
        cleanAddress.city.length < 2 || cleanAddress.city.length > 100 ||
        !/^[A-Za-z0-9 -]{4,10}$/.test(cleanAddress.postalCode)) {
      throw new ApiError(400, 'Enter a complete delivery address and postal code.');
    }
  }

  const products = await getProducts();
  const productById = new Map(products.map(product => [product.id, product]));
  let total = 0;
  const cleanItems = items.map(item => {
    const id = Number(item && item.id);
    const product = productById.get(id);
    const size = typeof item?.size === 'string' ? item.size : '';
    const qty = Number(item && item.qty);
    const price = product && product.variants[size];
    if (!product || !product.available || !Number.isInteger(price) || !Number.isInteger(qty) || qty < 1 || qty > 50) {
      throw new ApiError(400, 'One or more cart items are no longer available. Refresh the menu and try again.');
    }
    total += price * qty;
    if (!Number.isSafeInteger(total) || total > 10000000) throw new ApiError(400, 'The order total is too large.');
    return {
      id: product.id,
      name: product.name,
      size,
      qty,
      price,
      note: String(item.note || '').trim().slice(0, 300)
    };
  });

  if (fulfillment === 'pickup' && req.body.paymentMethod !== undefined &&
      !['cash_at_pickup', 'upi_at_pickup'].includes(req.body.paymentMethod)) {
    throw new ApiError(400, 'Choose cash or UPI at pickup.');
  }
  if (fulfillment === 'delivery' && req.body.paymentMethod !== undefined &&
      req.body.paymentMethod !== 'manager_arranged') {
    throw new ApiError(400, 'Delivery payment must be arranged with the manager.');
  }
  const paymentMethod = fulfillment === 'pickup'
    ? (req.body.paymentMethod || 'cash_at_pickup')
    : 'manager_arranged';
  const note = typeof details.note === 'string' ? details.note.trim().slice(0, 500) : '';
  const id = await insertOrder({
    items: cleanItems,
    total,
    fulfillment,
    address: cleanAddress,
    paymentMethod,
    details: { name: req.session.user.name, phone, note }
  }, req.session.user);
  res.status(201).json({ id });
}));

app.get('/api/orders', requireAuth(), asyncRoute(async (req, res) => {
  res.json(await listOrders(req.session.user));
}));

app.patch('/api/orders/:id', requireAuth('manager'), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) throw new ApiError(400, 'Invalid order number.');
  const order = await getOrder(id);
  if (!order) throw new ApiError(404, 'Order not found.');

  const requestedStatus = req.body.status;
  const requestedPaymentStatus = req.body.paymentStatus;
  const hasDeliveryFee = Object.prototype.hasOwnProperty.call(req.body, 'deliveryFee');
  const deliveryFee = hasDeliveryFee ? Number(req.body.deliveryFee) : null;
  if (requestedStatus !== undefined && requestedStatus !== order.status &&
      !(nextStatuses[order.status] || []).includes(requestedStatus)) {
    throw new ApiError(400, 'That order status transition is not allowed.');
  }
  if (requestedStatus === 'Ready for pickup' && order.fulfillment !== 'pickup' ||
      ['Out for delivery', 'Delivered'].includes(requestedStatus) && order.fulfillment !== 'delivery') {
    throw new ApiError(400, 'That status does not match the order fulfillment method.');
  }
  if (requestedPaymentStatus !== undefined && !['unpaid', 'paid', 'refunded'].includes(requestedPaymentStatus)) {
    throw new ApiError(400, 'Choose unpaid, paid, or refunded.');
  }
  if (hasDeliveryFee && (order.fulfillment !== 'delivery' || !Number.isInteger(deliveryFee) || deliveryFee < 0 || deliveryFee > 100000)) {
    throw new ApiError(400, 'Enter a valid delivery charge for a delivery order.');
  }
  if (requestedStatus === undefined && requestedPaymentStatus === undefined && !hasDeliveryFee) {
    throw new ApiError(400, 'Choose an order update to save.');
  }

  const newStatus = requestedStatus !== undefined && requestedStatus !== order.status ? requestedStatus : null;
  const newPaymentStatus = requestedPaymentStatus !== undefined && requestedPaymentStatus !== order.payment_status ? requestedPaymentStatus : null;
  const oldDeliveryFee = Number(order.delivery_fee || 0);
  const newDeliveryFee = hasDeliveryFee && deliveryFee !== oldDeliveryFee ? deliveryFee : null;
  const items = parseJson(order.items, []);
  const subtotal = items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
  const statusNote = newStatus ? `Order status changed to ${newStatus}.` : null;
  const paymentNote = newPaymentStatus ? `Payment marked ${newPaymentStatus}.` : null;
  const deliveryNote = newDeliveryFee != null ? `Delivery charge set to ₹${newDeliveryFee}.` : null;

  if (sql) {
    await sql`
      WITH updated AS (
        UPDATE orders
        SET status = COALESCE(${newStatus}::text, status),
            payment_status = COALESCE(${newPaymentStatus}::text, payment_status),
            delivery_fee = COALESCE(${newDeliveryFee}::integer, delivery_fee),
            total = ${subtotal} + COALESCE(${newDeliveryFee}::integer, delivery_fee)
        WHERE id = ${id}
        RETURNING id, status, payment_status
      ),
      status_event AS (
        INSERT INTO order_events (order_id, event_type, status, note, actor_id)
        SELECT id, 'status', status, ${statusNote}::text, ${req.session.user.id}::bigint
        FROM updated WHERE ${statusNote}::text IS NOT NULL
        RETURNING id
      ),
      payment_event AS (
        INSERT INTO order_events (order_id, event_type, status, payment_status, note, actor_id)
        SELECT id, 'payment', status, payment_status, ${paymentNote}::text, ${req.session.user.id}::bigint
        FROM updated WHERE ${paymentNote}::text IS NOT NULL
        RETURNING id
      )
      INSERT INTO order_events (order_id, event_type, status, note, actor_id)
      SELECT id, 'delivery', status, ${deliveryNote}::text, ${req.session.user.id}::bigint
      FROM updated WHERE ${deliveryNote}::text IS NOT NULL
    `;
  } else {
    const update = sqlite.transaction(() => {
      sqlite.prepare('UPDATE orders SET status = ?, payment_status = ?, delivery_fee = ?, total = ? WHERE id = ?')
        .run(newStatus || order.status, newPaymentStatus || order.payment_status, newDeliveryFee == null ? oldDeliveryFee : newDeliveryFee, subtotal + (newDeliveryFee == null ? oldDeliveryFee : newDeliveryFee), id);
      if (statusNote) sqlite.prepare('INSERT INTO order_events (order_id, event_type, status, note, actor_id) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'status', newStatus, statusNote, req.session.user.id);
      if (paymentNote) sqlite.prepare('INSERT INTO order_events (order_id, event_type, status, payment_status, note, actor_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, 'payment', newStatus || order.status, newPaymentStatus, paymentNote, req.session.user.id);
      if (deliveryNote) sqlite.prepare('INSERT INTO order_events (order_id, event_type, status, note, actor_id) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'delivery', newStatus || order.status, deliveryNote, req.session.user.id);
    });
    update();
  }
  res.json({ ok: true });
}));

app.patch('/api/products/:id', requireAuth('manager'), asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  const { variants, available } = req.body;
  const entries = variants && typeof variants === 'object' && !Array.isArray(variants) ? Object.entries(variants) : [];
  if (!Number.isSafeInteger(id) || id < 1 || !entries.length ||
      entries.some(([size, price]) => !size.trim() || !Number.isInteger(price) || price < 1 || price > 1000000) ||
      typeof available !== 'boolean') {
    throw new ApiError(400, 'Enter valid variant prices and availability.');
  }
  let result;
  if (sql) {
    result = await sql`UPDATE products SET variants = ${JSON.stringify(variants)}::jsonb, available = ${available} WHERE id = ${id} RETURNING id`;
  } else {
    result = sqlite.prepare('UPDATE products SET variants = ?, available = ? WHERE id = ?')
      .run(JSON.stringify(variants), Number(available), id);
  }
  const exists = sql ? result.length > 0 : result.changes > 0;
  if (!exists) throw new ApiError(404, 'Product not found.');
  res.json({ ok: true });
}));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof ApiError) return res.status(error.status).json({ error: error.message });
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: error.status === 413 ? 'Request body is too large.' : 'Invalid JSON request.' });
  }
  const code = error && typeof error.code === 'string' && /^[A-Z0-9_-]{1,48}$/i.test(error.code)
    ? error.code
    : 'UNKNOWN';
  const name = error && typeof error.name === 'string' && /^[A-Za-z]+Error$/.test(error.name)
    ? error.name
    : 'Error';
  console.error('Bakery request failed', { code, name });
  res.status(500).json({ error: 'The request could not be completed. Please try again.' });
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`Bakery running on port ${port}`));
}

app.locals.databaseInitializationState = () => databaseInitializer.state();
app.locals.close = async () => {
  if (sqlite && sqlite.open) sqlite.close();
  if (pool) await pool.end();
};

module.exports = app;
