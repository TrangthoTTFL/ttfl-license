
const crypto = require('crypto');
const {
    ZALO_PHONE,
    TRIAL_DAYS,
    DAY_MS,
    getDb,
    parseJsonBody,
    signTicket,
    hashOtp,
    sendOtpEmail
} = require('../lib/core');

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Chỉ chấp nhận phương thức POST.' });
    }

    try {
        const body = parseJsonBody(req);
        const mode = String(body.mode || 'activate').trim().toLowerCase();
        const email = String(body.email || '').trim().toLowerCase();
        const hwid = String(body.hwid || '').trim().toUpperCase();
        const machineName = String(body.machineName || 'UNKNOWN_PC').trim().slice(0, 64);
        const otp = String(body.otp || '').trim();

        if (!hwid) {
            return res.status(400).json({ success: false, message: 'Thiếu mã phần cứng (HWID).' });
        }

        const db = await getDb();
        const customers = db.collection('customers');
        const usedTrials = db.collection('used_trials');
        const now = Date.now();
        const nowDate = new Date(now);

        // ============================================================
        // 1. CHẾ ĐỘ DÙNG THỬ MIỄN PHÍ (KHÓA CỨNG 1 LẦN / 1 MÁY THEO HWID)
        // ============================================================
        if (mode === 'trial') {
            const existingTrial = await usedTrials.findOne({ hwid });

            if (!existingTrial) {
                const expiresAt = new Date(now + TRIAL_DAYS * DAY_MS);
                await usedTrials.insertOne({
                    hwid,
                    machineName,
                    startedAt: nowDate,
                    expiresAt
                });

                const ticket = signTicket({
                    plan: 'trial',
                    email: 'TRIAL',
                    hwid,
                    realExpirationMs: expiresAt.getTime()
                });

                return res.status(200).json({
                    success: true,
                    status: 'TRIAL_ACTIVE',
                    trialDays: TRIAL_DAYS,
                    message: `Kích hoạt dùng thử ${TRIAL_DAYS} ngày thành công! Cần mua bản quyền liên hệ Zalo ${ZALO_PHONE}.`,
                    ...ticket
                });
            }

            const trialExpMs = new Date(existingTrial.expiresAt).getTime();
            if (now < trialExpMs) {
                // Khách cài lại Win hoặc mở lại khi vẫn còn hạn dùng thử -> cấp lại phần ngày còn dư
                const daysLeft = Math.max(1, Math.ceil((trialExpMs - now) / DAY_MS));
                const ticket = signTicket({
                    plan: 'trial',
                    email: 'TRIAL',
                    hwid,
                    realExpirationMs: trialExpMs
                });

                return res.status(200).json({
                    success: true,
                    status: 'TRIAL_ACTIVE',
                    trialDays: daysLeft,
                    message: `Khôi phục phiên dùng thử (còn ${daysLeft} ngày).`,
                    ...ticket
                });
            }

            return res.status(403).json({
                success: false,
                status: 'TRIAL_EXPIRED',
                zalo: ZALO_PHONE,
                message: `Máy tính này đã hết hạn dùng thử ${TRIAL_DAYS} ngày.\nNếu thấy phần mềm hữu ích, vui lòng liên hệ Zalo ${ZALO_PHONE} để mua bản quyền chính thức!`
            });
        }

        // ============================================================
        // 2. CHẾ ĐỘ GIA HẠN NGẦM VÉ OFFLINE 10 NGÀY
        // ============================================================
        if (mode === 'renew') {
            if (!email || email === 'trial') {
                const trial = await usedTrials.findOne({ hwid });
                if (!trial || now > new Date(trial.expiresAt).getTime()) {
                    return res.status(403).json({
                        success: false,
                        revoked: true,
                        status: 'TRIAL_EXPIRED',
                        message: `Hết hạn dùng thử ${TRIAL_DAYS} ngày. Liên hệ Zalo ${ZALO_PHONE} để mua bản quyền!`
                    });
                }
                const ticket = signTicket({
                    plan: 'trial',
                    email: 'TRIAL',
                    hwid,
                    realExpirationMs: new Date(trial.expiresAt).getTime()
                });
                return res.status(200).json({ success: true, ...ticket });
            }

            const customer = await customers.findOne({ email });
            if (!customer || customer.isRevoked === true) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    message: `Tài khoản bản quyền không tồn tại hoặc đã bị khóa. Liên hệ Zalo ${ZALO_PHONE}.`
                });
            }

            const realExpMs = customer.expiresAt ? new Date(customer.expiresAt).getTime() : null;
            if (realExpMs !== null && now > realExpMs) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    status: 'EXPIRED',
                    message: `Bản quyền của bạn đã hết hạn. Vui lòng liên hệ Zalo ${ZALO_PHONE} để gia hạn!`
                });
            }

            const devices = Array.isArray(customer.devices) ? customer.devices : [];
            const idx = devices.findIndex((d) => String(d.hwid || '').toUpperCase() === hwid);
            if (idx === -1) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    message: `Máy tính này đã bị gỡ khỏi danh sách thiết bị của ${email}.`
                });
            }

            devices[idx].lastSyncAt = nowDate;
            if (machineName && machineName !== 'UNKNOWN_PC') {
                devices[idx].machineName = machineName;
            }

            await customers.updateOne(
                { _id: customer._id },
                {
                    $set: { devices, updatedAt: nowDate },
                    $inc: { launchCount: 1 }
                }
            );

            const ticket = signTicket({
                plan: realExpMs === null ? 'lifetime' : 'pro',
                email,
                hwid,
                realExpirationMs: realExpMs
            });
            return res.status(200).json({ success: true, ...ticket });
        }

        // ============================================================
        // 3. CHẾ ĐỘ KÍCH HOẠT BẢN QUYỀN CHÍNH THỨC (GMAIL + OTP, TỐI ĐA 2 MÁY)
        // ============================================================
        if (!email || !email.includes('@') || !email.includes('.')) {
            return res.status(400).json({ success: false, message: 'Vui lòng nhập địa chỉ Gmail hợp lệ!' });
        }

        const customer = await customers.findOne({ email });
        if (!customer) {
            return res.status(404).json({
                success: false,
                status: 'NOT_REGISTERED',
                zalo: ZALO_PHONE,
                message: `Gmail "${email}" chưa được đăng ký bản quyền.\nHãy bấm "Dùng thử ${TRIAL_DAYS} ngày" hoặc liên hệ Zalo ${ZALO_PHONE} để kích hoạt!`
            });
        }

        if (customer.isRevoked === true) {
            return res.status(403).json({
                success: false,
                revoked: true,
                message: `Tài khoản này đang bị tạm khóa. Vui lòng liên hệ Zalo ${ZALO_PHONE} để được hỗ trợ.`
            });
        }

        const realExpMs = customer.expiresAt ? new Date(customer.expiresAt).getTime() : null;
        if (realExpMs !== null && now > realExpMs) {
            return res.status(403).json({
                success: false,
                status: 'EXPIRED',
                zalo: ZALO_PHONE,
                message: `Bản quyền của Gmail "${email}" đã hết hạn sử dụng.\nVui lòng liên hệ Zalo ${ZALO_PHONE} để gia hạn!`
            });
        }

        const maxDevices = Number(customer.maxDevices) > 0 ? Number(customer.maxDevices) : 2;
        const devices = Array.isArray(customer.devices) ? customer.devices : [];
        const existingIdx = devices.findIndex((d) => String(d.hwid || '').toUpperCase() === hwid);

        // Trường hợp A: Máy đã từng kích hoạt trước đó -> cấp lại vé ngay, không cần hỏi OTP
        if (existingIdx !== -1) {
            devices[existingIdx].lastSyncAt = nowDate;
            devices[existingIdx].machineName = machineName;

            await customers.updateOne(
                { _id: customer._id },
                {
                    $set: { devices, updatedAt: nowDate },
                    $inc: { launchCount: 1 }
                }
            );

            const ticket = signTicket({
                plan: realExpMs === null ? 'lifetime' : 'pro',
                email,
                hwid,
                realExpirationMs: realExpMs
            });
            return res.status(200).json({ success: true, ...ticket });
        }

        // Trường hợp B: Máy mới nhưng đã đủ 2/2 slot -> báo tên 2 máy đang dùng + Zalo
        if (devices.length >= maxDevices) {
            const names = devices.map((d) => d.machineName || 'PC');
            return res.status(403).json({
                success: false,
                status: 'DEVICE_LIMIT_REACHED',
                devices: names,
                zalo: ZALO_PHONE,
                message: `Tài khoản đã kích hoạt đủ tối đa ${maxDevices}/${maxDevices} máy (${names.join(', ')}).\nLiên hệ Zalo ${ZALO_PHONE} nếu bạn cần đổi máy mới!`
            });
        }

        // Trường hợp C1: Máy mới & còn slot -> Gửi mã OTP 6 số về Gmail
        if (!otp) {
            const pending = customer.pendingOtp;
            if (pending && pending.hwid === hwid && pending.sentAt && (now - pending.sentAt) < OTP_COOLDOWN_MS) {
                const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - pending.sentAt)) / 1000);
                return res.status(200).json({
                    success: false,
                    status: 'REQUIRE_OTP',
                    message: `Mã OTP vừa được gửi tới ${email}. Kiểm tra hộp thư hoặc mục Spam (chờ ${waitSec}s để gửi lại).`
                });
            }

            const otpCode = String(crypto.randomInt(100000, 1000000));
            await sendOtpEmail(email, otpCode, machineName);

            await customers.updateOne(
                { _id: customer._id },
                {
                    $set: {
                        pendingOtp: {
                            codeHash: hashOtp(email, otpCode),
                            hwid,
                            machineName,
                            sentAt: now,
                            expiresAt: now + OTP_TTL_MS,
                            attempts: 0
                        },
                        updatedAt: nowDate
                    }
                }
            );

            return res.status(200).json({
                success: false,
                status: 'REQUIRE_OTP',
                message: `Đã gửi mã xác thực 6 số tới ${email}.\nVui lòng kiểm tra Hộp thư đến (kể cả mục Spam) và nhập mã!`
            });
        }

        // Trường hợp C2: Kiểm tra OTP 6 số & chốt slot máy mới
        const pending = customer.pendingOtp;
        if (!pending || pending.hwid !== hwid) {
            return res.status(400).json({
                success: false,
                message: 'Phiên OTP không hợp lệ. Vui lòng bấm kích hoạt lại để nhận mã mới!'
            });
        }

        if (now > pending.expiresAt) {
            await customers.updateOne({ _id: customer._id }, { $set: { pendingOtp: null } });
            return res.status(400).json({
                success: false,
                message: 'Mã OTP đã hết hạn (quá 5 phút). Hãy bấm "Gửi lại mã"!'
            });
        }

        if (pending.codeHash !== hashOtp(email, otp)) {
            const nextAttempts = (pending.attempts || 0) + 1;
            if (nextAttempts >= OTP_MAX_ATTEMPTS) {
                await customers.updateOne({ _id: customer._id }, { $set: { pendingOtp: null } });
                return res.status(400).json({
                    success: false,
                    message: 'Nhập sai OTP quá 5 lần. Mã đã bị hủy, vui lòng bấm "Gửi lại mã"!'
                });
            }

            await customers.updateOne(
                { _id: customer._id },
                { $set: { 'pendingOtp.attempts': nextAttempts } }
            );
            return res.status(400).json({
                success: false,
                message: `Mã OTP không đúng (còn ${OTP_MAX_ATTEMPTS - nextAttempts} lần thử).`
            });
        }

        const newDevice = {
            hwid,
            machineName,
            activatedAt: nowDate,
            lastSyncAt: nowDate
        };

        const writeRes = await customers.updateOne(
            {
                _id: customer._id,
                $expr: { $lt: [{ $size: { $ifNull: ['$devices', []] } }, maxDevices] }
            },
            {
                $push: { devices: newDevice },
                $set: { pendingOtp: null, updatedAt: nowDate },
                $inc: { launchCount: 1 }
            }
        );

        if (writeRes.modifiedCount === 0) {
            return res.status(403).json({
                success: false,
                status: 'DEVICE_LIMIT_REACHED',
                message: `Tài khoản đã đạt giới hạn tối đa ${maxDevices}/${maxDevices} máy!`
            });
        }

        const ticket = signTicket({
            plan: realExpMs === null ? 'lifetime' : 'pro',
            email,
            hwid,
            realExpirationMs: realExpMs
        });
        return res.status(200).json({ success: true, ...ticket });

    } catch (err) {
        console.error('[TTFL V2 Activate Error]', err);
        return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
    }
};
