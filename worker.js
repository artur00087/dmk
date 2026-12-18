// Cloudflare Worker: API для админ-панели и заказов ДМК (адреса /api/*). Остальное отдаёт папка со статикой (ASSETS).
// Нужны: секрет ADMIN_PASSWORD, привязка DMK_KV и ключ почты RESEND_API_KEY (или BREVO_API_KEY). См. README.
const CATS = ['arm', 'pipe', 'sheet', 'angle', 'channel', 'flat', 'mesh'];
const STOCK = ['', 'in', 'order', 'out'];
const SESSION_TTL = 12 * 3600; // секунд
const DEFAULT_ORDER_EMAIL = 'dmk.nikonorov@yandex.ru';
const MAX_ORDERS = 200;
const ORDER_STATUSES = ['new', 'done', 'cancel'];
const ORDER_ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const enc = new TextEncoder();

const escHtml = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtMoney = (n) => `${(Math.round(Number(n) * 100) / 100).toLocaleString('ru-RU')} ₽`;

function fmtDate(iso) {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso || '');
  }
}

function getEmailConfig(env) {
  const resendKey = String(env.RESEND_API_KEY || '').trim();
  const brevoKey = String(env.BREVO_API_KEY || '').trim();
  const provider = resendKey ? 'resend' : brevoKey ? 'brevo' : null;
  const rawTo = String(env.ORDER_EMAIL || DEFAULT_ORDER_EMAIL);
  const toList = rawTo
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!toList.length) toList.push(DEFAULT_ORDER_EMAIL);
  const customFrom = String(env.ORDER_FROM || '').trim();
  const from = customFrom || (provider === 'resend' ? 'ДМК Заказы <onboarding@resend.dev>' : '');
  return { provider, resendKey, brevoKey, toList, from };
}

function makeOrderId() {
  const d = new Date(Date.now() + 3 * 3600 * 1000);
  const yy = String(d.getUTCFullYear()).slice(-2);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let rnd = '';
  for (let i = 0; i < 4; i++) rnd += ORDER_ID_CHARS[bytes[i] % ORDER_ID_CHARS.length];
  return `DMK-${yy}${mm}${dd}-${rnd}`;
}

function parseSender(fromStr, fallbackEmail) {
  const m = String(fromStr || '').match(/^\s*(.+?)\s*<([^<>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^["']|["']$/g, '').trim() || 'ДМК Заказы', email: m[2].trim() };
  if (fromStr && fromStr.includes('@')) return { name: 'ДМК Заказы', email: fromStr.trim() };
  return { name: 'ДМК Заказы', email: fallbackEmail };
}

async function sendOrderEmail(env, order) {
  const cfg = getEmailConfig(env);
  const deliveryLabel = order.delivery === 'delivery' ? 'Доставка' : 'Самовывоз';
  const dateLabel = fmtDate(order.created);
  const totalLabel = order.total > 0 ? fmtMoney(order.total) : 'по запросу';
  const subject = `Заявка ${order.id} с сайта ДМК — ${totalLabel} (${order.phone})`;

  const textLines = [
    `Новая заявка с сайта ДМК: ${order.id}`,
    `Дата: ${dateLabel} (МСК)`,
    `Имя: ${order.name || '—'}`,
    `Телефон: ${order.phone}`,
    ...(order.email ? [`E-mail клиента: ${order.email}`] : []),
    `Получение: ${deliveryLabel}`,
    `Комментарий: ${order.comment || '—'}`,
    '',
    'Состав заказа:',
    ...order.items.map((it, idx) => {
      const pricePart = it.price ? ` × ${fmtMoney(it.price)} = ${fmtMoney(it.subtotal)}` : ' (цена по запросу)';
      return `${idx + 1}. ${it.name} — ${it.qty} ${it.unit}${pricePart}`;
    }),
    '',
    `Итого предварительно: ${totalLabel}${order.hasQuoteItems ? ' (без учёта позиций «по запросу»)' : ''}`,
  ];
  const text = textLines.join('\n');

  const itemRowsHtml = order.items
    .map(
      (it, idx) => `<tr>
        <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;color:#5d646c;">${idx + 1}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;color:#1b1e22;font-weight:600;">${escHtml(it.name)}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;white-space:nowrap;color:#1b1e22;">${it.qty} ${escHtml(it.unit)}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;white-space:nowrap;text-align:right;color:#1b1e22;">${it.price ? escHtml(fmtMoney(it.price)) : 'по запросу'}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e5e7eb;white-space:nowrap;text-align:right;font-weight:700;color:#1b1e22;">${it.subtotal ? escHtml(fmtMoney(it.subtotal)) : 'по запросу'}</td>
      </tr>`
    )
    .join('');

  const telHref = 'tel:' + String(order.phone || '').replace(/[^\d+]/g, '');
  const html = `<!doctype html><html lang="ru"><body style="margin:0;padding:20px;background:#f3f4f5;font-family:Arial,Helvetica,sans-serif;color:#1b1e22;">
  <div style="max-width:680px;margin:0 auto;background:#ffffff;border-top:6px solid #f5c400;box-shadow:0 2px 10px rgba(0,0,0,.08);">
    <div style="background:#1b1e22;color:#ffffff;padding:18px 24px;">
      <div style="font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:#f5c400;font-weight:700;">Донецкая Металлургическая Компания</div>
      <h1 style="margin:6px 0 0;font-size:22px;">Заявка ${escHtml(order.id)}</h1>
      <div style="margin-top:4px;font-size:13px;color:#cfd3d7;">${escHtml(dateLabel)} (МСК)</div>
    </div>
    <div style="padding:20px 24px;">
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:18px;">
        <tr><td style="padding:5px 0;color:#5d646c;width:150px;">Клиент:</td><td style="padding:5px 0;font-weight:700;">${escHtml(order.name || 'Не указано')}</td></tr>
        <tr><td style="padding:5px 0;color:#5d646c;">Телефон:</td><td style="padding:5px 0;font-weight:700;"><a href="${escHtml(telHref)}" style="color:#1b1e22;">${escHtml(order.phone)}</a></td></tr>
        ${order.email ? `<tr><td style="padding:5px 0;color:#5d646c;">E-mail:</td><td style="padding:5px 0;"><a href="mailto:${escHtml(order.email)}" style="color:#1b1e22;">${escHtml(order.email)}</a></td></tr>` : ''}
        <tr><td style="padding:5px 0;color:#5d646c;">Получение:</td><td style="padding:5px 0;font-weight:700;">${escHtml(deliveryLabel)}</td></tr>
        <tr><td style="padding:5px 0;color:#5d646c;vertical-align:top;">Комментарий:</td><td style="padding:5px 0;">${escHtml(order.comment || '—')}</td></tr>
      </table>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead>
          <tr style="background:#f1f2f3;text-align:left;">
            <th style="padding:9px 8px;border-bottom:2px solid #1b1e22;">№</th>
            <th style="padding:9px 8px;border-bottom:2px solid #1b1e22;">Позиция</th>
            <th style="padding:9px 8px;border-bottom:2px solid #1b1e22;">Кол-во</th>
            <th style="padding:9px 8px;border-bottom:2px solid #1b1e22;text-align:right;">Цена</th>
            <th style="padding:9px 8px;border-bottom:2px solid #1b1e22;text-align:right;">Сумма</th>
          </tr>
        </thead>
        <tbody>${itemRowsHtml}</tbody>
      </table>
      <div style="margin-top:16px;padding:14px 16px;background:#f8f9fa;border-left:4px solid #f5c400;display:flex;justify-content:space-between;align-items:baseline;">
        <span style="font-size:15px;font-weight:700;">Итого предварительно:</span>
        <span style="font-size:20px;font-weight:700;margin-left:12px;">${escHtml(totalLabel)}</span>
      </div>
      ${order.hasQuoteItems ? '<p style="margin:8px 0 0;font-size:12px;color:#5d646c;">* В заказе есть позиции с ценой «по запросу», итоговая сумма не включает их.</p>' : ''}
    </div>
  </div>
</body></html>`;

  const tgToken = String(env.TG_BOT_TOKEN || '').trim();
  const tgChat = String(env.TG_CHAT_ID || '').trim();
  if (tgToken && tgChat) {
    try {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: tgChat, text }),
      });
    } catch {}
  }

  if (!cfg.provider) {
    return { sent: false, provider: null, error: 'email_not_configured' };
  }

  try {
    if (cfg.provider === 'resend') {
      const payload = {
        from: cfg.from,
        to: cfg.toList,
        subject,
        html,
        text,
      };
      if (order.email) payload.reply_to = order.email;
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.resendKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 200);
        return { sent: false, provider: 'resend', error: `resend_${res.status}: ${errText}` };
      }
      return { sent: true, provider: 'resend', error: null };
    }

    if (cfg.provider === 'brevo') {
      const payload = {
        sender: parseSender(cfg.from, cfg.toList[0]),
        to: cfg.toList.map((email) => ({ email })),
        subject,
        htmlContent: html,
        textContent: text,
      };
      if (order.email) payload.replyTo = { email: order.email };
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': cfg.brevoKey,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 200);
        return { sent: false, provider: 'brevo', error: `brevo_${res.status}: ${errText}` };
      }
      return { sent: true, provider: 'brevo', error: null };
    }
  } catch (e) {
    return { sent: false, provider: cfg.provider, error: String(e && e.message ? e.message : e).slice(0, 200) };
  }

  return { sent: false, provider: cfg.provider, error: 'unknown_provider' };
}

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const safeEqual = (a, b) => {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
};

const hmacKey = (env) =>
  crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET || 's:' + env.ADMIN_PASSWORD),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

async function makeToken(env) {
  const exp = String(Date.now() + SESSION_TTL * 1000);
  const sig = hex(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(exp)));
  return exp + '.' + sig;
}

async function tokenOk(env, token) {
  if (!token || !env.ADMIN_PASSWORD) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const good = hex(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(exp)));
  return safeEqual(enc.encode(good), enc.encode(sig));
}

const getCookie = (req, name) => {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
};
const setCookie = (value, maxAge) =>
  `dmk_s=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

// Ограничение попыток входа: счётчик в кэше Cloudflare (не тратит записи KV).
const rlReq = (ip) => new Request('https://rl.dmk.invalid/' + encodeURIComponent(ip));
async function rlGet(ip) {
  try { const r = await caches.default.match(rlReq(ip)); return r ? parseInt(await r.text(), 10) || 0 : 0; } catch { return 0; }
}
async function rlSet(ip, n) {
  try { await caches.default.put(rlReq(ip), new Response(String(n), { headers: { 'cache-control': 'max-age=900' } })); } catch {}
}

function clean(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.items) || d.items.length > 1000) return null;
  const seen = new Set(), items = [];
  for (const p of d.items) {
    if (!p || typeof p !== 'object') return null;
    const name = String(p.name || '').trim().slice(0, 200);
    if (!name) return null;
    let id = String(p.id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
    if (!id || seen.has(id)) id = 'p' + Math.random().toString(36).slice(2, 10);
    seen.add(id);
    const price = Number(p.price);
    const stock = STOCK.includes(p.stock) ? p.stock : '';
    const qty = Number(p.qty);
    items.push({
      id,
      cat: CATS.includes(p.cat) ? p.cat : 'arm',
      name,
      desc: String(p.desc || '').trim().slice(0, 500),
      price: price > 0 && price < 1e9 ? Math.round(price * 100) / 100 : null,
      unit: String(p.unit || '').trim().slice(0, 12) || 'шт.',
      stock,
      qty: stock === 'in' && qty > 0 && qty < 1e9 ? Math.round(qty * 100) / 100 : null,
    });
  }
  const n = d.notice || {};
  const text = String(n.text || '').trim().slice(0, 300);
  return { saved: true, notice: { on: !!n.on && !!text, text }, items, updated: new Date().toISOString() };
}

async function getOrders(env) {
  if (!env.DMK_KV) return [];
  try {
    const raw = await env.DMK_KV.get('orders');
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveOrders(env, orders) {
  await env.DMK_KV.put('orders', JSON.stringify(orders.slice(0, MAX_ORDERS)));
}

async function api(request, env, url) {
  const route = url.pathname.replace(/^\/api\//, '').replace(/\/$/, '');
  const method = request.method;

  if (route === 'data' && method === 'GET') {
    const raw = env.DMK_KV ? await env.DMK_KV.get('data') : null;
    return new Response(raw || '{}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  if (route === 'status' && method === 'GET') {
    const cfg = getEmailConfig(env);
    return json({
      password_set: !!env.ADMIN_PASSWORD,
      kv_bound: !!env.DMK_KV,
      email_configured: !!cfg.provider,
      email_provider: cfg.provider,
      order_email: cfg.toList.join(', '),
    });
  }

  if (method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403);
    if (!(request.headers.get('content-type') || '').includes('application/json')) return json({ error: 'bad_request' }, 400);
  }

  if (route === 'order' && method === 'POST') {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const tries = await rlGet('ord:' + ip);
    if (tries >= 5) return json({ error: 'rate_limited' }, 429);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
    if (!body || typeof body !== 'object') return json({ error: 'bad_json' }, 400);

    // Антиспам-ловушка (honeypot)
    if (String(body.website || '').trim()) {
      return json({ ok: true, id: makeOrderId(), mail_sent: false, saved: false });
    }

    const phone = String(body.phone || '').trim().slice(0, 32);
    if (phone.replace(/\D/g, '').length < 10) return json({ error: 'invalid_phone' }, 400);

    const name = String(body.name || '').trim().slice(0, 100);
    const email = String(body.email || '').trim().slice(0, 120);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'invalid_email' }, 400);

    const delivery = body.delivery === 'delivery' ? 'delivery' : 'pickup';
    const comment = String(body.comment || '').trim().slice(0, 500);
    if (body.consent !== true) return json({ error: 'consent_required' }, 400);

    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
      return json({ error: 'empty_cart' }, 400);
    }

    const catalogMap = new Map();
    if (env.DMK_KV) {
      try {
        const rawCat = await env.DMK_KV.get('data');
        const parsedCat = rawCat ? JSON.parse(rawCat) : null;
        if (parsedCat && Array.isArray(parsedCat.items)) {
          for (const p of parsedCat.items) {
            if (p && p.id) catalogMap.set(String(p.id), p);
          }
        }
      } catch {}
    }

    const items = [];
    let total = 0;
    let hasQuoteItems = false;

    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object') return json({ error: 'invalid_items' }, 400);
      const id = String(rawItem.id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
      const qtyRaw = Math.round(Number(rawItem.qty));
      if (!Number.isFinite(qtyRaw) || qtyRaw < 1) return json({ error: 'invalid_items' }, 400);
      const qty = Math.min(100000, qtyRaw);

      const catItem = id ? catalogMap.get(id) : null;
      let itemName, price, unit;
      if (catItem) {
        itemName = String(catItem.name || '').trim().slice(0, 200);
        const p = Number(catItem.price);
        price = p > 0 && p < 1e9 ? Math.round(p * 100) / 100 : null;
        unit = String(catItem.unit || '').trim().slice(0, 12) || 'шт.';
      } else {
        itemName = String(rawItem.name || '').trim().slice(0, 200);
        if (!itemName) return json({ error: 'invalid_items' }, 400);
        const p = Number(rawItem.price);
        price = p > 0 && p < 1e9 ? Math.round(p * 100) / 100 : null;
        unit = String(rawItem.unit || '').trim().slice(0, 12) || 'шт.';
      }

      const subtotal = price ? Math.round(price * qty * 100) / 100 : null;
      if (subtotal !== null) total += subtotal;
      else hasQuoteItems = true;

      items.push({ id: id || 'custom', name: itemName, qty, unit, price, subtotal });
    }

    if (!items.length) return json({ error: 'empty_cart' }, 400);

    await rlSet('ord:' + ip, tries + 1);

    const order = {
      id: makeOrderId(),
      created: new Date().toISOString(),
      name,
      phone,
      email,
      delivery,
      comment,
      consent: true,
      items,
      total: Math.round(total * 100) / 100,
      hasQuoteItems,
      status: 'new',
      mailSent: false,
      mailProvider: null,
      mailError: null,
    };

    const mail = await sendOrderEmail(env, order);
    order.mailSent = mail.sent;
    order.mailProvider = mail.provider;
    order.mailError = mail.error;

    let saved = false;
    if (env.DMK_KV) {
      try {
        const orders = await getOrders(env);
        orders.unshift(order);
        await saveOrders(env, orders);
        saved = true;
      } catch {}
    }

    if (!saved && !order.mailSent) {
      return json({ error: 'not_configured', detail: order.mailError || 'email_and_kv_unavailable' }, 503);
    }

    return json({ ok: true, id: order.id, total: order.total, mail_sent: order.mailSent, saved });
  }

  if (route === 'session' && method === 'GET') {
    return (await tokenOk(env, getCookie(request, 'dmk_s'))) ? json({ ok: true }) : json({ ok: false }, 401);
  }

  if (route === 'logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': setCookie('', 0) });
  }

  if (route === 'login' && method === 'POST') {
    if (!env.ADMIN_PASSWORD) return json({ error: 'not_configured' }, 503);
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const tries = await rlGet(ip);
    if (tries >= 8) return json({ error: 'rate_limited' }, 429);
    let body = {};
    try { body = await request.json(); } catch {}
    const ok = safeEqual(await sha256(String(body.password || '')), await sha256(env.ADMIN_PASSWORD));
    if (!ok) {
      await rlSet(ip, tries + 1);
      await new Promise((r) => setTimeout(r, 400));
      return json({ error: 'invalid' }, 401);
    }
    return json({ ok: true }, 200, { 'set-cookie': setCookie(await makeToken(env), SESSION_TTL) });
  }

  if (route === 'save' && method === 'POST') {
    if (!(await tokenOk(env, getCookie(request, 'dmk_s')))) return json({ error: 'unauthorized' }, 401);
    if (!env.DMK_KV) return json({ error: 'kv_not_bound' }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const data = clean(body);
    if (!data) return json({ error: 'invalid_data' }, 400);
    await env.DMK_KV.put('data', JSON.stringify(data));
    return json(data);
  }

  if (route === 'orders' && method === 'GET') {
    if (!(await tokenOk(env, getCookie(request, 'dmk_s')))) return json({ error: 'unauthorized' }, 401);
    const cfg = getEmailConfig(env);
    const orders = await getOrders(env);
    return json({
      orders,
      kv_bound: !!env.DMK_KV,
      email_configured: !!cfg.provider,
      email_provider: cfg.provider,
      order_email: cfg.toList.join(', '),
    });
  }

  if (route === 'orders/status' && method === 'POST') {
    if (!(await tokenOk(env, getCookie(request, 'dmk_s')))) return json({ error: 'unauthorized' }, 401);
    if (!env.DMK_KV) return json({ error: 'kv_not_bound' }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const id = String((body && body.id) || '').trim();
    const status = String((body && body.status) || '').trim();
    if (!id || !ORDER_STATUSES.includes(status)) return json({ error: 'invalid_data' }, 400);
    const orders = await getOrders(env);
    const idx = orders.findIndex((o) => o && o.id === id);
    if (idx === -1) return json({ error: 'not_found' }, 404);
    orders[idx].status = status;
    await saveOrders(env, orders);
    return json({ ok: true, order: orders[idx] });
  }

  if (route === 'orders/delete' && method === 'POST') {
    if (!(await tokenOk(env, getCookie(request, 'dmk_s')))) return json({ error: 'unauthorized' }, 401);
    if (!env.DMK_KV) return json({ error: 'kv_not_bound' }, 503);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
    const id = String((body && body.id) || '').trim();
    if (!id) return json({ error: 'invalid_data' }, 400);
    const orders = await getOrders(env);
    const next = orders.filter((o) => o && o.id !== id);
    if (next.length === orders.length) return json({ error: 'not_found' }, 404);
    await saveOrders(env, next);
    return json({ ok: true });
  }

  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await api(request, env, url); }
      catch (e) { return json({ error: 'server_error' }, 500); }
    }
    return env.ASSETS.fetch(request);
  },
};
