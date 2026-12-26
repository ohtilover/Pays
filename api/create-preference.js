// api/create-preference.js
// POST /api/create-preference
// Creates a MercadoPago checkout preference and returns the checkout URL
//
// WHY WE IGNORE THE PRICE THE BROWSER SENDS:
// Anything that comes from the browser can be edited by the customer
// (it takes 30 seconds with the browser's developer tools). So the browser
// only tells us WHICH products and HOW MANY. The price and name always come
// from our own catalog in the database. This is the golden rule of online
// payments: the server decides what things cost, never the client.

const KV_URL   = process.env.STORAGE_KV_REST_API_URL || process.env.KV_REST_API_URL;   // new database (STORAGE) first, old name as backup
const KV_TOKEN = process.env.STORAGE_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;

// Most units of one product a single order can have
const MAX_QTY_PER_ITEM = 20;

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

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });

    const { items, date } = req.body || {};

    if (!Array.isArray(items) || !items.length) {
        return res.status(400).json({ ok: false, error: 'Tu carrito está vacío.' });
    }

    const MP_TOKEN = process.env.MP_ACCESS_TOKEN;
    if (!MP_TOKEN) {
        return res.status(500).json({ ok: false, error: 'Payment not configured' });
    }

    try {
        // ── 1. Load our own catalog (the only source of prices) ───────────
        const raw = await kv('GET', 'products:catalog');
        const catalog = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
        if (!Array.isArray(catalog) || !catalog.length) {
            return res.status(503).json({ ok: false, error: 'El menú no está disponible ahora. Intenta más tarde o pide por WhatsApp.' });
        }
        const byId = new Map(catalog.map(p => [p.id, p]));

        // ── 2. Check every item: known product, active, sane quantity ─────
        // Merge duplicates so "2 + 3 of the same pay" counts as 5.
        const qtyById = new Map();
        for (const item of items) {
            const product = byId.get(item?.id);
            if (!product || product.active === false) {
                return res.status(400).json({ ok: false, error: 'Uno de los productos ya no está disponible. Recarga la página e intenta de nuevo.' });
            }
            const qty = Number(item.qty);
            if (!Number.isInteger(qty) || qty < 1) {
                return res.status(400).json({ ok: false, error: 'Cantidad no válida.' });
            }
            qtyById.set(product.id, (qtyById.get(product.id) || 0) + qty);
        }

        for (const [id, qty] of qtyById) {
            if (qty > MAX_QTY_PER_ITEM) {
                return res.status(400).json({ ok: false, error: `Máximo ${MAX_QTY_PER_ITEM} piezas de ${byId.get(id).name} por pedido. Para pedidos grandes escríbenos por WhatsApp.` });
            }
        }

        // ── 3. Stock check: don't sell what isn't there ──────────────────
        // stock:current:{id} missing  = no daily limit set = unlimited
        // stock:current:{id} = number = that many left today
        const ids = [...qtyById.keys()];
        const stockVals = await Promise.all(ids.map(id => kv('GET', `stock:current:${id}`)));
        for (let i = 0; i < ids.length; i++) {
            if (stockVals[i] === null || stockVals[i] === undefined) continue;
            const left = parseInt(stockVals[i], 10);
            if (!isNaN(left) && left < qtyById.get(ids[i])) {
                const name = byId.get(ids[i]).name;
                const msg = left > 0
                    ? `Solo quedan ${left} de ${name} hoy. Ajusta tu carrito.`
                    : `${name} está agotado hoy.`;
                return res.status(409).json({ ok: false, error: msg });
            }
        }

        // ── 4. Build the MercadoPago items from OUR prices ───────────────
        const lines = ids.map(id => {
            const p = byId.get(id);
            return { id, name: p.name, price: Number(p.price), qty: qtyById.get(id) };
        });

        if (lines.some(l => !(l.price > 0))) {
            return res.status(500).json({ ok: false, error: 'Precio no configurado para un producto.' });
        }

        const mpItems = lines.map(l => ({
            id:          l.id,
            title:       l.name,
            quantity:    l.qty,
            unit_price:  l.price,
            currency_id: 'MXN',
        }));

        const total        = lines.reduce((sum, l) => sum + l.price * l.qty, 0);
        const orderSummary = lines.map(l => `${l.name} x${l.qty}`).join(', ');
        const safeDate     = typeof date === 'string' ? date.slice(0, 80) : '';
        const dateNote     = safeDate ? ` | Fecha: ${safeDate}` : '';

        const preference = {
            items: mpItems,
            back_urls: {
                success: `https://pays-hazel.vercel.app/success.html`,
                failure: `https://pays-hazel.vercel.app/`,
                pending: `https://pays-hazel.vercel.app/`,
            },
            auto_return: 'approved',
            statement_descriptor: 'El hada de los pays',
            external_reference: `pedido-${Date.now()}`,
            metadata: {
                order_summary: orderSummary + dateNote,
                order_date:    safeDate || 'No especificada',
                total_mxn:     total,
                // Backup copy of what was bought, used by the webhook
                // if MercadoPago leaves out the item ids
                items:         lines.map(l => ({ id: l.id, qty: l.qty })),
            },
            notification_url: `https://pays-hazel.vercel.app/api/webhook`,
            payment_methods: {
                excluded_payment_types: [],
                installments: 1,
            },
        };

        const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
            method:  'POST',
            headers: {
                'Content-Type':  'application/json',
                'Authorization': `Bearer ${MP_TOKEN}`,
            },
            body: JSON.stringify(preference),
        });

        const data = await mpRes.json();

        if (!mpRes.ok) {
            console.error('MercadoPago error:', data);
            return res.status(500).json({ ok: false, error: data.message || 'MP error' });
        }

        return res.status(200).json({
            ok:           true,
            checkoutUrl:  data.init_point,
            preferenceId: data.id,
            total,
        });

    } catch (err) {
        console.error('create-preference error:', err);
        return res.status(500).json({ ok: false, error: err.message });
    }
}
