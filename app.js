/* EventHub - event ticket storefront backed by Supabase.
 *   Events and bundles: read and edited through the Supabase REST API.
 *   Orders: created by the place_order() database function (prices and stock checked on the server).
 *   Customers sign up / sign in with Supabase Auth; buying needs an account, and orders belong to it.
 *   Local browser storage keeps only the cart and the sign-in session.
 */
(function () {
  'use strict';

  const SUPABASE_URL = 'https://vyjwibcjrsaeoldueukg.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_xe-2dxPzevwbfwIdmDmHhQ_v5c0oxe6';

  const KEYS = { cart: 'eh_cart' };
  const SESSION_KEY = 'eh_session';
  let session = read(SESSION_KEY, null); // { access_token, refresh_token, expires_at, email, name, is_admin }
  let afterLogin = null; // where to go after signing in (e.g. back to checkout)
  let lastGuestOrder = null; // { id, total, email } shown on the guest thank-you page
  const CATEGORIES = ['Music', 'Sports', 'Tech', 'Arts', 'Food & Drink', 'Business', 'Community'];
  const MAX_PER_ORDER = 10; // max tickets (not packs) per event in one order

  const app = document.getElementById('app');
  const $ = (sel) => document.querySelector(sel);

  /* ---------- helpers ---------- */
  const money = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
  const priceText = (n) => (n ? money(n) : 'Free');
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const safeImage = (url) => (/^https?:\/\/[^"'()\s<>]+$/.test(url || '') ? url : '');
  // Single quotes: this goes inside a double-quoted style="..." attribute. safeImage() and
  // uploaded links never contain a single quote.
  const imgStyle = (ev) => (ev.image ? `background-image:url('${ev.image}')` : '');
  const remaining = (ev) => Math.max(0, ev.capacity - ev.sold);
  const round2 = (n) => Math.round(n * 100) / 100;
  const bundlesOf = (ev) => (Array.isArray(ev.bundles) ? ev.bundles : []);
  const sameLine = (l, eventId, bundleId) => l.eventId === eventId && (l.bundleId || null) === (bundleId || null);

  function toLocalInput(iso) {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function read(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : JSON.parse(v);
    } catch (err) {
      return fallback;
    }
  }
  function write(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  /* ---------- Supabase API ---------- */
  async function request(url, { method = 'GET', body, prefer, anonymous = false } = {}) {
    const headers = { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };
    if (prefer) headers.Prefer = prefer;
    const token = anonymous ? null : await getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (err) { data = text; }
    if (!res.ok) {
      const msg = (data && typeof data === 'object' && (data.message || data.msg || data.error_description || data.hint)) || `Request failed (${res.status})`;
      throw new Error(msg);
    }
    return data;
  }
  const api = (path, opts) => request(`${SUPABASE_URL}/rest/v1/${path}`, opts);
  const rpc = (name, args) => request(`${SUPABASE_URL}/rest/v1/rpc/${name}`, { method: 'POST', body: args });

  /* ---------- auth (Supabase Auth, email + password) ---------- */
  function saveSession(data) {
    const user = data.user || {};
    session = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + (data.expires_in || 3600),
      email: user.email || (session && session.email) || '',
      name: (user.user_metadata && user.user_metadata.full_name) || (session && session.name) || '',
      is_admin: !!(session && session.is_admin) // only shows/hides the menu link; the database enforces admin rights
    };
    write(SESSION_KEY, session);
  }

  function clearSession() {
    session = null;
    localStorage.removeItem(SESSION_KEY);
  }

  // Returns a valid access token, refreshing it when it is close to expiring.
  async function getAccessToken() {
    if (!session) return null;
    if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
    try {
      const data = await request(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        body: { refresh_token: session.refresh_token },
        anonymous: true
      });
      saveSession(data);
      return session.access_token;
    } catch (err) {
      clearSession();
      return null;
    }
  }

  async function signIn(email, password) {
    session = null;
    const data = await request(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      body: { email, password },
      anonymous: true
    });
    saveSession(data);
    session.is_admin = await checkAdmin();
    write(SESSION_KEY, session);
  }

  // Creates a customer account. Returns true if signed in right away,
  // false if Supabase sent a confirmation email first.
  async function signUp(name, email, password) {
    session = null;
    const back = encodeURIComponent(location.origin + location.pathname);
    const data = await request(`${SUPABASE_URL}/auth/v1/signup?redirect_to=${back}`, {
      method: 'POST',
      body: { email, password, data: { full_name: name } },
      anonymous: true
    });
    if (!data || !data.access_token) return false;
    saveSession(data);
    return true;
  }

  // After clicking the email confirmation link, Supabase returns to the site with the session in the URL.
  function takeSessionFromUrl() {
    const h = location.hash;
    if (!h.includes('access_token=')) {
      if (h.includes('error_description=')) {
        const p = new URLSearchParams(h.slice(1));
        flashMsg('error', p.get('error_description') || 'That link did not work.');
        history.replaceState(null, '', location.pathname + '#/login');
      }
      return;
    }
    const p = new URLSearchParams(h.slice(1));
    const token = p.get('access_token');
    let email = '';
    let name = '';
    try {
      const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      email = claims.email || '';
      name = (claims.user_metadata && claims.user_metadata.full_name) || '';
    } catch (err) { /* keep going without them */ }
    saveSession({
      access_token: token,
      refresh_token: p.get('refresh_token'),
      expires_in: Number(p.get('expires_in')) || 3600,
      user: { email, user_metadata: { full_name: name } }
    });
    flashMsg('success', 'Your email is confirmed and you are signed in.');
    history.replaceState(null, '', location.pathname + '#/');
  }

  async function signOutAndGo() {
    const token = await getAccessToken();
    if (token) {
      try { await request(`${SUPABASE_URL}/auth/v1/logout`, { method: 'POST', body: {} }); } catch (err) { /* ignore */ }
    }
    clearSession();
    flashMsg('success', 'Signed out.');
    location.hash = '#/';
    return render();
  }

  // True only for accounts listed in the admins table (checked by the database).
  async function checkAdmin() {
    try {
      return (await rpc('is_admin', {})) === true;
    } catch (err) {
      return false;
    }
  }

  // Uploads an image to the public "event-images" bucket. Only admins may upload (enforced by Storage policies).
  async function uploadEventImage(file) {
    const token = await getAccessToken();
    if (!token) throw new Error('please sign in again.');
    const ext = ((file.name || '').split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const path = `${uid()}.${ext}`;
    const res = await fetch(`${SUPABASE_URL}/storage/v1/object/event-images/${path}`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': file.type || 'application/octet-stream' },
      body: file
    });
    if (!res.ok) {
      let msg = `status ${res.status}`;
      try { const d = await res.json(); msg = d.message || msg; } catch (err) { /* keep default */ }
      throw new Error(msg);
    }
    return `${SUPABASE_URL}/storage/v1/object/public/event-images/${path}`;
  }

  // Asks our describe-event edge function (admins only) for a 2-sentence description.
  // The browser only ever calls functions/v1 on Supabase; the OpenRouter key stays on the server.
  async function suggestDescription(title, location, timeoutMs = 25000) {
    const token = await getAccessToken();
    if (!token) throw new Error('please sign in again');
    let res;
    try {
      res = await fetch(`${SUPABASE_URL}/functions/v1/describe-event`, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, location })
      });
    } catch (err) {
      throw new Error(err.name === 'TimeoutError' ? 'it took too long' : 'could not reach the AI service');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.description) throw new Error(data.error || `status ${res.status}`);
    return data.description;
  }

  // Create form only: once the title and location are filled in, write the description automatically.
  // Never overwrites text the admin typed, and never blocks saving.
  async function autoDescribe(form) {
    if (!form || form.dataset.form !== 'event' || form.querySelector('[name="id"]').value) return;
    const get = (n) => form.querySelector(`[name="${n}"]`).value.trim();
    const title = get('title');
    const location = [get('venue'), get('city')].filter(Boolean).join(', ');
    const area = form.querySelector('[name="description"]');
    const status = form.querySelector('#desc-status');
    if (!title || !location || area.dataset.typed || !status) return;

    const key = `${title}|${location}`;
    if (form.dataset.aiKey === key) return; // already asked for these details
    form.dataset.aiKey = key;
    form.dataset.aiTried = '1';
    const isCurrent = () => form.isConnected && form.dataset.aiKey === key && !area.dataset.typed;

    status.className = 'ai-status thinking';
    status.textContent = '🤔 Thinking of a description…';
    try {
      const text = await suggestDescription(title, location);
      if (!isCurrent()) return;
      area.value = text;
      status.className = 'ai-status';
      status.textContent = '✨ Written by AI. Edit it if you like.';
    } catch (err) {
      if (!isCurrent()) return;
      delete form.dataset.aiKey; // let a later change try again
      status.className = 'ai-status';
      status.textContent = `😕 The AI couldn't write one right now (${err.message}). Write your own, or save without one.`;
    }
  }

  async function doLogin(form) {
    const fd = new FormData(form);
    const email = String(fd.get('email') || '').trim();
    const password = String(fd.get('password') || '');
    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      await signIn(email, password);
      flashMsg('success', `Signed in as ${session.email}.`);
      location.hash = afterLogin || (session.is_admin ? '#/admin' : '#/');
      afterLogin = null;
      await render();
    } catch (err) {
      if (btn) btn.disabled = false;
      const msg = /confirm/i.test(err.message) ? 'please confirm your email first (check your inbox).' : err.message || 'check your email and password.';
      inlineError(form, `Sign-in failed: ${msg}`);
    }
  }

  async function doSignup(form) {
    const fd = new FormData(form);
    const name = String(fd.get('name') || '').trim();
    const email = String(fd.get('email') || '').trim();
    const password = String(fd.get('password') || '');
    if (!name) return inlineError(form, 'Please enter your name.');
    if (password.length < 6) return inlineError(form, 'Use a password with at least 6 characters.');
    if (password !== String(fd.get('password2') || '')) return inlineError(form, 'The two passwords do not match.');
    const btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      const signedIn = await signUp(name, email, password);
      if (signedIn) {
        flashMsg('success', `Welcome, ${name}! Your account is ready.`);
        location.hash = afterLogin || '#/';
        afterLogin = null;
      } else {
        flashMsg('success', `Almost done: we sent a confirmation link to ${email}. Click it, then sign in.`);
        location.hash = '#/login';
      }
      await render();
    } catch (err) {
      if (btn) btn.disabled = false;
      inlineError(form, `Sign-up failed: ${err.message}`);
    }
  }

  function updateAuthLink() {
    const link = $('#auth-link');
    if (link) {
      link.textContent = session ? 'Sign out' : 'Sign in';
      link.setAttribute('href', session ? '#/' : '#/login');
    }
    const admin = $('#admin-link');
    if (admin) admin.hidden = !(session && session.is_admin);
    const who = $('#account-name');
    if (who) {
      who.hidden = !session;
      who.textContent = session ? (session.name || session.email) : '';
    }
  }

  /* ---------- data layer ---------- */
  const state = { events: [], loadError: null };

  // Converts a database row (with its bundles) into the shape the views use.
  function toEvent(r) {
    return {
      id: r.id,
      title: r.title,
      category: r.category,
      date: r.date,
      venue: r.venue,
      city: r.city,
      description: r.description || '',
      price: Number(r.price),
      capacity: r.capacity,
      sold: r.sold,
      image: r.banner_url || r.image || '',
      bundles: (r.ticket_bundles || [])
        .slice()
        .sort((a, b) => a.position - b.position)
        .map((b) => ({ id: b.id, name: b.name, tickets: b.tickets, price: Number(b.price) }))
    };
  }

  async function loadEvents() {
    const rows = await api('events?select=*,ticket_bundles(id,name,tickets,price,position)&order=date.asc');
    state.events = rows.map(toEvent);
  }

  function getEvent(id) { return state.events.find((e) => e.id === id); }

  function getCart() { const c = read(KEYS.cart, []); return Array.isArray(c) ? c : []; }
  function saveCart(cart) { write(KEYS.cart, cart); updateCartBadge(); }

  // The signed-in user's id, read from their access token.
  function currentUserId() {
    try {
      const part = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(part)).sub || '';
    } catch (err) {
      return '';
    }
  }

  const ORDER_SELECT = 'id,created_at,buyer_name,buyer_email,total,user_id,order_items(id,event_id,title,date,venue,label,tickets,qty,unit_price,line_total)';
  function toOrder(o) {
    return {
      id: o.id,
      createdAt: o.created_at,
      total: Number(o.total),
      isGuest: !o.user_id,
      buyer: { name: o.buyer_name, email: o.buyer_email },
      items: (o.order_items || []).map((i) => ({
        eventId: i.event_id, title: i.title, date: i.date, venue: i.venue, label: i.label,
        tickets: i.tickets, qty: i.qty, unitPrice: Number(i.unit_price), lineTotal: Number(i.line_total)
      }))
    };
  }

  // The signed-in customer's own orders. (Admins may read every order, so filter by account explicitly.)
  async function loadMyOrders() {
    await getAccessToken();
    // Guest orders placed with this account's confirmed email are linked to it first.
    try { await rpc('claim_guest_orders', {}); } catch (err) { /* still show what is linked */ }
    const uid = currentUserId();
    const rows = await api(`orders?select=${ORDER_SELECT}&user_id=eq.${encodeURIComponent(uid)}&order=created_at.desc&order_items.order=id.asc`);
    return rows.map(toOrder);
  }

  // Every order, for the admin Orders page. Row-level security allows this only for admins.
  async function loadAllOrders() {
    const rows = await api(`orders?select=${ORDER_SELECT}&order=created_at.desc&order_items.order=id.asc&limit=1000`);
    return rows.map(toOrder);
  }

  /* ---------- flash messages ---------- */
  let flash = null;
  function flashMsg(type, text) { flash = { type, text }; }
  function takeFlash() { const f = flash; flash = null; return f; }

  function inlineError(form, msg) {
    let n = form.querySelector('.notice');
    if (!n) {
      n = document.createElement('div');
      n.className = 'notice error';
      form.prepend(n);
    }
    n.textContent = msg;
  }

  /* ---------- ticket options (single tickets and bundles) ---------- */
  // Returns { label, tickets, price } for a single ticket (bundleId null) or a bundle, or null if gone.
  function findUnit(ev, bundleId) {
    if (!ev) return null;
    if (!bundleId) return { label: 'Single ticket', tickets: 1, price: ev.price };
    const b = bundlesOf(ev).find((x) => x.id === bundleId);
    return b ? { label: b.name, tickets: b.tickets, price: b.price } : null;
  }

  // Tickets (not packs) this event already has in the cart.
  function ticketsInCart(cart, ev) {
    return cart.reduce((sum, l) => {
      if (l.eventId !== ev.id) return sum;
      const u = findUnit(ev, l.bundleId);
      return sum + (u ? u.tickets * l.qty : 0);
    }, 0);
  }

  // How many tickets this shopper may still add for the event.
  function ticketsAllowed(cart, ev) {
    return Math.max(0, Math.min(remaining(ev), MAX_PER_ORDER) - ticketsInCart(cart, ev));
  }

  // Cart lines that still point at a real event and ticket option.
  function validCart() {
    return getCart().filter((l) => {
      const ev = getEvent(l.eventId);
      return ev && findUnit(ev, l.bundleId) && l.qty > 0;
    });
  }

  /* ---------- cart actions ---------- */
  function addToCart(eventId, bundleId, qty) {
    const ev = getEvent(eventId);
    if (!ev) return;
    const unit = findUnit(ev, bundleId);
    if (!unit) return flashMsg('error', 'That ticket option is no longer available.');
    if (remaining(ev) === 0) return flashMsg('error', 'Sorry, this event is sold out.');
    const cart = getCart();
    const allowed = ticketsAllowed(cart, ev);
    if (unit.tickets * qty > allowed) {
      return flashMsg('error', `You can add at most ${allowed} more ticket(s) for this event.`);
    }
    const line = cart.find((l) => sameLine(l, eventId, bundleId));
    if (line) line.qty += qty;
    else cart.push({ eventId, bundleId: bundleId || null, qty });
    saveCart(cart);
    flashMsg('success', `Added ${qty} × ${unit.label} for ${ev.title} to your cart.`);
  }

  function changeQty(eventId, bundleId, delta) {
    const ev = getEvent(eventId);
    const unit = findUnit(ev, bundleId);
    const cart = getCart();
    const line = cart.find((l) => sameLine(l, eventId, bundleId));
    if (!ev || !unit || !line) return render();
    const next = line.qty + delta;
    if (next < 1) return removeFromCart(eventId, bundleId);
    const otherTickets = ticketsInCart(cart, ev) - unit.tickets * line.qty;
    const cap = Math.min(remaining(ev), MAX_PER_ORDER);
    if (otherTickets + unit.tickets * next > cap) {
      flashMsg('error', `Only ${cap - otherTickets} more ticket(s) can be added for ${ev.title}.`);
    } else {
      line.qty = next;
      saveCart(cart);
    }
    return render();
  }

  function removeFromCart(eventId, bundleId) {
    saveCart(getCart().filter((l) => !sameLine(l, eventId, bundleId)));
    return render();
  }

  function cartLines() {
    const items = [];
    let total = 0;
    for (const line of validCart()) {
      const ev = getEvent(line.eventId);
      const unit = findUnit(ev, line.bundleId);
      const lineTotal = round2(unit.price * line.qty);
      total += lineTotal;
      items.push({ ev, bundleId: line.bundleId || null, unit, qty: line.qty, tickets: unit.tickets * line.qty, lineTotal });
    }
    return { items, total: round2(total) };
  }

  /* ---------- checkout ---------- */
  async function placeOrder(form) {
    const fd = new FormData(form);
    const name = String(fd.get('name') || '').trim();
    const email = String(fd.get('email') || '').trim();
    if (!name) return inlineError(form, 'Please enter your name.');
    if (!/^\S+@\S+\.\S+$/.test(email)) return inlineError(form, 'Please enter a valid email address.');

    const items = validCart().map((l) => ({ event_id: l.eventId, bundle_id: l.bundleId || null, qty: l.qty }));
    if (!items.length) return inlineError(form, 'Your cart is empty.');

    // Signed in: the order is saved to the account. Signed out: it is a guest order.
    const isGuest = !(await getAccessToken());

    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;
    try {
      // The database checks prices and availability and records the order.
      const order = await rpc('place_order', { p_name: name, p_email: email, p_items: items });
      saveCart([]);
      if (isGuest) {
        lastGuestOrder = { id: order.id, total: Number(order.total), email };
        location.hash = '#/thanks';
      } else {
        flashMsg('success', `Order ${order.id} placed. Your tickets are listed below.`);
        location.hash = '#/orders';
      }
      await render();
    } catch (err) {
      if (submit) submit.disabled = false;
      inlineError(form, err.message);
    }
  }

  /* ---------- admin actions ---------- */
  // Parses "Name | tickets | price" lines. Keeps existing bundle IDs when names match.
  function parseBundles(text, previous, capacity) {
    const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
    return lines.map((line, i) => {
      const parts = line.split('|').map((s) => s.trim());
      if (parts.length !== 3 || !parts[0]) {
        throw new Error(`Bundle line ${i + 1} must look like: Name | tickets | price`);
      }
      const [name, ticketsRaw, priceRaw] = parts;
      const tickets = Math.floor(Number(ticketsRaw));
      const price = round2(Number(priceRaw));
      if (!(tickets >= 2)) throw new Error(`Bundle "${name}" must include at least 2 tickets.`);
      if (tickets > capacity) throw new Error(`Bundle "${name}" has more tickets than the total capacity.`);
      if (!(price >= 0)) throw new Error(`Bundle "${name}" needs a price of 0 or more.`);
      const match = previous.find((p) => p.name === name);
      return { id: match ? match.id : 'b-' + uid(), name, tickets, price };
    });
  }

  async function saveEventFromForm(form) {
    const f = Object.fromEntries(new FormData(form));
    const title = (f.title || '').trim();
    const venue = (f.venue || '').trim();
    const city = (f.city || '').trim();
    let description = (f.description || '').trim();
    const category = f.category || CATEGORIES[0];
    const date = new Date(f.date);
    const price = round2(Number(f.price));
    const capacity = Math.floor(Number(f.capacity));
    const imageRaw = (f.image || '').trim();
    let image = safeImage(imageRaw);

    if (!title) return inlineError(form, 'Please enter a title.');
    if (!f.date || isNaN(date)) return inlineError(form, 'Please pick a valid date and time.');
    if (!venue || !city) return inlineError(form, 'Please enter a venue and city.');
    if (!(price >= 0)) return inlineError(form, 'Price must be 0 or more.');
    if (!(capacity >= 1)) return inlineError(form, 'Total tickets must be at least 1.');
    if (imageRaw && !image) return inlineError(form, 'Image must be a full http:// or https:// link.');

    const ev = f.id ? getEvent(f.id) : null;
    if (f.id && !ev) return inlineError(form, 'That event no longer exists.');
    if (ev && capacity < ev.sold) return inlineError(form, `Total tickets cannot be lower than the ${ev.sold} already sold.`);

    let bundles;
    try {
      bundles = parseBundles(f.bundles, ev ? bundlesOf(ev) : [], capacity);
    } catch (err) {
      return inlineError(form, err.message);
    }

    if (f.imageFile instanceof File && f.imageFile.size > 0) {
      try {
        image = await uploadEventImage(f.imageFile);
      } catch (err) {
        return inlineError(form, `Image upload failed: ${err.message}`);
      }
    }

    // If the automatic description never ran (e.g. saved straight away), try once, briefly.
    // If it fails or is slow, the event is still saved without one.
    if (!ev && !description && !form.dataset.aiTried) {
      try {
        description = await suggestDescription(title, [venue, city].filter(Boolean).join(', '), 10000);
      } catch (err) {
        description = '';
      }
    }

    // The link is kept in banner_url (and in image, for older code that reads it).
    const row = { title, category, date: date.toISOString(), venue, city, description, price, capacity, image, banner_url: image || null };
    try {
      let id = ev ? ev.id : null;
      if (ev) {
        await api(`events?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', body: row, prefer: 'return=minimal' });
      } else {
        id = 'evt-' + uid();
        await api('events', { method: 'POST', body: { id, ...row }, prefer: 'return=minimal' });
      }
      // Replace the bundle list for this event.
      await api(`ticket_bundles?event_id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', prefer: 'return=minimal' });
      if (bundles.length) {
        await api('ticket_bundles', {
          method: 'POST',
          body: bundles.map((b, i) => ({ id: b.id, event_id: id, name: b.name, tickets: b.tickets, price: b.price, position: i })),
          prefer: 'return=minimal'
        });
      }
      flashMsg('success', ev ? 'Event updated.' : 'Event created and now visible on the browse page.');
      location.hash = '#/admin';
      await render();
    } catch (err) {
      inlineError(form, err.message);
    }
  }

  async function deleteEvent(id) {
    const ev = getEvent(id);
    if (!ev) return;
    const msg = ev.sold > 0
      ? `"${ev.title}" already has ${ev.sold} ticket(s) sold. Delete it anyway? Existing orders stay in My Tickets.`
      : `Delete "${ev.title}"?`;
    if (!confirm(msg)) return;
    try {
      await api(`events?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', prefer: 'return=minimal' });
      saveCart(getCart().filter((l) => l.eventId !== id));
      flashMsg('success', 'Event deleted.');
    } catch (err) {
      flashMsg('error', err.message);
    }
    await render();
  }

  /* ---------- views ---------- */
  const homeFilter = { q: '', cat: '' };

  function gridHtml() {
    if (!state.events.length) {
      return state.loadError
        ? ''
        : '<div class="empty" style="grid-column:1/-1"><h2>No events yet</h2><p>Add one in Manage Events.</p></div>';
    }
    const q = homeFilter.q.trim().toLowerCase();
    const list = state.events
      .filter((ev) => (!homeFilter.cat || ev.category === homeFilter.cat))
      .filter((ev) => !q || [ev.title, ev.venue, ev.city, ev.category].join(' ').toLowerCase().includes(q))
      .sort((a, b) => new Date(a.date) - new Date(b.date));

    if (!list.length) {
      return '<div class="empty" style="grid-column:1/-1"><h2>No events found</h2><p>Try a different search or category.</p></div>';
    }
    return list.map((ev) => {
      const left = remaining(ev);
      const priceLine = left === 0
        ? '<span class="tag sold-out">Sold out</span>'
        : `${priceText(ev.price)} &middot; ${left} left`;
      const bundleTag = bundlesOf(ev).length ? ' <span class="tag">Bundles</span>' : '';
      return `
        <a class="card-link" href="#/event/${esc(ev.id)}">
          <div class="card">
            <div class="card-img" style="${imgStyle(ev)}"></div>
            <div class="card-body">
              <span class="tag">${esc(ev.category)}</span>${bundleTag}
              <h3>${esc(ev.title)}</h3>
              <div class="card-meta">${esc(fmtDate(ev.date))}<br>${esc(ev.venue)}, ${esc(ev.city)}</div>
              <div class="card-price">${priceLine}</div>
            </div>
          </div>
        </a>`;
    }).join('');
  }

  function viewHome() {
    return `
      <div class="section-head">
        <div>
          <h1>Upcoming events</h1>
          <p class="muted">Find tickets for something you'll enjoy.</p>
        </div>
      </div>
      <div class="toolbar">
        <input id="search" type="search" placeholder="Search events, venues or cities" value="${esc(homeFilter.q)}" />
        <select id="cat">
          <option value="">All categories</option>
          ${CATEGORIES.map((c) => `<option ${homeFilter.cat === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
      </div>
      <div id="grid" class="grid">${gridHtml()}</div>`;
  }

  function notFound() {
    return '<div class="empty"><h2>Page not found</h2><p><a href="#/">Back to events</a></p></div>';
  }

  // Quantity dropdown for one ticket option (packs), limited by what the shopper may still add.
  function qtyOptions(ev, cart, unit) {
    const n = Math.floor(ticketsAllowed(cart, ev) / unit.tickets);
    return Array.from({ length: n }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
  }

  function viewEvent(id) {
    const ev = getEvent(id);
    if (!ev) return notFound();
    const cart = getCart();
    const left = remaining(ev);

    const options = [
      { id: '', label: 'Single ticket', tickets: 1, price: ev.price },
      ...bundlesOf(ev).map((b) => ({ id: b.id, label: b.name, tickets: b.tickets, price: b.price }))
    ];
    const allowed = ticketsAllowed(cart, ev);
    const fits = (o) => o.tickets <= allowed;
    const firstFit = options.find(fits);

    const optionHtml = options.map((o) => `
      <option value="${esc(o.id)}" ${firstFit && o.id === firstFit.id ? 'selected' : ''} ${fits(o) ? '' : 'disabled'}>
        ${esc(o.label)} &middot; ${priceText(o.price)} &middot; ${o.tickets} ticket${o.tickets > 1 ? 's' : ''}${fits(o) ? '' : ' (not enough left)'}
      </option>`).join('');

    let buyBox;
    if (!firstFit) {
      buyBox = `<button class="btn btn-block" disabled>${left === 0 ? 'Sold out' : 'Order limit reached'}</button>
                ${left > 0 ? '<p class="small muted">You already have the maximum for this event in your cart.</p>' : ''}`;
    } else {
      buyBox = `
        <div class="field" style="margin-top:16px">
          <label for="bundle">Ticket option</label>
          <select id="bundle" data-id="${esc(ev.id)}">${optionHtml}</select>
        </div>
        <div class="field">
          <label for="qty">Quantity</label>
          <select id="qty">${qtyOptions(ev, cart, firstFit)}</select>
        </div>
        <button class="btn btn-block" data-action="add" data-id="${esc(ev.id)}">Add to cart</button>`;
    }

    return `
      <a href="#/">&larr; Back to events</a>
      <div class="detail" style="margin-top:16px">
        <div>
          <div class="detail-img" style="${imgStyle(ev)}"></div>
          <span class="tag">${esc(ev.category)}</span>
          <h1 style="margin-top:10px">${esc(ev.title)}</h1>
          <p class="muted">${esc(fmtDate(ev.date))} &middot; ${esc(ev.venue)}, ${esc(ev.city)}</p>
          <h2>About this event</h2>
          <div class="detail-desc">${esc(ev.description)}</div>
        </div>
        <aside class="panel ticket-box">
          <div class="muted">Single ticket</div>
          <div class="price-big">${priceText(ev.price)}</div>
          <div class="small muted">${left === 0 ? 'Sold out' : `${left} tickets left`}</div>
          ${buyBox}
        </aside>
      </div>`;
  }

  function viewCart() {
    const { items, total } = cartLines();
    if (!items.length) {
      return `<div class="empty"><h2>Your cart is empty</h2><p>Find an event you like and add tickets.</p>
              <p><a class="btn" href="#/">Browse events</a></p></div>`;
    }
    const rows = items.map(({ ev, bundleId, unit, qty, tickets, lineTotal }) => `
      <div class="cart-item">
        <div>
          <h3><a href="#/event/${esc(ev.id)}">${esc(ev.title)}</a></h3>
          <div class="small muted">${esc(fmtDate(ev.date))} &middot; ${esc(ev.venue)}</div>
          <div class="small">${esc(unit.label)} &middot; ${priceText(unit.price)} each &middot; ${tickets} ticket${tickets > 1 ? 's' : ''}</div>
        </div>
        <div class="qty">
          <button data-action="dec" data-id="${esc(ev.id)}" data-bundle="${esc(bundleId || '')}">&minus;</button>
          <span>${qty}</span>
          <button data-action="inc" data-id="${esc(ev.id)}" data-bundle="${esc(bundleId || '')}">+</button>
        </div>
        <div><strong>${money(lineTotal)}</strong></div>
        <button class="btn btn-secondary btn-small" data-action="remove" data-id="${esc(ev.id)}" data-bundle="${esc(bundleId || '')}">Remove</button>
      </div>`).join('');
    return `
      <h1>Your cart</h1>
      <div class="cart-layout">
        <div class="panel">${rows}</div>
        <aside class="panel">
          <div class="summary-line"><span>Subtotal</span><span>${money(total)}</span></div>
          <div class="summary-line summary-total"><span>Total</span><span>${money(total)}</span></div>
          <a class="btn btn-block" href="#/checkout" style="margin-top:12px">Checkout</a>
        </aside>
      </div>`;
  }

  function viewCheckout() {
    const { items, total } = cartLines();
    if (!items.length) {
      return '<div class="empty"><h2>Nothing to check out</h2><p><a class="btn" href="#/">Browse events</a></p></div>';
    }
    const summary = items.map(({ ev, unit, qty, lineTotal }) => `
      <div class="summary-line"><span>${esc(ev.title)}<br><span class="small muted">${esc(unit.label)} &times; ${qty}</span></span><span>${money(lineTotal)}</span></div>`).join('');
    return `
      <h1>Checkout</h1>
      <div class="cart-layout">
        <form class="panel" data-form="checkout">
          <h2>Your details</h2>
          ${session
            ? `<p class="small muted">Signed in as ${esc(session.email)}. This order will be saved to your account.</p>`
            : `<div class="notice info">Checking out as a guest.
                <a href="#/login" data-action="login-for-checkout">Sign in</a> or
                <a href="#/signup" data-action="login-for-checkout">create an account</a> to keep your tickets in My Tickets.
                You can also create an account later with the same email.</div>`}
          <div class="field">
            <label for="name">Full name</label>
            <input id="name" name="name" required autocomplete="name" value="${esc(session ? session.name : '')}" />
          </div>
          <div class="field">
            <label for="email">Email for your tickets</label>
            <input id="email" name="email" type="email" required autocomplete="email" value="${esc(session ? session.email : '')}" />
          </div>
          <p class="small muted">Demo checkout: no payment is taken. Ticket counts are updated in the Supabase database.</p>
          <button class="btn" type="submit">Place order</button>
          <a class="btn btn-secondary" href="#/cart">Back to cart</a>
        </form>
        <aside class="panel">
          <h2>Order summary</h2>
          ${summary}
          <div class="summary-line summary-total"><span>Total</span><span>${money(total)}</span></div>
        </aside>
      </div>`;
  }

  function viewOrders(orders, loadError) {
    if (loadError) {
      return `<div class="notice error">Could not load your tickets: ${esc(loadError)}</div>`;
    }
    if (!orders.length) {
      return '<div class="empty"><h2>No tickets yet</h2><p>Tickets you buy with this account will show up here.</p><p><a class="btn" href="#/">Browse events</a></p></div>';
    }
    return `
      <h1>My tickets</h1>
      <p class="muted">Orders on your account (${esc(session.email)}), on any device.</p>
      ${orders.map((o) => `
        <div class="panel" style="margin-bottom:16px">
          <div class="section-head">
            <div>
              <strong>${esc(o.id)}</strong>
              <div class="small muted">${esc(fmtDate(o.createdAt))} &middot; ${esc(o.buyer?.name)} (${esc(o.buyer?.email)})</div>
            </div>
            <strong>${money(o.total)}</strong>
          </div>
          ${o.items.map((i) => `
            <div class="summary-line">
              <span>${esc(i.title)} &middot; ${esc(i.label || 'Single ticket')} &times; ${i.qty}<br><span class="small muted">${esc(fmtDate(i.date))} &middot; ${esc(i.venue)}</span></span>
              <span>${money(i.lineTotal ?? i.unitPrice * i.qty)}</span>
            </div>`).join('')}
        </div>`).join('')}`;
  }

  function viewSignedIn() {
    return `<div class="panel auth-panel">
      <h1>Signed in</h1>
      <p class="muted">${esc(session.name ? `${session.name} · ` : '')}${esc(session.email)}</p>
      <p><a class="btn" href="#/orders">My tickets</a>
      ${session.is_admin ? '<a class="btn btn-secondary" href="#/admin">Manage events</a>' : ''}
      <button class="btn btn-secondary" data-action="signout">Sign out</button></p>
    </div>`;
  }

  function viewLogin() {
    if (session) return viewSignedIn();
    return `<div class="panel auth-panel">
      <h1>Sign in</h1>
      <p class="muted">Sign in to buy tickets and see them on any device.</p>
      <form data-form="login">
        <div class="field"><label for="login-email">Email</label>
          <input id="login-email" name="email" type="email" required autocomplete="username" /></div>
        <div class="field"><label for="login-password">Password</label>
          <input id="login-password" name="password" type="password" required autocomplete="current-password" /></div>
        <button class="btn btn-block" type="submit">Sign in</button>
      </form>
      <p class="small muted" style="margin-top:16px">New to EventHub? <a href="#/signup">Create an account</a></p>
    </div>`;
  }

  function viewThanks() {
    if (!lastGuestOrder) return '<div class="empty"><h2>Thanks!</h2><p><a class="btn" href="#/">Browse events</a></p></div>';
    const o = lastGuestOrder;
    return `<div class="panel auth-panel">
      <h1>Order placed 🎉</h1>
      <p>Order <strong>${esc(o.id)}</strong> &middot; ${money(o.total)}</p>
      <p class="muted">Keep this order number. To see your tickets any time, create an account with
        <strong>${esc(o.email)}</strong>. This order will be added to it once you confirm your email.</p>
      <p><a class="btn" href="#/signup">Create an account</a>
      <a class="btn btn-secondary" href="#/">Keep browsing</a></p>
    </div>`;
  }

  function viewSignup() {
    if (session) return viewSignedIn();
    return `<div class="panel auth-panel">
      <h1>Create an account</h1>
      <p class="muted">You need an account to buy tickets.</p>
      <form data-form="signup">
        <div class="field"><label for="su-name">Full name</label>
          <input id="su-name" name="name" required autocomplete="name" /></div>
        <div class="field"><label for="su-email">Email</label>
          <input id="su-email" name="email" type="email" required autocomplete="email" value="${esc(lastGuestOrder ? lastGuestOrder.email : '')}" /></div>
        <div class="field"><label for="su-password">Password (at least 6 characters)</label>
          <input id="su-password" name="password" type="password" required minlength="6" autocomplete="new-password" /></div>
        <div class="field"><label for="su-password2">Repeat password</label>
          <input id="su-password2" name="password2" type="password" required minlength="6" autocomplete="new-password" /></div>
        <button class="btn btn-block" type="submit">Create account</button>
      </form>
      <p class="small muted" style="margin-top:16px">Already have an account? <a href="#/login">Sign in</a></p>
    </div>`;
  }

  function viewNoAccess() {
    return `<div class="empty"><h2>No admin access</h2>
      <p>${esc(session ? session.email : '')} is signed in, but this account is not an event manager.</p>
      <p><button class="btn btn-secondary" data-action="signout">Sign out</button></p></div>`;
  }

  function bundlesText(ev) {
    return bundlesOf(ev).map((b) => `${b.name} | ${b.tickets} | ${b.price}`).join('\n');
  }

  function adminTabs(active) {
    const tab = (id, href, label) => `<a class="tab${active === id ? ' active' : ''}" href="${href}"${active === id ? ' aria-current="page"' : ''}>${label}</a>`;
    return `<nav class="tabs" aria-label="Admin">${tab('events', '#/admin', 'Events')}${tab('orders', '#/admin/orders', 'Orders')}</nav>`;
  }

  // Admin Orders page: totals, a search box and every order.
  const adminOrders = { list: [], q: '' };

  function orderMatches(o, q) {
    if (!q) return true;
    const hay = [o.id, o.buyer.name, o.buyer.email, ...o.items.map((i) => i.title)].join(' ').toLowerCase();
    return hay.includes(q.toLowerCase());
  }

  function adminOrderRows() {
    const list = adminOrders.list.filter((o) => orderMatches(o, adminOrders.q));
    if (!list.length) {
      return `<tr><td colspan="5" class="muted">${adminOrders.list.length ? 'No orders match your search.' : 'No orders yet.'}</td></tr>`;
    }
    return list.map((o) => `
      <tr>
        <td><strong>${esc(o.id)}</strong><div class="small muted">${esc(fmtDate(o.createdAt))}</div></td>
        <td>${esc(o.buyer.name)}<div class="small muted">${esc(o.buyer.email)}</div>
          <span class="tag ${o.isGuest ? 'tag-guest' : 'tag-account'}">${o.isGuest ? 'Guest' : 'Account'}</span></td>
        <td>${o.items.map((i) => `<div>${esc(i.title)} <span class="small muted">&middot; ${esc(i.label || 'Single ticket')} &times; ${i.qty}</span></div>`).join('')}</td>
        <td>${o.items.reduce((s, i) => s + (i.tickets || 1) * i.qty, 0)}</td>
        <td><strong>${money(o.total)}</strong></td>
      </tr>`).join('');
  }

  function viewAdminOrders(loadError) {
    if (loadError) return `${adminTabs('orders')}<div class="notice error">Could not load orders: ${esc(loadError)}</div>`;
    const list = adminOrders.list;
    const revenue = round2(list.reduce((s, o) => s + o.total, 0));
    const tickets = list.reduce((s, o) => s + o.items.reduce((t, i) => t + (i.tickets || 1) * i.qty, 0), 0);
    const guests = list.filter((o) => o.isGuest).length;
    return `
      ${adminTabs('orders')}
      <div class="stats">
        <div class="stat panel"><div class="stat-value">${list.length}</div><div class="small muted">Orders</div></div>
        <div class="stat panel"><div class="stat-value">${tickets}</div><div class="small muted">Tickets sold</div></div>
        <div class="stat panel"><div class="stat-value">${money(revenue)}</div><div class="small muted">Revenue</div></div>
        <div class="stat panel"><div class="stat-value">${list.length - guests} / ${guests}</div><div class="small muted">Account / guest orders</div></div>
      </div>
      <div class="section-head">
        <h2>All orders</h2>
        <input id="order-search" type="search" placeholder="Search order, buyer, email or event" aria-label="Search orders" value="${esc(adminOrders.q)}" />
      </div>
      <table>
        <thead><tr><th>Order</th><th>Buyer</th><th>Items</th><th>Tickets</th><th>Total</th></tr></thead>
        <tbody id="order-rows">${adminOrderRows()}</tbody>
      </table>`;
  }

  function viewAdmin(editId) {
    const events = state.events.slice().sort((a, b) => new Date(a.date) - new Date(b.date));
    const ev = editId ? getEvent(editId) : null;
    const v = ev || { title: '', category: CATEGORIES[0], date: '', venue: '', city: '', description: '', price: 0, capacity: 100, image: '', bundles: [] };
    const dtVal = ev && ev.date ? toLocalInput(ev.date) : '';

    const rows = events.length
      ? events.map((e) => `
          <tr>
            <td><strong>${esc(e.title)}</strong><div class="small muted">${esc(e.city)}${bundlesOf(e).length ? ` &middot; ${bundlesOf(e).length} bundle(s)` : ''}</div></td>
            <td class="small">${esc(fmtDate(e.date))}</td>
            <td>${e.sold} / ${e.capacity}</td>
            <td class="actions">
              <a class="btn btn-secondary btn-small" href="#/admin/${esc(e.id)}">Edit</a>
              <button class="btn btn-danger btn-small" data-action="delete" data-id="${esc(e.id)}">Delete</button>
            </td>
          </tr>`).join('')
      : '<tr><td colspan="4" class="muted">No events yet.</td></tr>';

    return `
      ${adminTabs('events')}
      <div class="admin-layout">
        <div class="panel">
          <h2>${ev ? 'Edit event' : 'Create event'}</h2>
          <form data-form="event">
            <input type="hidden" name="id" value="${ev ? esc(ev.id) : ''}" />
            <div class="field"><label for="f-title">Title</label>
              <input id="f-title" name="title" required value="${esc(v.title)}" /></div>
            <div class="row">
              <div class="field"><label for="f-cat">Category</label>
                <select id="f-cat" name="category">
                  ${CATEGORIES.map((c) => `<option ${c === v.category ? 'selected' : ''}>${esc(c)}</option>`).join('')}
                </select></div>
              <div class="field"><label for="f-date">Date &amp; time</label>
                <input id="f-date" type="datetime-local" name="date" required value="${dtVal}" /></div>
            </div>
            <div class="row">
              <div class="field"><label for="f-venue">Venue</label>
                <input id="f-venue" name="venue" required value="${esc(v.venue)}" /></div>
              <div class="field"><label for="f-city">City</label>
                <input id="f-city" name="city" required value="${esc(v.city)}" /></div>
            </div>
            <div class="row">
              <div class="field"><label for="f-price">Single ticket price (USD, 0 for free)</label>
                <input id="f-price" type="number" name="price" min="0" step="0.01" required value="${v.price}" /></div>
              <div class="field"><label for="f-cap">Total tickets</label>
                <input id="f-cap" type="number" name="capacity" min="1" step="1" required value="${v.capacity}" /></div>
            </div>
            <div class="field"><label for="f-bundles">Bundles (optional, one per line)</label>
              <textarea id="f-bundles" name="bundles" rows="3" placeholder="Family 4-pack | 4 | 64">${esc(bundlesText(v))}</textarea>
              <div class="small muted">Format: Name | tickets | price. A bundle uses that many tickets from the total.</div></div>
            <div class="field"><label for="f-img">Image URL (optional)</label>
              <input id="f-img" name="image" placeholder="https://..." value="${esc(v.image)}" /></div>
            <div class="field"><label for="f-img-file">Or upload an image</label>
              <input id="f-img-file" type="file" name="imageFile" accept="image/jpeg,image/png,image/webp,image/gif" /></div>
            <div class="field"><label for="f-desc">Description</label>
              <textarea id="f-desc" name="description" rows="5"${ev ? '' : ' placeholder="Filled in by AI once you enter the title, venue and city. You can also write your own."'}>${esc(v.description)}</textarea>
              ${ev ? '' : '<div id="desc-status" class="ai-status" aria-live="polite"></div>'}</div>
            <button class="btn" type="submit">${ev ? 'Save changes' : 'Create event'}</button>
            ${ev ? '<a class="btn btn-secondary" href="#/admin">Cancel</a>' : ''}
          </form>
        </div>
        <div>
          <div class="section-head">
            <h2>All events (${events.length})</h2>
          </div>
          <table>
            <thead><tr><th>Event</th><th>Date</th><th>Sold</th><th></th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      </div>`;
  }

  /* ---------- router ---------- */
  function route() {
    const parts = decodeURIComponent(location.hash.replace(/^#/, '')).split('/').filter(Boolean);
    switch (parts[0]) {
      case 'event': return { name: 'event', id: parts[1] };
      case 'cart': return { name: 'cart' };
      case 'checkout': return { name: 'checkout' };
      case 'orders': return { name: 'orders' };
      case 'login': return { name: 'login' };
      case 'signup': return { name: 'signup' };
      case 'thanks': return { name: 'thanks' };
      case 'admin':
        if (parts[1] === 'orders') return { name: 'admin', tab: 'orders' };
        return { name: 'admin', tab: 'events', id: parts[1] || null };
      default: return { name: 'home' };
    }
  }

  function updateCartBadge() {
    const count = cartLines().items.reduce((sum, i) => sum + i.tickets, 0);
    const badge = $('#cart-count');
    if (badge) badge.textContent = count;
  }

  let rendering = 0;
  async function render() {
    const ticket = ++rendering;
    try {
      await loadEvents();
      state.loadError = null;
    } catch (err) {
      state.loadError = err.message;
    }
    if (ticket !== rendering) return; // a newer render has started

    const r = route();
    // Pages that need an account send signed-out visitors to sign in, then bring them back.
    if (!session && r.name === 'orders') {
      afterLogin = location.hash;
      flashMsg('info', 'Please sign in to see your tickets. Guest orders appear here once you sign in with the same email.');
      location.hash = '#/login';
      return; // the hashchange renders the sign-in page
    }
    const isAdmin = r.name === 'admin' && session ? await checkAdmin() : false;
    if (r.name === 'admin' && session && session.is_admin !== isAdmin) {
      session.is_admin = isAdmin;
      write(SESSION_KEY, session);
    }
    let orders = [];
    let ordersError = null;
    if (r.name === 'orders') {
      try { orders = await loadMyOrders(); } catch (err) { ordersError = err.message; }
    }
    let adminOrdersError = null;
    if (r.name === 'admin' && r.tab === 'orders' && isAdmin) {
      try { adminOrders.list = await loadAllOrders(); } catch (err) { adminOrdersError = err.message; }
    }
    if (ticket !== rendering) return;

    let html;
    switch (r.name) {
      case 'event': html = viewEvent(r.id); break;
      case 'cart': html = viewCart(); break;
      case 'checkout': html = viewCheckout(); break;
      case 'orders': html = viewOrders(orders, ordersError); break;
      case 'login': html = viewLogin(); break;
      case 'signup': html = viewSignup(); break;
      case 'thanks': html = viewThanks(); break;
      case 'admin':
        if (!session) {
          flashMsg('info', 'Please sign in to manage events.');
          afterLogin = location.hash;
          html = viewLogin();
        } else if (!isAdmin) {
          html = viewNoAccess();
        } else if (r.tab === 'orders') {
          html = viewAdminOrders(adminOrdersError);
        } else {
          html = viewAdmin(r.id);
        }
        break;
      default: html = viewHome();
    }
    updateAuthLink();
    const f = takeFlash();
    const banner = state.loadError
      ? `<div class="notice error">Could not load events from the database: ${esc(state.loadError)}</div>`
      : '';
    app.innerHTML = banner + (f ? `<div class="notice ${f.type}">${esc(f.text)}</div>` : '') + html;
    updateCartBadge();
  }

  /* ---------- events ---------- */
  app.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    const id = el.dataset.id;
    const bundle = el.dataset.bundle || null;
    switch (action) {
      case 'add': {
        const qty = Number(($('#qty') || {}).value || 1);
        const bundleSel = $('#bundle');
        addToCart(id, bundleSel && bundleSel.value ? bundleSel.value : null, qty);
        render();
        break;
      }
      case 'inc': changeQty(id, bundle, 1); break;
      case 'dec': changeQty(id, bundle, -1); break;
      case 'remove': removeFromCart(id, bundle); break;
      case 'delete': deleteEvent(id); break;
      case 'signout': signOutAndGo(); break;
      case 'login-for-checkout': afterLogin = '#/checkout'; break; // the link itself opens sign in / sign up
    }
  });

  app.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    if (form.dataset.form === 'checkout') placeOrder(form);
    else if (form.dataset.form === 'event') {
      // Saving can take a few seconds (image upload, AI description). Ignore repeat clicks meanwhile.
      if (form.dataset.busy) return;
      form.dataset.busy = '1';
      const btn = form.querySelector('button[type="submit"]');
      const label = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
      saveEventFromForm(form).finally(() => {
        delete form.dataset.busy;
        if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = label; }
      });
    }
    else if (form.dataset.form === 'login') doLogin(form);
    else if (form.dataset.form === 'signup') doSignup(form);
  });

  app.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'search' || t.id === 'cat') {
      homeFilter.q = $('#search').value;
      homeFilter.cat = $('#cat').value;
      const grid = $('#grid');
      if (grid) grid.innerHTML = gridHtml();
    } else if (t.id === 'bundle') {
      // Changing the ticket option refreshes the quantity choices.
      const ev = getEvent(t.dataset.id);
      const unit = findUnit(ev, t.value || null);
      const qty = $('#qty');
      if (ev && unit && qty) qty.innerHTML = qtyOptions(ev, getCart(), unit);
    } else if (t.id === 'order-search') {
      adminOrders.q = t.value;
      const rows = $('#order-rows');
      if (rows) rows.innerHTML = adminOrderRows();
    } else if (t.id === 'f-desc') {
      // Text the admin writes is theirs: the AI won't replace it. Clearing the box lets the AI fill it again.
      if (t.value.trim()) t.dataset.typed = '1';
      else delete t.dataset.typed;
      const status = $('#desc-status');
      if (status) { status.className = 'ai-status'; status.textContent = ''; }
    }
  });

  // Leaving the title, venue or city field starts the automatic description (create form only).
  app.addEventListener('change', (e) => {
    if (['f-title', 'f-venue', 'f-city'].includes(e.target.id)) autoDescribe(e.target.form);
  });

  document.getElementById('auth-link').addEventListener('click', (e) => {
    if (!session) return; // signed out: the link goes to #/login
    e.preventDefault();
    signOutAndGo();
  });

  window.addEventListener('hashchange', () => {
    takeSessionFromUrl();
    render();
  });

  (async function start() {
    takeSessionFromUrl();
    // Sessions saved before the menu tracked admin status: look it up once.
    if (session && session.is_admin === undefined) {
      session.is_admin = await checkAdmin();
      if (session) write(SESSION_KEY, session);
    }
    render();
  })();
})();
