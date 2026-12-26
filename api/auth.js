// api/auth.js
// POST /api/auth  → verifies password, returns role
//
// WHY A SEPARATE AUTH ENDPOINT?
// The login screen needs to know the role BEFORE showing the admin panel.
// This endpoint takes a password and returns { role: 'admin' | 'employee' }
// The frontend stores the role in memory and uses it to show/hide tabs.
//
// This is a simplified version of how real auth works:
// In production apps, this would return a signed JWT token instead of
// just a role string. But for our use case, storing the role in memory
// after a successful login is clean and sufficient.

//
// RATE LIMITING:
// Without a limit, someone can try thousands of passwords per minute.
// We count wrong guesses per IP address in Redis (INCR) and let the counter
// expire after 15 minutes (EXPIRE). After 10 wrong guesses, that IP gets
// "too many attempts" until the window ends. If Redis is down, login still
// works (the limit is skipped) so the owner is never locked out by an outage.

const ADMIN_SECRET    = process.env.admin_secret;
const EMPLOYEE_SECRET = process.env.EMPLOYEE_SECRET;
const KV_URL          = process.env.STORAGE_KV_REST_API_URL || process.env.KV_REST_API_URL;   // new database (STORAGE) first, old name as backup
const KV_TOKEN        = process.env.STORAGE_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;

const MAX_FAILS      = 10;
const WINDOW_SECONDS = 15 * 60;

async function kv(command, ...args) {
    const res = await fetch(KV_URL, {
        method:  'POST',
        headers: { 'Authorization': `Bearer ${KV_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([command, ...args]),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    return data.result;
}

function clientIp(req) {
    const fwd = req.headers['x-forwarded-for'] || '';
    return fwd.split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin',  '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST')   return res.status(405).end();

    const token   = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const failKey = `auth:fail:${clientIp(req)}`;

    try {
        const fails = parseInt(await kv('GET', failKey), 10) || 0;
        if (fails >= MAX_FAILS) {
            return res.status(429).json({ ok: false, error: 'Demasiados intentos. Espera 15 minutos.' });
        }
    } catch (e) { /* Redis down: skip the limit */ }

    if (token && token === ADMIN_SECRET)    return res.status(200).json({ ok: true, role: 'admin' });
    if (token && token === EMPLOYEE_SECRET) return res.status(200).json({ ok: true, role: 'employee' });

    try {
        const n = await kv('INCR', failKey);
        if (n === 1) await kv('EXPIRE', failKey, WINDOW_SECONDS);
    } catch (e) { /* Redis down: skip the limit */ }

    return res.status(401).json({ ok: false, error: 'Contraseña incorrecta' });
}
