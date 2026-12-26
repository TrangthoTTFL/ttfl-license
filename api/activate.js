const crypto = require('crypto');
const {
    ZALO_PHONE,
    TRIAL_DAYS,
    DAY_MS,
    getDb,
    parseJsonBody,
    normalizeGmail,
    signTicket,
    hashOtp,
    sendOtpEmail
} = require('../lib/core');

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const TRIAL_OTP_DAILY_LIMIT = 3;

async function getDynamicTrialDays(db) {
    try {
        const cfg = await db.collection('settings').findOne({ _id: 'config' });
        if (cfg && typeof cfg.trialDays === 'number' && Number.isFinite(cfg.trialDays)) {
            return Math.max(0, Math.floor(cfg.trialDays));
        }
    } catch (e) {
        console.error('[TTFL Settings Fallback]', e);
    }
    return Math.max(0, Number(TRIAL_DAYS) || 7);
}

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
        const trialOtps = db.collection('trial_otps');
        const now = Date.now();
        const nowDate = new Date(now);

        // ============================================================
        // 1. DÙNG THỬ BẰNG @GMAIL.COM + OTP (KHÓA KÉP HWID & GMAIL)
        // ============================================================
        if (mode === 'trial') {
            // Kiểm tra HWID trước để khôi phục máy còn hạn hoặc chặn máy đã hết hạn
            const existingTrialByHwid = await usedTrials.findOne({ hwid });
            if (existingTrialByHwid) {
                const trialExpMs = new Date(existingTrialByHwid.expiresAt).getTime();
                if (now < trialExpMs) {
                    const daysLeft = Math.max(1, Math.ceil((trialExpMs - now) / DAY_MS));
                    await usedTrials.updateOne(
                        { _id: existingTrialByHwid._id },
                        {
                            $set: { lastSyncAt: nowDate, machineName },
                            $inc: { launchCount: 1 }
                        }
                    );
                    const ticket = signTicket({
                        plan: 'trial',
                        email: existingTrialByHwid.email || 'TRIAL',
                        hwid,
                        realExpirationMs: trialExpMs
                    });
                    return res.status(200).json({
                        success: true,
                        status: 'TRIAL_ACTIVE',
                        trialDays: daysLeft,
                        message: `Khôi phục phiên dùng thử của ${existingTrialByHwid.email} (còn ${daysLeft} ngày).`,
                        ...ticket
                    });
                }

                return res.status(403).json({
                    success: false,
                    status: 'TRIAL_EXPIRED',
                    zalo: ZALO_PHONE,
                    message: `Máy tính này đã hết hạn dùng thử.\nNếu thấy phần mềm hữu ích, vui lòng liên hệ Zalo ${ZALO_PHONE} để mua bản quyền chính thức!`
                });
            }

            // Đọc số ngày dùng thử hiện hành từ App Admin (MongoDB settings)
            const currentTrialDays = await getDynamicTrialDays(db);
            if (currentTrialDays <= 0) {
                return res.status(403).json({
                    success: false,
                    status: 'TRIAL_DISABLED',
                    zalo: ZALO_PHONE,
                    message: `Chương trình dùng thử hiện đang tạm dừng.\nVui lòng liên hệ Zalo ${ZALO_PHONE} để được hỗ trợ kích hoạt!`
                });
            }

            const canonicalEmail = normalizeGmail(email);
            if (!canonicalEmail) {
                return res.status(400).json({
                    success: false,
                    message: 'Vui lòng nhập đúng địa chỉ @gmail.com của bạn để nhận mã OTP dùng thử!'
                });
            }

            // Nếu Gmail đã là khách trả tiền thì hướng dẫn kích hoạt chính thức
            const paidCustomer = await customers.findOne({ email });
            if (paidCustomer) {
                return res.status(400).json({
                    success: false,
                    message: `Gmail "${email}" đã có bản quyền chính thức. Vui lòng bấm nút "Kích hoạt bản quyền" thay vì dùng thử!`
                });
            }

            // Chặn cùng 1 Gmail (kể cả lách dấu chấm / dấu +) đi cày thử nhiều máy
            const existingTrialByEmail = await usedTrials.findOne({ canonicalEmail });
            if (existingTrialByEmail) {
                return res.status(403).json({
                    success: false,
                    status: 'TRIAL_EMAIL_USED',
                    zalo: ZALO_PHONE,
                    message: `Gmail "${email}" đã từng kích hoạt dùng thử trên máy khác (${existingTrialByEmail.machineName || 'PC'}).\nVui lòng liên hệ Zalo ${ZALO_PHONE} để mua bản quyền chính thức!`
                });
            }

            // Bước 1 của Dùng thử: Chưa có OTP -> Gửi mã 6 số về Gmail
            if (!otp) {
                const pending = await trialOtps.findOne({ hwid });
                if (pending && pending.sentAt && (now - pending.sentAt) < OTP_COOLDOWN_MS) {
                    const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - pending.sentAt)) / 1000);
                    return res.status(200).json({
                        success: false,
                        status: 'REQUIRE_OTP',
                        message: `Mã OTP dùng thử vừa được gửi tới ${pending.email}. Kiểm tra Hộp thư đến hoặc Spam (chờ ${waitSec}s để gửi lại).`
                    });
                }

                let dailyCount = 0;
                let dailyWindowStart = now;
                if (pending && pending.dailyWindowStart && (now - pending.dailyWindowStart) < DAY_MS) {
                    dailyCount = Number(pending.dailyCount) || 0;
                    dailyWindowStart = pending.dailyWindowStart;
                }

                if (dailyCount >= TRIAL_OTP_DAILY_LIMIT) {
                    return res.status(429).json({
                        success: false,
                        message: `Máy tính này đã yêu cầu gửi mã dùng thử quá ${TRIAL_OTP_DAILY_LIMIT} lần trong 24 giờ. Cần hỗ trợ liên hệ Zalo ${ZALO_PHONE}.`
                    });
                }

                const otpCode = String(crypto.randomInt(100000, 1000000));
                await sendOtpEmail(email, otpCode, machineName, true);

                await trialOtps.updateOne(
                    { hwid },
                    {
                        $set: {
                            hwid,
                            email,
                            canonicalEmail,
                            machineName,
                            codeHash: hashOtp(`TRIAL:${canonicalEmail}`, otpCode),
                            sentAt: now,
                            expiresAt: now + OTP_TTL_MS,
                            attempts: 0,
                            dailyCount: dailyCount + 1,
                            dailyWindowStart
                        }
                    },
                    { upsert: true }
                );

                return res.status(200).json({
                    success: false,
                    status: 'REQUIRE_OTP',
                    message: `Đã gửi mã xác thực dùng thử 6 số tới ${email}.\nVui lòng kiểm tra Hộp thư đến (kể cả mục Spam) và nhập mã!`
                });
            }

            // Bước 2 của Dùng thử: Kiểm tra OTP 6 số & kích hoạt theo số ngày cấu hình trên Admin
            const pending = await trialOtps.findOne({ hwid });
            if (!pending || pending.canonicalEmail !== canonicalEmail) {
                return res.status(400).json({
                    success: false,
                    message: 'Phiên OTP dùng thử không khớp với Gmail vừa nhập. Vui lòng bấm lấy mã lại!'
                });
            }

            if (now > pending.expiresAt) {
                return res.status(400).json({
                    success: false,
                    message: 'Mã OTP đã hết hạn (quá 5 phút). Vui lòng bấm "Gửi lại OTP"!'
                });
            }

            if (pending.codeHash !== hashOtp(`TRIAL:${canonicalEmail}`, otp)) {
                const nextAttempts = (pending.attempts || 0) + 1;
                if (nextAttempts >= OTP_MAX_ATTEMPTS) {
                    await trialOtps.updateOne({ hwid }, { $set: { expiresAt: 0 } });
                    return res.status(400).json({
                        success: false,
                        message: 'Nhập sai OTP quá 5 lần. Mã đã bị hủy, vui lòng bấm "Gửi lại OTP"!'
                    });
                }
                await trialOtps.updateOne({ hwid }, { $set: { attempts: nextAttempts } });
                return res.status(400).json({
                    success: false,
                    message: `Mã OTP không đúng (còn ${OTP_MAX_ATTEMPTS - nextAttempts} lần thử).`
                });
            }

            const expiresAt = new Date(now + currentTrialDays * DAY_MS);
            await usedTrials.insertOne({
                hwid,
                email,
                canonicalEmail,
                machineName,
                startedAt: nowDate,
                expiresAt,
                lastSyncAt: nowDate,
                launchCount: 1
            });
            await trialOtps.deleteOne({ hwid }).catch(() => {});

            const ticket = signTicket({
                plan: 'trial',
                email,
                hwid,
                realExpirationMs: expiresAt.getTime()
            });

            return res.status(200).json({
                success: true,
                status: 'TRIAL_ACTIVE',
                trialDays: currentTrialDays,
                message: `Kích hoạt dùng thử ${currentTrialDays} ngày thành công!\nNếu thấy hữu ích, vui lòng liên hệ Zalo ${ZALO_PHONE} để mua bản quyền.`,
                ...ticket
            });
        }

        // ============================================================
        // 2. GIA HẠN NGẦM VÉ OFFLINE 10 NGÀY + CỘNG SỐ LẦN MỞ TỪNG MÁY
        // ============================================================
        if (mode === 'renew') {
            if (email && email !== 'trial') {
                const customer = await customers.findOne({ email });
                if (customer) {
                    if (customer.isRevoked === true) {
                        return res.status(403).json({
                            success: false,
                            revoked: true,
                            message: `Tài khoản bản quyền đã bị tạm khóa. Liên hệ Zalo ${ZALO_PHONE}.`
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
                    devices[idx].launchCount = (Number(devices[idx].launchCount) || 0) + 1;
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
            }

            // Nếu chưa nằm trong danh sách trả tiền -> kiểm tra phiên Dùng thử theo HWID
            const trial = await usedTrials.findOne({ hwid });
            if (!trial) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    message: `Không tìm thấy thông tin bản quyền hoặc dùng thử. Liên hệ Zalo ${ZALO_PHONE}.`
                });
            }

            const trialExpMs = new Date(trial.expiresAt).getTime();
            if (now > trialExpMs) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    status: 'TRIAL_EXPIRED',
                    message: `Đã hết hạn dùng thử. Liên hệ Zalo ${ZALO_PHONE} để mua bản quyền!`
                });
            }

            await usedTrials.updateOne(
                { _id: trial._id },
                {
                    $set: {
                        lastSyncAt: nowDate,
                        ...(machineName !== 'UNKNOWN_PC' ? { machineName } : {})
                    },
                    $inc: { launchCount: 1 }
                }
            );

            const ticket = signTicket({
                plan: 'trial',
                email: trial.email || 'TRIAL',
                hwid,
                realExpirationMs: trialExpMs
            });
            return res.status(200).json({ success: true, ...ticket });
        }

        // ============================================================
        // 3. KÍCH HOẠT BẢN QUYỀN CHÍNH THỨC (GMAIL + OTP, TỐI ĐA 2 MÁY)
        // ============================================================
        if (!email || !email.includes('@') || !email.includes('.')) {
            return res.status(400).json({ success: false, message: 'Vui lòng nhập địa chỉ Gmail hợp lệ!' });
        }

        const customer = await customers.findOne({ email });
        if (!customer) {
            const currentTrialDays = await getDynamicTrialDays(db);
            const trialHint = currentTrialDays > 0
                ? 'Hãy bấm nút "Dùng thử" hoặc liên hệ'
                : 'Vui lòng liên hệ';
            return res.status(404).json({
                success: false,
                status: 'NOT_REGISTERED',
                zalo: ZALO_PHONE,
                message: `Gmail "${email}" chưa được đăng ký bản quyền.\n${trialHint} Zalo ${ZALO_PHONE} để kích hoạt!`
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

        // Máy đã từng kích hoạt -> cấp vé ngay không cần hỏi lại OTP
        if (existingIdx !== -1) {
            devices[existingIdx].lastSyncAt = nowDate;
            devices[existingIdx].launchCount = (Number(devices[existingIdx].launchCount) || 0) + 1;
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

        if (!otp) {
            const pending = customer.pendingOtp;
            if (pending && pending.hwid === hwid && pending.sentAt && (now - pending.sentAt) < OTP_COOLDOWN_MS) {
                const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - pending.sentAt)) / 1000);
                return res.status(200).json({
                    success: false,
                    status: 'REQUIRE_OTP',
                    message: `Mã OTP vừa được gửi tới ${email}. Kiểm tra Hộp thư đến hoặc Spam (chờ ${waitSec}s để gửi lại).`
                });
            }

            const otpCode = String(crypto.randomInt(100000, 1000000));
            await sendOtpEmail(email, otpCode, machineName, false);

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
                message: 'Mã OTP đã hết hạn (quá 5 phút). Hãy bấm "Gửi lại OTP"!'
            });
        }

        if (pending.codeHash !== hashOtp(email, otp)) {
            const nextAttempts = (pending.attempts || 0) + 1;
            if (nextAttempts >= OTP_MAX_ATTEMPTS) {
                await customers.updateOne({ _id: customer._id }, { $set: { pendingOtp: null } });
                return res.status(400).json({
                    success: false,
                    message: 'Nhập sai OTP quá 5 lần. Mã đã bị hủy, vui lòng bấm "Gửi lại OTP"!'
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
            lastSyncAt: nowDate,
            launchCount: 1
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
