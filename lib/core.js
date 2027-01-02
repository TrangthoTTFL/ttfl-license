const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const nodemailer = require('nodemailer');

const DB_NAME = process.env.MONGODB_DB || 'TTFL_V2';
const ZALO_PHONE = '0337243393';
const envTrial = Number(process.env.TRIAL_DAYS);
const TRIAL_DAYS = (process.env.TRIAL_DAYS !== undefined && process.env.TRIAL_DAYS !== '' && Number.isFinite(envTrial))
    ? Math.max(0, Math.floor(envTrial))
    : 7;
const OFFLINE_DAYS = 10;
const CONCURRENT_WINDOW_MINUTES = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PUSH_DEVICES = 5;

let cachedClientPromise = global._ttflV2MongoPromise;
let indexesEnsured = global._ttflV2IndexesEnsured || false;

async function getDb() {
    if (!cachedClientPromise) {
        if (!process.env.MONGODB_URI) {
            throw new Error('Thiếu biến môi trường MONGODB_URI trên Vercel.');
        }
        const client = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 5 });
        cachedClientPromise = client.connect();
        global._ttflV2MongoPromise = cachedClientPromise;
    }

    const client = await cachedClientPromise;
    const db = client.db(DB_NAME);

    if (!indexesEnsured) {
        await Promise.all([
            db.collection('customers').createIndex({ email: 1 }, { unique: true }),
            db.collection('customers').createIndex({ concurrentViolationCount: -1 }),
            db.collection('used_trials').createIndex({ hwid: 1 }, { unique: true }),
            db.collection('used_trials').createIndex({ canonicalEmail: 1 }, { unique: true, sparse: true }),
            db.collection('trial_otps').createIndex({ hwid: 1 }, { unique: true }),
            db.collection('banned_hwids').createIndex({ hwid: 1 }, { unique: true })
        ]).catch(() => {});
        indexesEnsured = true;
        global._ttflV2IndexesEnsured = true;
    }

    return db;
}

async function getSystemConfig(db) {
    let trialDays = TRIAL_DAYS;
    let offlineDays = OFFLINE_DAYS;
    let concurrentWindowMinutes = CONCURRENT_WINDOW_MINUTES;

    try {
        const cfg = await db.collection('settings').findOne({ _id: 'config' });
        if (cfg) {
            if (typeof cfg.trialDays === 'number' && Number.isFinite(cfg.trialDays)) {
                trialDays = Math.max(0, Math.min(365, Math.floor(cfg.trialDays)));
            }
            if (typeof cfg.offlineDays === 'number' && Number.isFinite(cfg.offlineDays)) {
                offlineDays = Math.max(1, Math.min(60, Math.floor(cfg.offlineDays)));
            }
            if (typeof cfg.concurrentWindowMinutes === 'number' && Number.isFinite(cfg.concurrentWindowMinutes)) {
                concurrentWindowMinutes = Math.max(5, Math.min(120, Math.floor(cfg.concurrentWindowMinutes)));
            }
        }
    } catch (e) {
        console.error('[TTFL Settings Fallback]', e);
    }

    return {
        trialDays,
        offlineDays,
        concurrentWindowMinutes,
        telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
        fcmConfigured: Boolean(parseFcmServiceAccount())
    };
}

async function getDynamicTrialDays(db) {
    const cfg = await getSystemConfig(db);
    return cfg.trialDays;
}

function parseJsonBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        try { return JSON.parse(req.body); } catch { return {}; }
    }
    return req.body;
}

function extractClientGeo(req) {
    const rawFwd = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').trim();
    const ip = rawFwd ? rawFwd.split(',')[0].trim().slice(0, 64) : '';
    let city = '';
    const rawCity = req.headers['x-vercel-ip-city'];
    if (rawCity) {
        try { city = decodeURIComponent(String(rawCity)).trim(); } catch { city = String(rawCity).trim(); }
    }
    const country = String(req.headers['x-vercel-ip-country'] || '').trim();
    const location = city && country ? `${city}, ${country}` : (city || country || '');
    return { ip, city, country, location };
}

function sanitizeCommandStats(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    let keys = 0;
    for (const [k, v] of Object.entries(raw)) {
        if (keys >= 30) break;
        const cleanKey = String(k || '').trim().replace(/[.$]/g, '_').slice(0, 48);
        const num = Math.floor(Number(v) || 0);
        if (cleanKey && num > 0) {
            out[cleanKey] = Math.min(num, 10000);
            keys++;
        }
    }
    return keys > 0 ? out : null;
}

function mergeCommandStats(existing, incoming) {
    const base = (existing && typeof existing === 'object' && !Array.isArray(existing)) ? { ...existing } : {};
    if (!incoming) return base;
    for (const [k, v] of Object.entries(incoming)) {
        base[k] = (Number(base[k]) || 0) + v;
    }
    return base;
}

function resolveEffectiveOfflineDays(customer, defaultOfflineDays) {
    let days = (customer && Number(customer.customOfflineDays) > 0)
        ? Math.max(1, Math.min(60, Math.floor(Number(customer.customOfflineDays))))
        : Math.max(1, Math.min(60, Math.floor(Number(defaultOfflineDays) || OFFLINE_DAYS)));

    // Án treo Mức 2 -> tự động ép Offline tối đa 1 ngày để chặn lách bằng Firewall
    if (customer && customer.blockConcurrent === true) {
        days = Math.min(days, 1);
    }
    return days;
}

async function sendTelegramAlert(text) {
    const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
    if (!token || !chatId || typeof fetch !== 'function') return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: chatId,
                text: String(text || '').slice(0, 3800),
                disable_web_page_preview: true
            }),
            signal: controller.signal
        });
    } catch {
        // Bỏ qua im lặng nếu Telegram chậm/lỗi để không ảnh hưởng phản hồi AutoCAD
    } finally {
        clearTimeout(timer);
    }
}

// ============================================================================
// FIREBASE CLOUD MESSAGING (HTTP v1) — KÝ JWT BẰNG CRYPTO THUẦN (SIÊU NHẸ)
// ============================================================================
function base64UrlEncode(input) {
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
    return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function parseFcmServiceAccount() {
    if (global._ttflFcmSaParsed !== undefined) {
        return global._ttflFcmSaParsed;
    }

    let raw = String(process.env.FCM_SERVICE_ACCOUNT_BASE64 || '').trim();
    let jsonText = '';

    if (raw) {
        if (raw.startsWith('{')) {
            jsonText = raw;
        } else {
            try {
                jsonText = Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
            } catch {
                jsonText = '';
            }
        }
    } else if (process.env.FCM_SERVICE_ACCOUNT_JSON) {
        jsonText = String(process.env.FCM_SERVICE_ACCOUNT_JSON).trim();
    }

    if (!jsonText) {
        global._ttflFcmSaParsed = null;
        return null;
    }

    try {
        const parsed = JSON.parse(jsonText);
        if (parsed && parsed.project_id && parsed.client_email && parsed.private_key) {
            parsed.private_key = normalizePrivateKey(parsed.private_key);
            global._ttflFcmSaParsed = parsed;
            return parsed;
        }
    } catch (e) {
        console.error('[TTFL FCM SA Parse Error]', e.message);
    }

    global._ttflFcmSaParsed = null;
    return null;
}

async function getFcmAccessToken(sa) {
    const now = Date.now();
    const cached = global._ttflFcmAccessTokenCache;
    if (cached && cached.token && cached.expiresAt > now + 60 * 1000) {
        return cached.token;
    }

    const nowSec = Math.floor(now / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64UrlEncode(JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: nowSec,
        exp: nowSec + 3600
    }));

    const unsigned = `${header}.${claims}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsigned, 'utf8');
    signer.end();
    const signature = base64UrlEncode(signer.sign(sa.private_key));
    const assertion = `${unsigned}.${signature}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        const res = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(assertion)}`,
            signal: controller.signal
        });
        const data = await res.json();
        if (!res.ok || !data.access_token) {
            throw new Error(data.error_description || data.error || `OAuth HTTP ${res.status}`);
        }
        const ttlMs = (Number(data.expires_in) || 3500) * 1000;
        global._ttflFcmAccessTokenCache = {
            token: data.access_token,
            expiresAt: now + Math.min(ttlMs, 55 * 60 * 1000)
        };
        return data.access_token;
    } finally {
        clearTimeout(timer);
    }
}

async function saveAdminPushToken(db, token, deviceName) {
    const cleanToken = String(token || '').trim();
    if (cleanToken.length < 20) {
        throw new Error('Mã FCM Token không hợp lệ.');
    }
    const cleanName = String(deviceName || 'Android').trim().slice(0, 64);
    const settings = db.collection('settings');
    const doc = await settings.findOne({ _id: 'push_tokens' });
    const existing = Array.isArray(doc && doc.tokens) ? doc.tokens : [];

    const filtered = existing.filter((x) => x && x.token && x.token !== cleanToken);
    filtered.unshift({
        token: cleanToken,
        deviceName: cleanName,
        updatedAt: new Date()
    });

    const trimmed = filtered.slice(0, MAX_PUSH_DEVICES);
    await settings.updateOne(
        { _id: 'push_tokens' },
        { $set: { tokens: trimmed, updatedAt: new Date() } },
        { upsert: true }
    );
    return trimmed.length;
}

async function sendPushAlert(db, { title, body, channel = 'ttfl_license', event = 'info', email = '' }) {
    if (typeof fetch !== 'function') {
        return { sent: 0, error: 'Môi trường Node không hỗ trợ fetch.' };
    }

    const sa = parseFcmServiceAccount();
    if (!sa) {
        return { sent: 0, error: 'Chưa cấu hình biến môi trường FCM_SERVICE_ACCOUNT_BASE64 trên Vercel.' };
    }

    const settings = db.collection('settings');
    const doc = await settings.findOne({ _id: 'push_tokens' });
    const devices = Array.isArray(doc && doc.tokens) ? doc.tokens : [];
    if (devices.length === 0) {
        return { sent: 0, error: 'Chưa có điện thoại Admin nào đăng ký nhận thông báo.' };
    }

    let accessToken;
    try {
        accessToken = await getFcmAccessToken(sa);
    } catch (e) {
        console.error('[TTFL FCM OAuth Error]', e.message);
        return { sent: 0, error: 'Lỗi xác thực Firebase Service Account: ' + e.message };
    }

    const safeTitle = String(title || 'TTFL Admin').slice(0, 120);
    const safeBody = String(body || '').slice(0, 500);
    const safeChannel = channel === 'ttfl_alert' ? 'ttfl_alert' : 'ttfl_license';
    const endpoint = `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`;

    const deadTokens = [];
    let sent = 0;
    let lastErr = '';

    await Promise.all(devices.map(async (d) => {
        if (!d || !d.token) return;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
            const res = await fetch(endpoint, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    message: {
                        token: d.token,
                        notification: {
                            title: safeTitle,
                            body: safeBody
                        },
                        data: {
                            title: safeTitle,
                            body: safeBody,
                            channel: safeChannel,
                            event: String(event || 'info'),
                            email: String(email || '')
                        },
                        android: {
                            priority: 'high',
                            notification: {
                                channel_id: safeChannel,
                                sound: 'default'
                            }
                        }
                    }
                }),
                signal: controller.signal
            });

            if (res.ok) {
                sent++;
            } else {
                const errText = await res.text().catch(() => '');
                lastErr = `HTTP ${res.status}: ${errText.slice(0, 180)}`;
                if (res.status === 404 || errText.includes('UNREGISTERED')) {
                    deadTokens.push(d.token);
                }
            }
        } catch (e) {
            lastErr = e.message;
        } finally {
            clearTimeout(timer);
        }
    }));

    if (deadTokens.length > 0) {
        const remaining = devices.filter((d) => d && d.token && !deadTokens.includes(d.token));
        await settings.updateOne(
            { _id: 'push_tokens' },
            { $set: { tokens: remaining, updatedAt: new Date() } }
        ).catch(() => {});
    }

    return { sent, total: devices.length, error: sent > 0 ? '' : lastErr };
}

async function notifyAdminChannels(db, { title, body, telegramText, channel = 'ttfl_license', event = 'info', email = '' }) {
    await Promise.allSettled([
        sendTelegramAlert(telegramText || `${title}\n${body}`),
        sendPushAlert(db, { title, body, channel, event, email })
    ]);
}

// Chỉ chấp nhận @gmail.com và gom chuẩn mẹo thêm dấu chấm (.) hoặc dấu (+abc)
function normalizeGmail(rawEmail) {
    const email = String(rawEmail || '').trim().toLowerCase();
    const parts = email.split('@');
    if (parts.length !== 2) return null;
    const local = parts[0];
    const domain = parts[1];
    if (domain !== 'gmail.com' && domain !== 'googlemail.com') return null;
    if (!local || local.length > 64) return null;
    const cleanLocal = local.split('+')[0].replace(/\./g, '');
    if (!cleanLocal || !/^[a-z0-9_-]+$/.test(cleanLocal)) return null;
    return `${cleanLocal}@gmail.com`;
}

// Chuẩn hóa RSA Private Key từ biến môi trường Vercel (chống lỗi OpenSSL 3 DECODER)
function normalizePrivateKey(raw) {
    let key = String(raw || '').trim();
    if (!key) return '';

    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
        key = key.slice(1, -1).trim();
    }

    key = key.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();

    if (!key.includes('-----BEGIN') && /^[A-Za-z0-9+/=\s]+$/.test(key)) {
        const decoded = Buffer.from(key.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
        if (decoded.includes('-----BEGIN')) {
            key = decoded.replace(/\r\n/g, '\n').trim();
        }
    }

    const pemMatch = key.match(/(-----BEGIN [A-Z0-9 ]+-----)([\s\S]+?)(-----END [A-Z0-9 ]+-----)/);
    if (pemMatch) {
        const header = pemMatch[1].trim();
        const footer = pemMatch[3].trim();
        const bodyClean = pemMatch[2].replace(/\s+/g, '');
        const chunks = bodyClean.match(/.{1,64}/g) || [];
        key = `${header}\n${chunks.join('\n')}\n${footer}`;
    }

    return key;
}

function signTicket({ plan, email, hwid, realExpirationMs, offlineDays = OFFLINE_DAYS }) {
    const privateKeyPem = normalizePrivateKey(process.env.RSA_PRIVATE_KEY);
    if (!privateKeyPem) {
        throw new Error('Thiếu biến môi trường RSA_PRIVATE_KEY trên Vercel.');
    }
    if (!privateKeyPem.includes('-----BEGIN') || !privateKeyPem.includes('PRIVATE KEY-----')) {
        throw new Error('RSA_PRIVATE_KEY trên Vercel sai định dạng PEM (phải chứa -----BEGIN PRIVATE KEY----- hoặc -----BEGIN RSA PRIVATE KEY-----).');
    }

    const safeOfflineDays = Math.max(1, Math.min(60, Math.floor(Number(offlineDays) || OFFLINE_DAYS)));
    const now = Date.now();
    let validUntil = now + safeOfflineDays * DAY_MS;
    if (realExpirationMs !== null && realExpirationMs < validUntil) {
        validUntil = realExpirationMs;
    }

    const payloadObj = {
        plan: plan || 'pro',               // "trial" | "pro" | "lifetime"
        email: email || '',
        hwid: hwid,
        issuedAt: now,
        validUntil: validUntil,
        realExpiration: realExpirationMs,  // null = Vĩnh viễn
        zalo: ZALO_PHONE,
        features: ['ALL_FEATURES']
    };

    const payload = JSON.stringify(payloadObj);
    const signer = crypto.createSign('SHA256');
    signer.update(payload, 'utf8');
    signer.end();

    return {
        payload,
        signature: signer.sign(privateKeyPem, 'base64')
    };
}

function hashOtp(scopeKey, otp) {
    return crypto.createHash('sha256').update(`TTFL:${scopeKey}:${otp}`).digest('hex');
}

async function sendOtpEmail(toEmail, otpCode, machineName, isTrial = false, trialDays = null) {
    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
        throw new Error('Thiếu biến SMTP_USER hoặc SMTP_PASS trên Vercel.');
    }

    const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: process.env.SMTP_USER,
            pass: process.env.SMTP_PASS
        }
    });

    const daysNum = Number(trialDays);
    const daysText = (Number.isFinite(daysNum) && daysNum > 0) ? ` ${daysNum} ngày` : '';

    const title = isTrial
        ? `Xác thực dùng thử${daysText} phần mềm TTFL`
        : 'Xác thực kích hoạt bản quyền phần mềm TTFL';

    const subject = isTrial
        ? `[TTFL] Mã xác thực dùng thử${daysText}: ${otpCode}`
        : `[TTFL] Mã xác thực kích hoạt bản quyền: ${otpCode}`;

    await transporter.sendMail({
        from: `"TTFL PCCC" <${process.env.SMTP_USER}>`,
        to: toEmail,
        subject,
        html: `
            <div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;">
                <h2 style="color:#0284c7;margin:0 0 12px 0;">${title}</h2>
                <p style="color:#334155;font-size:14px;line-height:1.6;">
                    Hệ thống nhận yêu cầu từ Gmail <b>${toEmail}</b> trên máy tính <b>${machineName}</b>.
                </p>
                <p style="color:#334155;font-size:14px;margin-bottom:8px;">Mã xác thực OTP (hiệu lực 5 phút):</p>
                <div style="font-size:32px;font-weight:800;letter-spacing:8px;color:#0f172a;background:#f1f5f9;padding:14px 20px;text-align:center;border-radius:8px;border:1px dashed #94a3b8;">
                    ${otpCode}
                </div>
                <p style="color:#64748b;font-size:12px;margin-top:18px;line-height:1.5;">
                    Không chia sẻ mã này cho người khác. Cần hỗ trợ hoặc mua bản quyền vui lòng nhắn Zalo: <b>${ZALO_PHONE}</b>.
                </p>
            </div>
        `
    });
}

function verifyAdminPasswordString(provided) {
    const expected = process.env.ADMIN_PASSWORD || '';
    if (!expected || !provided) return false;
    const a = crypto.createHash('sha256').update(expected).digest();
    const b = crypto.createHash('sha256').update(String(provided)).digest();
    return crypto.timingSafeEqual(a, b);
}

function verifyAdminPassword(req) {
    return verifyAdminPasswordString(req.headers['x-admin-password'] || '');
}

function endOfVnDayFromNow(days) {
    const targetMs = Date.now() + Number(days) * DAY_MS;
    const vnDate = new Date(targetMs + 7 * 60 * 60 * 1000);
    const yyyy = vnDate.getUTCFullYear();
    const mm = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(vnDate.getUTCDate()).padStart(2, '0');
    return new Date(`${yyyy}-${mm}-${dd}T23:59:59+07:00`);
}

module.exports = {
    ZALO_PHONE,
    TRIAL_DAYS,
    OFFLINE_DAYS,
    CONCURRENT_WINDOW_MINUTES,
    DAY_MS,
    getDb,
    getSystemConfig,
    getDynamicTrialDays,
    parseJsonBody,
    extractClientGeo,
    sanitizeCommandStats,
    mergeCommandStats,
    resolveEffectiveOfflineDays,
    sendTelegramAlert,
    saveAdminPushToken,
    sendPushAlert,
    notifyAdminChannels,
    normalizeGmail,
    signTicket,
    hashOtp,
    sendOtpEmail,
    verifyAdminPassword,
    verifyAdminPasswordString,
    endOfVnDayFromNow
};
