const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bakery-order-flow-'));
process.env.NODE_ENV = 'test';
delete process.env.VERCEL;
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_SSL_CA;
process.env.SQLITE_PATH = path.join(testDirectory, 'bakery-test.db');
process.env.SESSION_SECRET = 'test-session-secret-with-more-than-thirty-two-characters';
process.env.MANAGER_EMAIL = 'manager@example.test';
process.env.MANAGER_PASSWORD = 'local-manager-test-password-123';

const legacyDatabase = new Database(process.env.SQLITE_PATH);
legacyDatabase.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT, password TEXT, role TEXT);
  CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, category TEXT, variants TEXT, available INTEGER DEFAULT 1);
  CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER, items TEXT, total INTEGER, status TEXT, details TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
legacyDatabase.prepare('INSERT INTO users (id, email, name, password, role) VALUES (?, ?, ?, ?, ?)')
  .run(1, 'legacy@example.test', 'Legacy Customer', 'unused-test-hash', 'customer');
legacyDatabase.prepare('INSERT INTO orders (id, user_id, items, total, status, details) VALUES (?, ?, ?, ?, ?, ?)')
  .run(1, 1, JSON.stringify([{ name: 'Old Muffin', size: '50g', qty: 1, price: 30 }]), 30, 'Ready', JSON.stringify({ name: 'Legacy Customer', phone: '9876543210' }));
legacyDatabase.close();

let app;
let server;
let baseUrl;

async function request(endpoint, { method = 'GET', body, cookie } = {}) {
  const response = await fetch(`${baseUrl}/api/${endpoint}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const setCookie = response.headers.get('set-cookie');
  return {
    response,
    json: await response.json(),
    cookie: setCookie ? setCookie.split(';')[0] : cookie
  };
}

test.before(async () => {
  app = require('../server');
  await startServer();
});

async function startServer() {
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

async function restartServer() {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await app.locals.close();
  delete require.cache[require.resolve('../server')];
  app = require('../server');
  await startServer();
}

test.after(async () => {
  if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await app.locals.close();
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

test('static pages and assets are available without initializing the database', async () => {
  assert.equal(app.locals.databaseInitializationState().initialized, false);
  const vercelConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.equal(vercelConfig.builds, undefined);
  assert.equal(vercelConfig.routes, undefined);

  const [home, appScript, productImage] = await Promise.all([
    fetch(baseUrl),
    fetch(`${baseUrl}/app.js`),
    fetch(`${baseUrl}/images/1.jpg`)
  ]);
  assert.equal(home.status, 200);
  assert.equal(appScript.status, 200);
  assert.equal(productImage.status, 200);
  assert.equal(app.locals.databaseInitializationState().initialized, false);
});

test('customers can register, place delivery orders, and track manager updates', async () => {
  const unauthenticated = await request('orders');
  assert.equal(unauthenticated.response.status, 401);

  const registration = await request('register', {
    method: 'POST',
    body: { name: 'Test Customer', email: 'customer@example.test', password: 'customer-password-123' }
  });
  assert.equal(registration.response.status, 200);
  assert.equal(registration.json.role, 'customer');
  assert.ok(registration.cookie);

  await restartServer();
  const restoredSession = await request('me', { cookie: registration.cookie });
  assert.equal(restoredSession.json.name, 'Test Customer');

  const products = await request('products');
  assert.equal(products.response.status, 200);
  assert.ok(products.json.length >= 16);

  const invalidOrder = await request('orders', {
    method: 'POST',
    cookie: registration.cookie,
    body: {
      items: [{ id: products.json[0].id, size: '500g', qty: 1 }],
      details: { phone: '9876543210' },
      fulfillment: 'delivery',
      address: {}
    }
  });
  assert.equal(invalidOrder.response.status, 400);

  const placed = await request('orders', {
    method: 'POST',
    cookie: registration.cookie,
    body: {
      items: [{ id: products.json[0].id, size: '500g', qty: 2 }],
      details: { phone: '9876543210', note: 'Please call on arrival.' },
      fulfillment: 'delivery',
      address: {
        line1: '12 Sample Street',
        area: 'Sample Market',
        city: 'Delhi',
        postalCode: '110001'
      }
    }
  });
  assert.equal(placed.response.status, 201);
  assert.ok(placed.json.id);

  const managerLogin = await request('login', {
    method: 'POST',
    body: { email: process.env.MANAGER_EMAIL, password: process.env.MANAGER_PASSWORD }
  });
  assert.equal(managerLogin.response.status, 200);
  assert.equal(managerLogin.json.role, 'manager');

  const forbidden = await request('orders/1', {
    method: 'PATCH',
    cookie: registration.cookie,
    body: { status: 'Confirmed' }
  });
  assert.equal(forbidden.response.status, 403);

  const confirmation = await request(`orders/${placed.json.id}`, {
    method: 'PATCH',
    cookie: managerLogin.cookie,
    body: { status: 'Confirmed', paymentStatus: 'paid', deliveryFee: 50 }
  });
  assert.equal(confirmation.response.status, 200);

  for (const status of ['Preparing', 'Out for delivery', 'Delivered']) {
    const update = await request(`orders/${placed.json.id}`, {
      method: 'PATCH',
      cookie: managerLogin.cookie,
      body: { status }
    });
    assert.equal(update.response.status, 200);
  }

  const customerOrders = await request('orders', { cookie: registration.cookie });
  assert.equal(customerOrders.response.status, 200);
  assert.equal(customerOrders.json.length, 1);
  assert.equal(customerOrders.json[0].status, 'Delivered');
  assert.equal(customerOrders.json[0].fulfillment, 'delivery');
  assert.equal(customerOrders.json[0].paymentStatus, 'paid');
  assert.equal(customerOrders.json[0].deliveryFee, 50);
  assert.equal(customerOrders.json[0].total, products.json[0].variants['500g'] * 2 + 50);
  assert.ok(customerOrders.json[0].events.some(event => event.status === 'Out for delivery'));
  assert.ok(customerOrders.json[0].events.some(event => event.paymentStatus === 'paid'));

  const pickupOrder = await request('orders', {
    method: 'POST',
    cookie: registration.cookie,
    body: {
      items: [{ id: products.json[0].id, size: '500g', qty: 1 }],
      details: { phone: '9876543210' },
      fulfillment: 'pickup',
      paymentMethod: 'upi_at_pickup'
    }
  });
  assert.equal(pickupOrder.response.status, 201);
  const pickupOrders = await request('orders', { cookie: registration.cookie });
  assert.equal(pickupOrders.json.length, 2);
  assert.equal(pickupOrders.json[0].paymentMethod, 'upi_at_pickup');

  const managerOrders = await request('orders', { cookie: managerLogin.cookie });
  assert.equal(managerOrders.response.status, 200);
  assert.equal(managerOrders.json.find(order => order.id === placed.json.id).customerName, 'Test Customer');
  assert.ok(managerOrders.json.some(order => order.status === 'Ready for pickup'));

  const duplicate = await request('register', {
    method: 'POST',
    body: { name: 'Test Customer', email: 'customer@example.test', password: 'customer-password-123' }
  });
  assert.equal(duplicate.response.status, 409);
});
