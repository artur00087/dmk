// Cloudflare Worker: API для админ-панели ДМК (адреса /api/*). Остальное отдаёт папка со статикой (ASSETS).
// Нужны: секрет ADMIN_PASSWORD и KV-привязка DMK_KV (создаётся автоматически при деплое).
// Нужны: секрет ADMIN_PASSWORD и привязка KV-хранилища с именем DMK_KV (см. README).
const CATS = ['arm', 'pipe', 'sheet', 'angle', 'channel', 'flat', 'mesh'];
const STOCK = ['', 'in', 'order', 'out'];
const SESSION_TTL = 12 * 3600; // секунд
const enc = new TextEncoder();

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
    items.push({
      id,
      cat: CATS.includes(p.cat) ? p.cat : 'arm',
      name,
      desc: String(p.desc || '').trim().slice(0, 500),
      price: price > 0 && price < 1e9 ? Math.round(price * 100) / 100 : null,
      unit: String(p.unit || '').trim().slice(0, 12) || 'шт.',
      stock: STOCK.includes(p.stock) ? p.stock : '',
    });
  }
  const n = d.notice || {};
  const text = String(n.text || '').trim().slice(0, 300);
  return { saved: true, notice: { on: !!n.on && !!text, text }, items, updated: new Date().toISOString() };
}

async function api(request, env, url) {
  const route = url.pathname.replace(/^\/api\//, '').replace(/\/$/, '');
  const method = request.method;

  if (route === 'data' && method === 'GET') {
    const raw = env.DMK_KV ? await env.DMK_KV.get('data') : null;
    return new Response(raw || '{}', { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }

  // Диагностика настройки: показывает только «да/нет», без значений.
  if (route === 'status' && method === 'GET') {
    return json({ password_set: !!env.ADMIN_PASSWORD, kv_bound: !!env.DMK_KV });
  }

  if (method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403);
    if (!(request.headers.get('content-type') || '').includes('application/json')) return json({ error: 'bad_request' }, 400);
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
