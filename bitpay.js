/**
 * BitPay for FaxStore - by Weblutions
 *
 * Customers pay in crypto on BitPay's invoice page, and the store is paid out in its own currency. Orders complete once
 * BitPay marks the invoice confirmed or complete. BitPay doesn't sign its webhooks, so each one is only a prompt to
 * look the invoice up again. Settings are in apps/configs/bitpay.json.
 */
const { log } = require('../src/utils/log');

const VERSION = '1.0.0';
const APP_ID = 'bitpay';
const DEFAULTS = {token: '', test: true, label: 'Pay with crypto'};

module.exports = async function(app, connection, bot, faxstore) {
    if(!faxstore.payments?.register) return log(`@BOLD@RED[BITPAY]: @RESETBitPay needs FaxStore 3.4.0 or newer. Update FaxStore to use it.`);
    const {getUserInfo, hasPermission, createAuditLog, config} = faxstore.core;
    const db = (sql, params = []) => connection.promise().query(sql, params).then(r => r[0]);
    const site = async () => (await db('SELECT * FROM sitesettings WHERE id = 1'))[0] || {};
    const domain = String(config.siteInformation.domain || '').replace(/\/+$/, '');
    const cfg = faxstore.apps.config(APP_ID, DEFAULTS);

    async function bitpay(path, body) {
        const res = await fetch(`https://${cfg.get().test ? 'test.' : ''}bitpay.com${path}`, {method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: {'Content-Type': 'application/json', 'X-Accept-Version': '2.0.0'}});
        const json = await res.json().catch(() => ({}));
        if(!res.ok || !json.data) throw new Error(`BitPay ${res.status}: ${json.error || 'request failed'}`);
        return json.data;
    }
    const invoice = id => bitpay(`/invoices/${encodeURIComponent(id)}?token=${encodeURIComponent(cfg.get().token)}`);

    function outcome(inv) {
        if(['confirmed', 'complete'].includes(inv.status)) return {status: 'paid', id: inv.id, processorFee: '0.00', email: inv.buyerProvidedEmail || inv.buyer?.email || null, name: inv.buyer?.name || null};
        if(inv.status === 'paid') return {status: 'pending', message: "Thanks! Your order will be ready once your crypto payment is confirmed on the network. This usually takes less than an hour."};
        return {status: 'failed', message: inv.status === 'new' ? "Payment not completed. If you've paid, your order will be ready once BitPay confirms it." : `This BitPay invoice is ${inv.status}.`};
    }

    faxstore.payments.register(APP_ID, {
        name: 'BitPay', label: cfg.get().label, icon: 'fa-solid fa-bitcoin-sign', minimum: 1,
        enabled: () => !!cfg.get().token,
        async create(checkout) {
            const inv = await bitpay('/invoices', {
                token: cfg.get().token, price: checkout.total, currency: checkout.currency, orderId: checkout.id,
                itemDesc: checkout.items.map(i => i.name).join(', ').slice(0, 100),
                redirectURL: checkout.returnUrl, closeURL: checkout.cancelUrl,
                // BitPay only sends webhooks to https addresses
                notificationURL: domain.startsWith('https://') ? `${domain}/webhooks/bitpay` : undefined,
                buyer: checkout.user.email ? {email: checkout.user.email} : undefined
            });
            return {url: inv.url, reference: inv.id};
        },
        verify: async checkout => outcome(await invoice(checkout.reference))
    });

    app.post('/webhooks/bitpay', async (req, res) => {
        const id = String(req.body?.data?.id || req.body?.id || '');
        const checkout = id ? await faxstore.payments.find({gateway: APP_ID, reference: id}) : null;
        if(checkout && checkout.status !== 'complete') {
            const result = outcome(await invoice(id));
            if(result.status === 'paid') await faxstore.payments.complete(checkout.id, result);
        }
        res.status(200).end();
    });

    async function owner(req, res) {
        if(!req.isAuthenticated()) return void res.redirect('/login');
        const user = await getUserInfo(req, res);
        if(hasPermission(user, 'OWNER')) return user;
        res.render('utils/403', {userInfo: user, siteInfo: await site()});
    }

    app.get('/staff/bitpay', async (req, res) => {
        const user = await owner(req, res);
        if(!user) return;
        const [month] = await db('SELECT COUNT(*) AS count, COALESCE(SUM(total), 0) AS total FROM payments WHERE method = ? AND createdAt >= ?', ['via BitPay', String(Date.now() - 30 * 86400000)]);
        res.render('apps/bitpay-settings', {user, settings: await site(), bitpay: {month, config: cfg.get(), saved: !!cfg.get().token, https: domain.startsWith('https://')}});
    });

    app.post('/backend/bitpay/settings', async (req, res) => {
        if(!await owner(req, res)) return;
        const b = req.body || {}, c = cfg.get();
        cfg.update({token: String(b.token || '').trim().slice(0, 200) || c.token, test: b.mode !== 'live', label: String(b.label || '').trim().slice(0, 60) || DEFAULTS.label});
        faxstore.payments.get(APP_ID).label = cfg.get().label;
        createAuditLog(req.user.id, 'BitPay Settings', 'updated the BitPay settings.');
        res.redirect(`/staff/bitpay?n=${encodeURIComponent('BitPay settings saved.')}`);
    });

    faxstore.apps.register({
        id: APP_ID, name: 'BitPay', version: VERSION, author: 'Weblutions', icon: 'fa-solid fa-bitcoin-sign', url: 'https://docs.weblutions.com',
        description: 'Take crypto payments through BitPay and get paid out in your own currency.',
        staffPage: {name: 'BitPay', link: '/staff/bitpay', icon: 'fa-solid fa-bitcoin-sign', id: APP_ID}
    }, __filename);
};
