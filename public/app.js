const $ = id => document.getElementById(id);
const CART_STORAGE_KEY = 'a-piece-of-cake-cart-v1';
const el = (tag, text, parent) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (parent) parent.append(element);
  return element;
};
const field = (parent, label, type = 'text') => {
  const input = el('input', null, parent);
  input.type = type;
  input.placeholder = label;
  input.setAttribute('aria-label', label);
  return input;
};
const select = (parent, options, selected) => {
  const element = el('select', null, parent);
  const firstOption = options[0];
  element.setAttribute('aria-label', typeof firstOption === 'string' ? firstOption : firstOption.label);
  options.forEach(option => {
    const value = typeof option === 'string' ? option : option.value;
    const label = typeof option === 'string' ? option : option.label;
    const item = el('option', label, element);
    item.value = value;
  });
  if (selected) element.value = selected;
  return element;
};
const showMessage = message => {
  $('message').textContent = message;
};
const handleButtonError = error => {
  showMessage(error.message || 'The request could not be completed. Please try again.');
};
const btn = (text, action, parent) => {
  const button = el('button', text, parent);
  button.type = 'button';
  button.addEventListener('click', () => Promise.resolve().then(action).catch(handleButtonError));
  return button;
};

let user = null;
let products = [];
let category = 'All';
let currentView = 'menu';
let orderRefreshTimer = null;

function readCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(CART_STORAGE_KEY) || '[]');
    return Array.isArray(saved) ? saved.filter(item =>
      Number.isInteger(Number(item.id)) &&
      typeof item.size === 'string' &&
      Number.isInteger(Number(item.qty)) &&
      Number(item.qty) > 0
    ).map(item => ({
      id: Number(item.id),
      size: item.size,
      qty: Math.min(50, Number(item.qty)),
      note: typeof item.note === 'string' ? item.note.slice(0, 300) : ''
    })) : [];
  } catch (error) {
    console.error('Could not restore the saved cart:', error.message);
    return [];
  }
}

let cart = readCart();

function saveCart() {
  try {
    localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart));
  } catch (error) {
    console.error('Could not save the cart on this device:', error.message);
    showMessage('Your browser could not save the cart. Keep this page open while ordering.');
  }
  updateCartButton();
}

function updateCartButton() {
  const cartButton = document.querySelector('[data-cart-button]');
  if (cartButton) cartButton.textContent = `Cart${cart.length ? ` (${cart.reduce((sum, item) => sum + item.qty, 0)})` : ''}`;
}

async function api(endpoint, method = 'GET', data) {
  const response = await fetch(`/api/${endpoint}`, {
    method,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error('The server returned an invalid response. Please try again.');
  }
  if (!response.ok) {
    const requestError = new Error(result.error || `Request failed (${response.status}).`);
    requestError.status = response.status;
    throw requestError;
  }
  return result;
}

function stopOrderRefresh() {
  if (orderRefreshTimer) clearInterval(orderRefreshTimer);
  orderRefreshTimer = null;
}

function modal() {
  const dialog = $('modal');
  dialog.replaceChildren();
  btn('Close', () => dialog.close(), dialog);
  if (!dialog.open) dialog.showModal();
  return dialog;
}

function login(register = false, onSuccess) {
  const dialog = modal();
  el('h2', register ? 'Create your customer account' : 'Customer or manager sign in', dialog);
  if (!register) {
    const hint = el('p', 'New customer? Create an account. Manager accounts are provided by the bakery.', dialog);
    hint.className = 'form-hint';
  }
  const name = register ? field(dialog, 'Full name') : null;
  const email = field(dialog, 'Email address', 'email');
  email.autocomplete = 'email';
  const password = field(dialog, 'Password', 'password');
  password.autocomplete = register ? 'new-password' : 'current-password';
  const feedback = el('p', '', dialog);
  feedback.setAttribute('role', 'alert');
  feedback.className = 'form-feedback';

  btn(register ? 'Create account' : 'Sign in', async () => {
    feedback.textContent = '';
    try {
      user = await api(register ? 'register' : 'login', 'POST', {
        ...(register ? { name: name.value } : {}),
        email: email.value,
        password: password.value
      });
      dialog.close();
      await init();
      if (onSuccess) await onSuccess();
    } catch (error) {
      feedback.textContent = error.message;
    }
  }, dialog);
  btn(register ? 'Back to sign in' : 'Create customer account', () => login(!register, onSuccess), dialog);
}

async function init() {
  user = await api('me');
  products = await api('products');
  const account = $('account');
  account.replaceChildren();
  const nav = $('nav');
  nav.replaceChildren();

  if (user) {
    el('span', `${user.name} · ${user.role}`, account);
    btn('Logout', async () => {
      await api('logout', 'POST', {});
      user = null;
      category = 'All';
      await init();
    }, account);
  } else {
    btn('Login / Register', () => login(), account);
  }

  if (user && user.role === 'manager') {
    btn('Orders', () => orders(), nav);
    btn('Manage menu', () => manage(), nav);
    await orders();
    return;
  }

  const categories = ['All', ...new Set(products.map(product => product.category))];
  categories.forEach(name => btn(name, () => {
    category = name;
    menu();
  }, nav));
  const cartButton = btn('Cart', () => showCart(), nav);
  cartButton.dataset.cartButton = 'true';
  if (user) btn('My orders', () => orders(), nav);
  updateCartButton();
  menu();
}

function menu() {
  stopOrderRefresh();
  currentView = 'menu';
  const content = $('content');
  content.replaceChildren();
  const grid = el('div', null, content);
  grid.className = 'grid';
  products
    .filter(product => product.available && (category === 'All' || product.category === category))
    .forEach(product => {
      const tile = el('article', null, grid);
      tile.className = 'tile';
      const image = el('img', null, tile);
      image.src = `images/${product.id}.jpg`;
      image.alt = product.name;
      const heading = el('h3', product.name, tile);
      heading.className = 'product-title';
      const size = select(tile, Object.keys(product.variants));
      const price = el('p', `₹${product.variants[size.value]}`, tile);
      size.addEventListener('change', () => {
        price.textContent = `₹${product.variants[size.value]}`;
      });
      const note = field(tile, product.category === 'Cakes' ? 'Flavour / cake message' : 'Special instructions');
      btn('Add to cart', () => {
        cart.push({ id: product.id, size: size.value, qty: 1, note: note.value });
        saveCart();
        showMessage(`${product.name} added to cart.`);
      }, tile);
    });
}

function cartTotal() {
  return cart.reduce((total, item) => {
    const product = products.find(candidate => candidate.id === item.id);
    return total + (product && product.variants[item.size] ? product.variants[item.size] * item.qty : 0);
  }, 0);
}

function renderCart(dialog) {
  dialog.replaceChildren();
  btn('Close', () => dialog.close(), dialog);
  el('h2', 'Your cart', dialog);
  if (!cart.length) {
    el('p', 'Your cart is empty. Add a treat from the menu to get started.', dialog);
    return;
  }

  const list = el('div', null, dialog);
  list.className = 'cart-list';
  cart.forEach((item, index) => {
    const product = products.find(candidate => candidate.id === item.id);
    const row = el('article', null, list);
    row.className = 'cart-row';
    if (!product || !product.variants[item.size]) {
      el('p', 'This item is no longer available. Remove it before checkout.', row);
    } else {
      el('h3', product.name, row);
      el('p', `${item.size} · ₹${product.variants[item.size]} each`, row);
      if (item.note) el('p', `Note: ${item.note}`, row);
      const quantity = field(row, 'Quantity', 'number');
      quantity.min = '1';
      quantity.max = '50';
      quantity.value = String(item.qty);
      quantity.addEventListener('change', () => {
        item.qty = Math.max(1, Math.min(50, Math.floor(Number(quantity.value) || 1)));
        saveCart();
        renderCart(dialog);
      });
    }
    btn('Remove', () => {
      cart.splice(index, 1);
      saveCart();
      renderCart(dialog);
    }, row);
  });

  el('h3', `Items total ₹${cartTotal()}`, dialog);
  if (!user) {
    const hint = el('p', 'Sign in or create a customer account to place your order. Your cart is saved on this device.', dialog);
    hint.className = 'form-hint';
    btn('Sign in to checkout', () => {
      dialog.close();
      login(false, () => showCart());
    }, dialog);
  } else if (user.role === 'customer') {
    btn('Continue to checkout', () => renderCheckout(dialog), dialog);
  } else {
    el('p', 'Manager accounts cannot place customer orders. Sign out and use a customer account to checkout.', dialog);
  }
}

function renderCheckout(dialog) {
  dialog.replaceChildren();
  btn('Close', () => dialog.close(), dialog);
  el('h2', 'Checkout', dialog);
  el('p', `Items total ₹${cartTotal()}. Delivery charges, if any, are confirmed by the manager before acceptance.`, dialog);
  const phone = field(dialog, 'Phone number', 'tel');
  phone.autocomplete = 'tel';
  const fulfillment = select(dialog, [
    { value: 'pickup', label: 'Pickup' },
    { value: 'delivery', label: 'Local delivery' }
  ], 'pickup');
  const fulfillmentLabel = el('p', 'Pickup at the bakery', dialog);
  const addressFields = el('div', null, dialog);
  addressFields.className = 'delivery-address-fields';
  const addressLine = field(addressFields, 'House / building and street');
  const area = field(addressFields, 'Area / locality');
  const city = field(addressFields, 'City');
  const postalCode = field(addressFields, 'Postal code');
  postalCode.inputMode = 'numeric';
  addressFields.hidden = true;
  const payment = select(dialog, ['Cash at pickup', 'UPI at pickup'], 'Cash at pickup');
  const deliveryNote = el('p', 'For delivery, the manager will confirm serviceability, any delivery charge, and the payment method before accepting.', dialog);
  deliveryNote.className = 'form-hint';
  deliveryNote.hidden = true;
  const instructions = field(dialog, 'Pickup time / order instructions');
  const feedback = el('p', '', dialog);
  feedback.setAttribute('role', 'alert');
  feedback.className = 'form-feedback';

  fulfillment.addEventListener('change', () => {
    const isDelivery = fulfillment.value === 'delivery';
    fulfillmentLabel.textContent = isDelivery ? 'Local delivery requested' : 'Pickup at the bakery';
    addressFields.hidden = !isDelivery;
    payment.hidden = isDelivery;
    deliveryNote.hidden = !isDelivery;
  });
  btn('Back to cart', () => renderCart(dialog), dialog);
  btn('Place order', async () => {
    feedback.textContent = '';
    const order = {
      items: cart,
      fulfillment: fulfillment.value,
      paymentMethod: fulfillment.value === 'delivery'
        ? 'manager_arranged'
        : payment.value === 'UPI at pickup' ? 'upi_at_pickup' : 'cash_at_pickup',
      details: { phone: phone.value, note: instructions.value }
    };
    if (fulfillment.value === 'delivery') {
      order.address = {
        line1: addressLine.value,
        area: area.value,
        city: city.value,
        postalCode: postalCode.value
      };
    }
    try {
      const result = await api('orders', 'POST', order);
      cart = [];
      saveCart();
      dialog.close();
      await orders();
      showMessage(`Order #${result.id} placed. Track its progress in My orders.`);
    } catch (error) {
      feedback.textContent = error.message;
      if (error.status === 401) {
        dialog.close();
        login(false, () => showCart());
      }
    }
  }, dialog);
}

function showCart() {
  renderCart(modal());
}

function formattedDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function paymentLabel(value) {
  return ({ cash_at_pickup: 'Cash at pickup', upi_at_pickup: 'UPI at pickup', manager_arranged: 'Payment arranged with manager' })[value] || value;
}

function paymentStatusLabel(value) {
  return ({ unpaid: 'Unpaid', paid: 'Paid', refunded: 'Refunded' })[value] || value;
}

function renderTimeline(order, parent) {
  if (!order.events || !order.events.length) return;
  const timeline = el('ol', null, parent);
  timeline.className = 'order-timeline';
  order.events.forEach(event => {
    const entry = el('li', null, timeline);
    const title = event.type === 'payment'
      ? `Payment ${event.paymentStatus || ''}`.trim()
      : event.type === 'delivery'
        ? 'Delivery update'
        : event.status || 'Order update';
    el('strong', title, entry);
    if (event.note) el('span', event.note, entry);
    el('time', formattedDate(event.created), entry);
  });
}

function renderAddress(order, parent) {
  if (order.fulfillment !== 'delivery' || !order.address) return;
  const address = order.address;
  el('p', `Delivery address: ${[address.line1, address.area, address.city, address.postalCode].filter(Boolean).join(', ')}`, parent);
}

async function orders(quiet = false) {
  stopOrderRefresh();
  currentView = 'orders';
  const data = await api('orders');
  const content = $('content');
  content.replaceChildren();
  el('h2', user.role === 'manager' ? 'Order dashboard' : 'My orders', content);
  if (user.role === 'manager') {
    const completed = data.filter(order => ['Completed', 'Delivered'].includes(order.status))
      .reduce((sum, order) => sum + order.total, 0);
    el('p', `Completed sales: ₹${completed} · Orders awaiting confirmation: ${data.filter(order => order.status === 'Pending').length}`, content);
  }
  btn('Refresh orders', () => orders(), content);
  if (!data.length) {
    el('p', user.role === 'manager' ? 'New customer orders will appear here.' : 'You have no orders yet.', content);
  }

  data.forEach(order => {
    const card = el('article', null, content);
    card.className = 'tile order-card';
    el('h3', `Order #${order.id} · ${order.status}`, card);
    el('p', `${formattedDate(order.created)} · ${order.fulfillment === 'delivery' ? 'Local delivery' : 'Pickup'}`, card);
    if (user.role === 'manager') {
      el('p', `${order.customerName || order.details.name} · ${order.details.phone}${order.customerEmail ? ` · ${order.customerEmail}` : ''}`, card);
    } else {
      el('p', `Contact: ${order.details.phone}`, card);
    }
    order.items.forEach(item => el('p', `${item.qty} × ${item.name} (${item.size}) · ₹${item.price * item.qty}${item.note ? ` · ${item.note}` : ''}`, card));
    renderAddress(order, card);
    if (order.details.note) el('p', `Instructions: ${order.details.note}`, card);
    el('p', `Items ₹${order.total - order.deliveryFee} · Delivery ₹${order.deliveryFee} · Total ₹${order.total}`, card);
    el('p', `Payment: ${paymentLabel(order.paymentMethod)} · ${paymentStatusLabel(order.paymentStatus)}`, card);

    if (user.role === 'manager') {
      const status = select(card, order.allowedStatuses || [order.status], order.status);
      const paymentStatus = select(card, [
        { value: 'unpaid', label: 'Unpaid' },
        { value: 'paid', label: 'Paid' },
        { value: 'refunded', label: 'Refunded' }
      ], order.paymentStatus);
      const fee = order.fulfillment === 'delivery' ? field(card, 'Delivery charge in ₹', 'number') : null;
      if (fee) {
        fee.min = '0';
        fee.max = '100000';
        fee.value = String(order.deliveryFee);
      }
      btn('Save order update', async () => {
        await api(`orders/${encodeURIComponent(order.id)}`, 'PATCH', {
          status: status.value,
          paymentStatus: paymentStatus.value,
          ...(fee ? { deliveryFee: Number(fee.value) } : {})
        });
        await orders();
      }, card);
    } else {
      const summary = el('details', null, card);
      el('summary', 'Track order updates', summary);
      renderTimeline(order, summary);
    }
  });

  if (!quiet && user.role === 'customer') {
    orderRefreshTimer = setInterval(() => {
      if (currentView === 'orders' && user && user.role === 'customer') {
        orders(true).catch(error => showMessage(error.message));
      }
    }, 20000);
  } else if (quiet && user.role === 'customer') {
    orderRefreshTimer = setInterval(() => {
      if (currentView === 'orders' && user && user.role === 'customer') {
        orders(true).catch(error => showMessage(error.message));
      }
    }, 20000);
  }
}

async function manage() {
  stopOrderRefresh();
  currentView = 'manage';
  products = await api('products');
  const content = $('content');
  content.replaceChildren();
  el('h2', 'Manage menu', content);
  products.forEach(product => {
    const card = el('article', null, content);
    card.className = 'tile manager-product';
    el('h3', product.name, card);
    const variantInputs = {};
    Object.entries(product.variants).forEach(([size, price]) => {
      el('span', size, card);
      const input = field(card, `${size} price in ₹`, 'number');
      input.min = '1';
      input.value = String(price);
      variantInputs[size] = input;
    });
    const availability = select(card, ['Available', 'Unavailable'], product.available ? 'Available' : 'Unavailable');
    btn('Save product', async () => {
      const variants = Object.fromEntries(Object.entries(variantInputs).map(([size, input]) => [size, Number(input.value)]));
      await api(`products/${product.id}`, 'PATCH', { variants, available: availability.value === 'Available' });
      showMessage(`Saved ${product.name}.`);
    }, card);
  });
}

init().catch(error => {
  showMessage(error.message);
  console.error('Bakery app initialization failed:', error.message);
});
