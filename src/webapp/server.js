require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const crypto = require('crypto');
const database = require('../database/connection');
const userService = require('../services/userService');
const taskService = require('../services/taskService');

const app = express();
// Render üçün port ayarı
const PORT = process.env.PORT || process.env.WEBAPP_PORT || 3001;

// Trust proxy for ngrok / Render
app.set('trust proxy', 1);

// Security middleware
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com", "https:"],
            styleSrcElem: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdnjs.cloudflare.com", "https:"],
            fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com", "data:", "https:"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https:", "http:"],
            scriptSrcElem: ["'self'", "'unsafe-inline'", "https:", "http:"],
            connectSrc: ["'self'", "https:", "wss:"],
            imgSrc: ["'self'", "data:", "https:"],
            frameSrc: ["'self'", "https:"]
        }
    }
}));

// Rate limiting
const rateLimitDisabled = String(process.env.RATE_LIMIT_DISABLED || '').toLowerCase() === 'true';
const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 1000,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
        const xf = req.headers['x-forwarded-for'];
        if (typeof xf === 'string' && xf.length > 0) return xf.split(',')[0].trim();
        if (Array.isArray(xf) && xf.length > 0) return String(xf[0]).trim();
        return req.ip;
    }
});
if (!rateLimitDisabled) {
    app.use('/api', limiter);
}

// CORS
app.use(cors({
    origin: process.env.NODE_ENV === 'production' ? false : true,
    credentials: true
}));

// Body parsing
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Static files
app.use(express.static(path.join(__dirname, 'static')));

// Inject SDK snippet into layout.html if configured
app.get('/layout-with-sdk', async (req, res) => {
    try {
        const sdk = await getConfig(req.db, 'adsSdkSnippet', '');
        const fs = require('fs');
        const base = fs.readFileSync(path.join(__dirname, 'static', 'layout.html'), 'utf8');
        if (!sdk) return res.type('html').send(base);
        const injected = base.replace('</body>', `${sdk}\n</body>`);
        return res.type('html').send(injected);
    } catch (e) {
        return res.sendFile(path.join(__dirname, 'static', 'layout.html'));
    }
});

// Database connection Middleware
app.use(async (req, res, next) => {
    if (!database.isConnected) {
        await database.connect();
    }
    req.db = database;
    if (!global.__schemaUpgradedOnce) {
        global.__schemaUpgradedOnce = true;
        try {
            await req.db.run(`ALTER TABLE claims_history ADD COLUMN source TEXT DEFAULT 'daily'`);
        } catch (_) { }
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN fee_points INTEGER DEFAULT 0`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN receivable_points INTEGER DEFAULT NULL`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN receivable_currency_amount REAL DEFAULT 0`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN provider TEXT`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN provider_order_id TEXT`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN provider_trade_no TEXT`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN provider_result TEXT`); } catch (_) {}
        try { await req.db.run(`ALTER TABLE withdrawals ADD COLUMN callback_received INTEGER DEFAULT 0`); } catch (_) {}
    }
    next();
});

// Config helpers
async function ensureConfigTable(db){
    const isPg = !!db.isPostgres;
    const sql = isPg
        ? `CREATE TABLE IF NOT EXISTS admin_config (
                id SERIAL PRIMARY KEY,
                config_key TEXT UNIQUE NOT NULL,
                config_value TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
           )`
        : `CREATE TABLE IF NOT EXISTS admin_config (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                config_key TEXT UNIQUE NOT NULL,
                config_value TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
           )`;
    await db.run(sql);
}

async function setConfig(db, entries){
    await ensureConfigTable(db);
    const isPg = !!db.isPostgres;
    if (isPg) {
        const stmt = `INSERT INTO admin_config (config_key, config_value) VALUES (?, ?) 
                      ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = CURRENT_TIMESTAMP`;
        for (const [k,v] of Object.entries(entries)){
            await db.run(stmt, [k, String(v)]);
        }
    } else {
        const stmt = `INSERT INTO admin_config (config_key, config_value) VALUES (?, ?) 
                      ON CONFLICT(config_key) DO UPDATE SET config_value=excluded.config_value, updated_at=datetime('now')`;
        for (const [k,v] of Object.entries(entries)){
            await db.run(stmt, [k, String(v)]);
        }
    }
}

async function getConfig(db, key, fallback){
    await ensureConfigTable(db);
    const row = await db.get(`SELECT config_value FROM admin_config WHERE config_key = ?`, [key]);
    return row && row.config_value != null ? row.config_value : fallback;
}

async function getIntConfig(db, key, fallback){
    const val = await getConfig(db, key, fallback);
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? n : fallback;
}

// Monetag helpers and config
async function getMonetagConfig(db){
    return {
        hourlyLimit: await getIntConfig(db, 'adsHourlyLimit', 20),
        dailyLimit: await getIntConfig(db, 'adsDailyLimit', 60),
        fixedRewardPoints: await getIntConfig(db, 'adsFixedRewardPoints', 0),
        sdkSnippet: await getConfig(db, 'adsSdkSnippet', ''),
        zoneId: await getConfig(db, 'adsZoneId', ''),
        appId: await getConfig(db, 'adsAppId', '')
    };
}

async function ensureAdsTables(db){
    const isPg = !!db.isPostgres;
    try {
        if (isPg) {
            await db.run(`CREATE TABLE IF NOT EXISTS ads_clicks (
                id SERIAL PRIMARY KEY,
                telegram_id BIGINT NOT NULL,
                provider TEXT NOT NULL,
                click_id TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )`);
            try { await db.run(`ALTER TABLE ads_clicks ALTER COLUMN telegram_id TYPE BIGINT USING telegram_id::bigint`); } catch (_) {}
        } else {
            await db.run(`CREATE TABLE IF NOT EXISTS ads_clicks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                telegram_id INTEGER NOT NULL,
                provider TEXT NOT NULL,
                click_id TEXT NOT NULL,
                created_at DATETIME DEFAULT (datetime('now'))
            )`);
        }
    } catch (e) { }
    try {
        if (isPg) {
            await db.run(`CREATE TABLE IF NOT EXISTS ads_earnings (
                id SERIAL PRIMARY KEY,
                telegram_id BIGINT NOT NULL,
                provider TEXT NOT NULL,
                provider_txid TEXT,
                click_id TEXT,
                points_earned INTEGER NOT NULL,
                revenue_amount REAL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT unique_provider_tx UNIQUE(provider, provider_txid)
            )`);
            try { await db.run(`ALTER TABLE ads_earnings ALTER COLUMN telegram_id TYPE BIGINT USING telegram_id::bigint`); } catch (_) {}
        } else {
            await db.run(`CREATE TABLE IF NOT EXISTS ads_earnings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                telegram_id INTEGER NOT NULL,
                provider TEXT NOT NULL,
                provider_txid TEXT,
                click_id TEXT,
                points_earned INTEGER NOT NULL,
                revenue_amount REAL,
                created_at DATETIME DEFAULT (datetime('now')),
                UNIQUE(provider, provider_txid)
            )`);
        }
    } catch (e) { }
}

// Paystack helpers and config
function getPaystackBankCode(localBankName){
    const name = String(localBankName || '').toLowerCase();
    const map = {
        'kuda': '50211',
        'kuda microfinance bank': '50211',
        'moniepoint': '50515',
        'moniepoint microfinance bank': '50515',
        'access bank': '044',
        'gtbank': '058',
        'gtb': '058',
        'guaranty trust': '058',
        'guaranty trust bank': '058',
        'first bank': '011',
        'first bank of nigeria': '011',
        'zenith bank': '057',
        'uba': '033',
        'united bank for africa': '033',
        'wema bank': '035',
        'fidelity bank': '070',
        'keystone bank': '082',
        'providus bank': '101',
        'stanbic ibtc bank': '221',
        'sterling bank': '232',
        'polaris bank': '076',
        'union bank of nigeria': '032',
    };
    return map[name] || null;
}

function normalizeBankName(s){
    const raw = String(s || '').toLowerCase().trim();
    const cleaned = raw
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\b(bank|microfinance|mfb|limited|ltd|plc)\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.includes('guaranty') && cleaned.includes('trust')) return 'guaranty trust';
    if (cleaned === 'gt' || cleaned === 'gtb' || cleaned === 'gt bank') return 'guaranty trust';
    return cleaned;
}

async function fetchPaystackBanks(secret){
    try {
        const resp = await fetch('https://api.paystack.co/bank?currency=NGN', {
            headers: { Authorization: `Bearer ${secret}` }
        }).then(r => r.json());
        if (!resp || resp.status !== true || !Array.isArray(resp.data)) return [];
        return resp.data.map(b => ({ name: b.name, code: b.code }));
    } catch (_) { return []; }
}

async function getCachedPaystackBanks(db, secret){
    try {
        const json = await getConfig(db, 'paystackBanksJson', '');
        const tsStr = await getConfig(db, 'paystackBanksUpdatedAt', '0');
        const ts = parseInt(tsStr, 10) || 0;
        const maxAgeMs = 1000 * 60 * 60 * 24 * 3;
        if (json && Date.now() - ts < maxAgeMs) {
            try { return JSON.parse(json); } catch (_) {}
        }
        const fresh = await fetchPaystackBanks(secret);
        if (fresh.length > 0) {
            await setConfig(db, { paystackBanksJson: JSON.stringify(fresh), paystackBanksUpdatedAt: String(Date.now()) });
            return fresh;
        }
        if (json) { try { return JSON.parse(json); } catch (_) { return []; } }
        return [];
    } catch (_) { return []; }
}

async function resolvePaystackBankCode(db, secret, localBankName){
    const direct = getPaystackBankCode(localBankName);
    if (direct) return direct;

    const list = await getCachedPaystackBanks(db, secret);
    if (!list || list.length === 0) return null;

    const input = String(localBankName || '');
    const inputNorm = normalizeBankName(input);

    const exact = list.find(b => String(b.name || '').toLowerCase().trim() === input.toLowerCase().trim());
    if (exact) return String(exact.code);

    const exactNorm = list.find(b => normalizeBankName(b.name) === inputNorm);
    if (exactNorm) return String(exactNorm.code);

    const incl = list.find(b => {
        const bn = normalizeBankName(b.name);
        return bn.includes(inputNorm) || inputNorm.includes(bn);
    });
    if (incl) return String(incl.code);

    return null;
}

async function getPaystackConfig(db){
    return {
        enabled: (await getConfig(db, 'paystackAuto', 'false')) === 'true',
        secret: await getConfig(db, 'paystackSecret', '')
    };
}

// Admin auth helpers
function getAdminId(req) {
    try {
        const hdr = req.headers['x-admin-id'];
        const b = req.body || {};
        const q = req.query || {};
        const val = hdr || b.user_id || q.user_id || '';
        return String(val).trim();
    } catch (_) { return ''; }
}

function isAdmin(req) {
    return getAdminId(req) === String(process.env.ADMIN_USER_ID || '');
}

async function getRequiredChats(db) {
    const requiredChannelId = await getConfig(db, 'requiredChannelId', null);
    const requiredChannel = await getConfig(db, 'requiredChannel', null);
    const requiredGroupId = await getConfig(db, 'requiredGroupId', null);
    const requiredGroup = await getConfig(db, 'requiredGroup', null);
    const channelIdentifier = requiredChannelId || requiredChannel || null;
    const groupIdentifier = requiredGroupId || requiredGroup || null;
    return { channelIdentifier, groupIdentifier };
}

async function finalizeDueSocialClaims(db, userId){
    const dueClaims = await db.all(`
        SELECT * FROM user_social_claims 
        WHERE user_id = ? AND status = 'pending' AND datetime('now') >= available_at
    `, [userId]);
    if (!dueClaims || dueClaims.length === 0) return;
    for (const claim of dueClaims) {
        await db.transaction(async (tx) => {
            await tx.run(`
                UPDATE users 
                SET points = points + ?, total_points_earned = total_points_earned + ?, updated_at = datetime('now')
                WHERE id = ?
            `, [claim.points_earned, claim.points_earned, userId]);
            await tx.run(`
                UPDATE user_social_claims SET status = 'completed', completed_at = datetime('now')
                WHERE id = ? AND status = 'pending'
            `, [claim.id]);
            const userRow = await tx.get('SELECT telegram_id FROM users WHERE id = ?', [userId]);
            if (userRow && userRow.telegram_id) {
                await tx.run(`INSERT INTO claims_history (telegram_id, points_earned, claimed_at) VALUES (?, ?, datetime('now'))`, [userRow.telegram_id, claim.points_earned]);
            }
            try { await userService.updateDailyLimit(tx, userId, claim.points_earned); } catch(_) {}
        });
    }
}

// API Routes
app.get('/api/user/:telegramId', async (req, res) => {
    try {
        const { telegramId } = req.params;
        let user = await userService.getUserByTelegramId(req.db, parseInt(telegramId));
        if (!user) {
            try {
                await userService.getOrCreateUser(req.db, {
                    telegram_id: parseInt(telegramId),
                    username: null,
                    first_name: null,
                    last_name: null
                });
                user = await userService.getUserByTelegramId(req.db, parseInt(telegramId));
            } catch (e) { }
        }
        
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }

        const stats = await userService.getUserStats(req.db, user.id);
        const taskStats = await taskService.getTaskStatistics(req.db, user.id);
        
        res.json({
            id: user.id,
            telegram_id: user.telegram_id,
            username: user.username,
            first_name: user.first_name,
            last_name: user.last_name,
            points: user.points,
            total_points_earned: user.total_points_earned,
            tasks_completed: user.tasks_completed,
            friends_invited: user.friends_invited,
            created_at: user.created_at,
            stats,
            taskStats
        });
    } catch (error) {
        console.error('Error getting user data:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.get('/api/_debug/db', async (req, res) => {
    try {
        if (!isAdmin(req)) return res.status(403).json({ error: 'Access denied' });
        const info = { sqlitePath: (req.db && req.db.dbPath) || null };
        const tables = ['users','channels','groups','user_channel_joins','user_group_joins','claims_history','withdrawals','bank_details','admin_config','broadcast_jobs','broadcast_results','social_tasks','user_social_claims'];
        const counts = {};
        for (const t of tables) {
            try {
                const row = await req.db.get(`SELECT COUNT(*) AS c FROM ${t}`);
                counts[t] = row ? row.c : 0;
            } catch (_) { counts[t] = null; }
        }
        res.json({ ok: true, ...info, counts });
    } catch (e) {
        res.status(500).json({ error: 'debug failed' });
    }
});

app.post('/api/user/sync', async (req, res) => {
    try {
        const b = req.body || {};
        const telegramId = parseInt(b.telegramId);
        if (!Number.isFinite(telegramId)) return res.status(400).json({ error: 'Invalid telegramId' });
        const username = b.username || null;
        const firstName = b.first_name || null;
        const lastName = b.last_name || null;

        let user = await userService.getUserByTelegramId(req.db, telegramId);
        if (!user) {
            await userService.getOrCreateUser(req.db, {
                telegram_id: telegramId,
                username,
                first_name: firstName,
                last_name: lastName
            });
        } else {
            await req.db.run(
                `UPDATE users SET username = ?, first_name = ?, last_name = ?, updated_at = datetime('now') WHERE telegram_id = ?`,
                [username, firstName, lastName, telegramId]
            );
        }
        user = await userService.getUserByTelegramId(req.db, telegramId);
        return res.json({ success: true, user });
    } catch (e) {
        console.error('Error syncing user profile:', e);
        return res.status(500).json({ error: 'Internal server error' });
    }
});

// ... (Digər API route-larınız bura gəlir) ...

// ==========================================
// RENDER ÜÇÜN HEALTH CHECK VƏ SERVERİN BAŞLADILMASI
// ==========================================

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server ${PORT} portunda uğurla işə düşdü`);
});
