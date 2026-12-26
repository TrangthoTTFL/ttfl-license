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
const DAY_MS = 24 * 60 * 60 * 1000;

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
            db.collection('used_trials').createIndex({ hwid: 1 }, { unique: true }),
            db.collection('used_trials').createIndex({ canonicalEmail: 1 }, { unique: true, sparse: true }),
            db.collection('trial_otps').createIndex({ hwid: 1 }, { unique: true })
        ]).catch(() => {});
        indexesEnsured = true;
        global._ttflV2IndexesEnsured = true;
    }

    return db;
}

async function getDynamicTrialDays(db) {
    try {
        const cfg = await db.collection('settings').findOne({ _id: 'config' });
        if (cfg && typeof cfg.trialDays === 'number' && Number.isFinite(cfg.trialDays)) {
            return Math.max(0, Math.min(365, Math.floor(cfg.trialDays)));
        }
    } catch (e) {
        console.error('[TTFL Settings Fallback]', e);
    }
    return TRIAL_DAYS;
}

function parseJsonBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        try { return JSON.parse(req.body); } catch { return {}; }
    }
    return req.body;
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

function signTicket({ plan, email, hwid, realExpirationMs }) {
    const privateKeyPem = (process.env.RSA_PRIVATE_KEY || '').replace(/\\n/g, '\n');
    if (!privateKeyPem) {
        throw new Error('Thiếu biến môi trường RSA_PRIVATE_KEY trên Vercel.');
    }

    const now = Date.now();
    let validUntil = now + OFFLINE_DAYS * DAY_MS;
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

function verifyAdminPassword(req) {
    const expected = process.env.ADMIN_PASSWORD || '';
    if (!expected) return false;
    const provided = String(req.headers['x-admin-password'] || '');
    const a = crypto.createHash('sha256').update(expected).digest();
    const b = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(a, b);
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
    DAY_MS,
    getDb,
    getDynamicTrialDays,
    parseJsonBody,
    normalizeGmail,
    signTicket,
    hashOtp,
    sendOtpEmail,
    verifyAdminPassword,
    endOfVnDayFromNow
};
