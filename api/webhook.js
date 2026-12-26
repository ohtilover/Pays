// api/webhook.js
// Receives payment notifications from MercadoPago
// 1. Saves the order to KV for the dashboard
// 2. Subtracts purchased quantities from live stock counts
//
// THREE RULES THIS FILE FOLLOWS (and why):
//
// a) If something fails, answer with an error (500), not "OK" (200).
//    MercadoPago only retries a notification when we say it failed.
//    Saying "OK" after a failure means the paid order is lost forever.
//
// b) Be safe to run twice ("idempotent").
//    MercadoPago often sends the same notification more than once, and
//    retries after errors. So every step checks "did I already do this
//    for this payment?" before doing it. Saving the order uses SET ... NX
//    ("only set if it doesn't exist yet"), and each stock subtraction
//    first claims a marker key with NX. A second copy finds the markers
//    and does nothing, so stock never drops twice and an order the bakery
//    already marked "listo" never jumps back to "pendiente".
//
// c) Only subtract stock for products that HAVE a daily limit.
//    No stock:current key means "unlimited". Subtracting from a missing
//    key would create -1, get clamped to 0, and wrongly show "Agotado".
//
// Optional: if the MP_WEBHOOK_SECRET env var is set (the "secret signature"
// from MercadoPago > Your integrations > Webhooks), we also check the
// x-signature header so only MercadoPago can call this.

import crypto from 'crypto';

const KV_URL            = process.env.STORAGE_KV_REST_API_URL || process.env.KV_REST_API_URL;   // new database (STORAGE) first, old name as backup
const KV_TOKEN          = process.env.STORAGE_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;
const MP_TOKEN          = process.env.MP_ACCESS_TOKEN;
const MP_WEBHOOK_SECRET = process.env.MP_WEBHOOK_SECRET;

// How long to remember that a payment's stock was already subtracted
const MARKER_TTL_SECONDS = 60 * 60 * 24 * 60; // 60 days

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

// MercadoPago signature check.
// Header looks like: x-signature: ts=1704908010,v1=618c8534...
// We rebuild "id:{data.id};request-id:{x-request-id};ts:{ts};" and
// HMAC-SHA256 it with the secret. It must match v1.
function signatureIsValid(req, dataId) {
    const header = req.headers['x-signature'] || '';
    const parts  = Object.fromEntries(
        header.split(',').map(p => p.trim().split('=')).filter(p => p.length === 2)
    );
    if (!parts.ts || !parts.v1) return false;

    const requestId = req.headers['x-request-id'];
    let manifest = '';
    if (dataId)    manifest += `id:${String(dataId).toLowerCase()};`;
    if (requestId) manifest += `request-id:${requestId};`;
    manifest += `ts:${parts.ts};`;

    const expected = crypto.createHmac('sha256', MP_WEBHOOK_SECRET).update(manifest).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(parts.v1);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Work out which products and how many were bought.
// Prefer the item ids MercadoPago sends back; fall back to the copy we put
// in metadata; last resort, match by product name against the catalog.
async function getBoughtItems(payment) {
    const mpItems = payment.additional_info?.items || [];
    let catalog = null;

    const result = [];
    for (const item of mpItems) {
        let id = item.id;
        if (!id) {
            if (!catalog) {
                const raw = await kv('GET', 'products:catalog');
                catalog = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
            }
            id = catalog.find(p => p.name === item.title)?.id;
        }
        if (!id) continue; // unknown product (e.g. a test product)
        result.push({ id, qty: parseInt(item.quantity, 10) || 1 });
    }

    if (!result.length && Array.isArray(payment.metadata?.items)) {
        for (const item of payment.metadata.items) {
            if (item?.id) result.push({ id: item.id, qty: parseInt(item.qty, 10) || 1 });
        }
    }
    return result;
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(200).end();

    const body      = req.body || {};
    const type      = body.type || req.query?.type;
    const paymentId = body.data?.id || req.query?.['data.id'];

    // Not a payment notification: nothing to do
    if (type !== 'payment' || !paymentId) return res.status(200).end();

    if (MP_WEBHOOK_SECRET) {
        const dataIdForSig = req.query?.['data.id'] || paymentId;
        if (!signatureIsValid(req, dataIdForSig)) {
            console.warn('[WEBHOOK] Bad signature, ignored');
            return res.status(401).end();
        }
    }

    try {
        // Fetch full payment details from MercadoPago (never trust the
        // notification body itself: it only tells us WHICH payment changed)
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
            headers: { 'Authorization': `Bearer ${MP_TOKEN}` },
        });
        if (!mpRes.ok) throw new Error(`MercadoPago payment lookup failed: ${mpRes.status}`);
        const payment = await mpRes.json();

        if (payment.status !== 'approved') return res.status(200).end();

        // ── 1. Save order to KV, only if it isn't saved yet ───────────────
        // NX = "only if it doesn't exist". A duplicate notification won't
        // overwrite the order or reset its status_label.
        const order = {
            paymentId:    payment.id,
            status:       'approved',
            status_label: 'pendiente',
            total:        payment.transaction_amount,
            summary:      payment.metadata?.order_summary || '',
            date:         payment.metadata?.order_date || '',
            paidAt:       payment.date_approved,
            payerEmail:   payment.payer?.email || '',
        };
        await kv('SET', `orders:${payment.id}`, JSON.stringify(order), 'NX');

        // ── 2. Subtract stock, once per payment per product ───────────────
        const items = await getBoughtItems(payment);

        for (const { id: productId, qty } of items) {
            const marker = `webhook:stock:${payment.id}:${productId}`;
            const claimed = await kv('SET', marker, '1', 'NX', 'EX', MARKER_TTL_SECONDS);
            if (claimed !== 'OK') continue; // already subtracted for this payment

            try {
                const hasLimit = await kv('EXISTS', `stock:current:${productId}`);
                if (!hasLimit) continue; // unlimited product: nothing to subtract

                // DECRBY subtracts qty from current stock atomically
                let newStock = await kv('DECRBY', `stock:current:${productId}`, qty);

                // Never go below 0
                if (newStock < 0) {
                    await kv('SET', `stock:current:${productId}`, '0');
                    newStock = 0;
                }
                console.log(`[WEBHOOK] ${productId}: stock now ${newStock}`);
            } catch (err) {
                // Let the retry try this product again
                await kv('DEL', marker).catch(() => {});
                throw err;
            }
        }

        return res.status(200).end();

    } catch (err) {
        console.error('Webhook error:', err);
        // 500 tells MercadoPago to retry later. Safe, because the steps
        // above skip whatever was already done.
        return res.status(500).json({ ok: false, error: err.message });
    }
}
