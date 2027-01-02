const crypto = require('crypto');
const {
    ZALO_PHONE,
    DAY_MS,
    getDb,
    getSystemConfig,
    parseJsonBody,
    extractClientGeo,
    sanitizeCommandStats,
    mergeCommandStats,
    resolveEffectiveOfflineDays,
    notifyAdminChannels,
    normalizeGmail,
    signTicket,
    hashOtp,
    sendOtpEmail
} = require('../lib/core');

const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const TRIAL_OTP_DAILY_LIMIT = 3;
const MAX_VIOLATION_LOGS = 20;

// Kiểm tra máy khác cùng Gmail còn phiên mở trong cửa sổ 30 phút (bỏ qua máy đã logout sạch)
function inspectConcurrency(customer, devices, currentHwid, currentMachineName, geo, now, windowMs) {
    const activeOthers = [];
    for (const d of devices) {
        const dHwid = String(d.hwid || '').toUpperCase();
        if (!dHwid || dHwid === currentHwid) continue;
        if (d.sessionActive === false) continue;

        const lastSeenRaw = d.lastHeartbeatAt || d.lastSyncAt;
        if (!lastSeenRaw) continue;
        const lastSeenMs = new Date(lastSeenRaw).getTime();
        if (!Number.isNaN(lastSeenMs) && (now - lastSeenMs) <= windowMs) {
            activeOthers.push({
                hwid: dHwid,
                machineName: d.machineName || 'PC',
                ip: d.lastIp || '',
                location: d.lastCity || '',
                lastSeenAt: new Date(lastSeenMs)
            });
        }
    }

    if (activeOthers.length === 0) {
        return { isConcurrent: false, isLevel2: customer.blockConcurrent === true };
    }

    const isLevel2 = customer.blockConcurrent === true;
    const differentIp = Boolean(geo.ip && activeOthers.some((x) => x.ip && x.ip !== geo.ip));
    const actionTag = isLevel2 ? 'BLOCK_L2' : 'WARN_L1';
    const lastViolationMs = customer.lastViolationAt ? new Date(customer.lastViolationAt).getTime() : 0;
    const prevAction = customer.lastViolationAction || '';

    const shouldIncrement = !lastViolationMs
        || (now - lastViolationMs) >= windowMs
        || (isLevel2 && prevAction !== 'BLOCK_L2');

    const formatMachine = (name, loc) => (loc ? `${name} (${loc})` : name);
    const otherLabels = activeOthers.map((x) => formatMachine(x.machineName, x.location));
    const involvedNames = [formatMachine(currentMachineName || 'PC', geo.location), ...otherLabels];
    const involvedDevices = [
        { hwid: currentHwid, machineName: currentMachineName || 'PC', ip: geo.ip, location: geo.location },
        ...activeOthers.map((x) => ({ hwid: x.hwid, machineName: x.machineName, ip: x.ip, location: x.location }))
    ];

    const existingLogs = Array.isArray(customer.recentViolations) ? customer.recentViolations.slice() : [];
    let nextCount = Number(customer.concurrentViolationCount) || 0;

    if (shouldIncrement) {
        nextCount += 1;
        existingLogs.push({
            at: new Date(now),
            level: isLevel2 ? 2 : 1,
            action: actionTag,
            differentIp,
            triggerHwid: currentHwid,
            triggerMachine: currentMachineName || 'PC',
            triggerIp: geo.ip,
            triggerLocation: geo.location,
            otherMachines: otherLabels,
            devices: involvedNames
        });
    } else if (existingLogs.length > 0) {
        existingLogs[existingLogs.length - 1].lastSeenAt = new Date(now);
        if (differentIp) existingLogs[existingLogs.length - 1].differentIp = true;
    }

    const trimmedLogs = existingLogs.slice(-MAX_VIOLATION_LOGS);

    // Nấc 2 (Cảnh cáo trực diện trên AutoCAD): tái phạm >= 3 lần HOẶC >= 2 lần khác IP/Tỉnh
    const showWarningPopup = !isLevel2 && (nextCount >= 3 || (differentIp && nextCount >= 2));

    return {
        isConcurrent: true,
        isLevel2,
        differentIp,
        shouldIncrement,
        nextCount,
        showWarningPopup,
        otherMachines: otherLabels,
        violationPatch: {
            violationLevel: isLevel2 ? 2 : Math.max(Number(customer.violationLevel) || 0, 1),
            concurrentViolationCount: nextCount,
            hasDifferentIpViolation: Boolean(customer.hasDifferentIpViolation || differentIp),
            lastViolationAt: new Date(now),
            lastViolationAction: actionTag,
            lastViolationDifferentIp: differentIp,
            lastViolationDevices: involvedDevices,
            recentViolations: trimmedLogs
        }
    };
}

function applyDeviceTelemetry(dev, { machineName, cadVersion, pluginVersion, geo, nowDate, setActive }) {
    if (machineName && machineName !== 'UNKNOWN_PC') dev.machineName = machineName;
    if (cadVersion) dev.cadVersion = cadVersion;
    if (pluginVersion) dev.pluginVersion = pluginVersion;
    if (geo.ip) dev.lastIp = geo.ip;
    if (geo.location) dev.lastCity = geo.location;
    if (setActive) {
        dev.sessionActive = true;
        dev.lastHeartbeatAt = nowDate;
    }
}

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, message: 'Chỉ chấp nhận phương thức POST.' });
    }

    try {
        const body = parseJsonBody(req);
        const mode = String(body.mode || 'activate').trim().toLowerCase();
        const plan = String(body.plan || '').trim().toLowerCase();
        const email = String(body.email || '').trim().toLowerCase();
        const hwid = String(body.hwid || '').trim().toUpperCase();
        const machineName = String(body.machineName || 'UNKNOWN_PC').trim().slice(0, 64);
        const otp = String(body.otp || '').trim();
        const cadVersion = String(body.cadVersion || '').trim().slice(0, 24);
        const pluginVersion = String(body.pluginVersion || '').trim().slice(0, 24);
        const cmdStats = sanitizeCommandStats(body.commandStats);
        const geo = extractClientGeo(req);

        if (!hwid) {
            return res.status(400).json({ success: false, message: 'Thiếu mã phần cứng (HWID).' });
        }

        const db = await getDb();
        const config = await getSystemConfig(db);
        const windowMs = config.concurrentWindowMinutes * 60 * 1000;

        const customers = db.collection('customers');
        const usedTrials = db.collection('used_trials');
        const trialOtps = db.collection('trial_otps');
        const bannedHwids = db.collection('banned_hwids');
        const now = Date.now();
        const nowDate = new Date(now);
        const isPaidPlan = plan === 'pro' || plan === 'lifetime';

        // ============================================================
        // 0A. LOGOUT KHI ĐÓNG AUTOCAD — GIẢI PHÓNG PHIÊN + GOM THỐNG KÊ LỆNH
        // ============================================================
        if (mode === 'logout') {
            if (email && email !== 'trial') {
                const customer = await customers.findOne({ email });
                if (customer) {
                    const devices = Array.isArray(customer.devices) ? customer.devices : [];
                    const idx = devices.findIndex((d) => String(d.hwid || '').toUpperCase() === hwid);
                    if (idx !== -1) {
                        devices[idx].sessionActive = false;
                        devices[idx].lastHeartbeatAt = null;
                        devices[idx].lastLogoutAt = nowDate;
                        if (cadVersion) devices[idx].cadVersion = cadVersion;
                        if (pluginVersion) devices[idx].pluginVersion = pluginVersion;
                        if (geo.ip) devices[idx].lastIp = geo.ip;
                        if (geo.location) devices[idx].lastCity = geo.location;

                        const setDoc = { devices, updatedAt: nowDate };
                        if (cmdStats) {
                            setDoc.commandStats = mergeCommandStats(customer.commandStats, cmdStats);
                        }
                        await customers.updateOne({ _id: customer._id }, { $set: setDoc });
                    }
                    return res.status(200).json({ success: true, status: 'LOGGED_OUT' });
                }

                if (isPaidPlan) {
                    return res.status(200).json({ success: true, status: 'LOGGED_OUT' });
                }
            }

            const trial = await usedTrials.findOne({ hwid });
            if (trial) {
                const setDoc = { sessionActive: false, lastHeartbeatAt: null, lastLogoutAt: nowDate };
                if (cmdStats) setDoc.commandStats = mergeCommandStats(trial.commandStats, cmdStats);
                await usedTrials.updateOne({ _id: trial._id }, { $set: setDoc });
            }
            return res.status(200).json({ success: true, status: 'LOGGED_OUT' });
        }

        // ============================================================
        // 0B. KIỂM TRA BLACKLIST HWID (NẤC 4 — CẤM PHẦN CỨNG VĨNH VIỄN)
        // ============================================================
        const banned = await bannedHwids.findOne({ hwid });
        if (banned) {
            return res.status(403).json({
                success: false,
                revoked: true,
                status: 'HWID_BANNED',
                zalo: ZALO_PHONE,
                message: `Thiết bị này đã bị cấm sử dụng phần mềm TTFL${banned.reason ? ' (' + banned.reason + ')' : ''}.\nMọi thắc mắc vui lòng liên hệ Zalo ${ZALO_PHONE}.`
            });
        }

        // ============================================================
        // 0C. HEARTBEAT PING — PHÁT HIỆN SONG SONG & TELEMETRY
        // ============================================================
        if (mode === 'heartbeat') {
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
                            message: `Bản quyền của bạn đã hết hạn. Liên hệ Zalo ${ZALO_PHONE} để gia hạn!`
                        });
                    }

                    const devices = Array.isArray(customer.devices) ? customer.devices : [];
                    const idx = devices.findIndex((d) => String(d.hwid || '').toUpperCase() === hwid);
                    if (idx === -1) {
                        return res.status(403).json({
                            success: false,
                            revoked: true,
                            message: `Máy tính này đã bị gỡ khỏi tài khoản ${email}.`
                        });
                    }

                    const currentName = (machineName && machineName !== 'UNKNOWN_PC')
                        ? machineName
                        : (devices[idx].machineName || 'PC');

                    const check = inspectConcurrency(customer, devices, hwid, currentName, geo, now, windowMs);

                    if (check.isConcurrent && check.isLevel2) {
                        const patch = { ...check.violationPatch, updatedAt: nowDate };
                        if (cmdStats) patch.commandStats = mergeCommandStats(customer.commandStats, cmdStats);
                        await customers.updateOne({ _id: customer._id }, { $set: patch });

                        if (check.shouldIncrement) {
                            const loc = geo.location || geo.ip || 'N/A';
                            await notifyAdminChannels(db, {
                                title: `Chặn song song Mức 2: ${email}`,
                                body: `Máy bị chặn: ${currentName} (${loc}) • Đang chạy: ${check.otherMachines.join(', ')} • Lần ${check.nextCount}${check.differentIp ? ' [KHÁC IP]' : ''}`,
                                telegramText:
                                    `[TTFL CHẶN MỨC 2] ${email}\n` +
                                    `• Máy bị chặn: ${currentName} (${loc})\n` +
                                    `• Máy đang chạy: ${check.otherMachines.join(', ')}\n` +
                                    `• Tổng vi phạm: ${check.nextCount} lần${check.differentIp ? ' [KHÁC IP]' : ''}`,
                                channel: 'ttfl_alert',
                                event: 'block_l2',
                                email
                            });
                        }

                        return res.status(403).json({
                            success: false,
                            revoked: false,
                            concurrentBlocked: true,
                            status: 'CONCURRENT_BLOCKED',
                            violationLevel: 2,
                            otherDevices: check.otherMachines,
                            zalo: ZALO_PHONE,
                            message: `Tài khoản đang được sử dụng trên máy khác (${check.otherMachines.join(', ')}) trong khung ${config.concurrentWindowMinutes} phút.\nVui lòng tắt AutoCAD ở máy kia hoặc liên hệ Zalo ${ZALO_PHONE}!`
                        });
                    }

                    applyDeviceTelemetry(devices[idx], {
                        machineName,
                        cadVersion,
                        pluginVersion,
                        geo,
                        nowDate,
                        setActive: true
                    });

                    const setPayload = { devices, updatedAt: nowDate };
                    if (cmdStats) setPayload.commandStats = mergeCommandStats(customer.commandStats, cmdStats);
                    if (check.isConcurrent && check.violationPatch) {
                        Object.assign(setPayload, check.violationPatch);
                    }

                    await customers.updateOne({ _id: customer._id }, { $set: setPayload });

                    if (check.isConcurrent && check.shouldIncrement) {
                        const loc = geo.location || geo.ip || 'N/A';
                        await notifyAdminChannels(db, {
                            title: `Cảnh báo song song Mức 1: ${email}`,
                            body: `Máy mới: ${currentName} (${loc}) • Trùng: ${check.otherMachines.join(', ')} • Lần ${check.nextCount}${check.differentIp ? ' [KHÁC IP]' : ''}`,
                            telegramText:
                                `[TTFL CẢNH BÁO MỨC 1] ${email}\n` +
                                `• Máy mới: ${currentName} (${loc})\n` +
                                `• Máy trùng: ${check.otherMachines.join(', ')}\n` +
                                `• Tổng vi phạm: ${check.nextCount} lần${check.differentIp ? ' [KHÁC IP/TỈNH]' : ''}`,
                            channel: 'ttfl_alert',
                            event: 'warn_l1',
                            email
                        });
                    }

                    const warnMsg = check.showWarningPopup
                        ? `CẢNH BÁO BẢN QUYỀN TTFL:\nPhát hiện tài khoản đang mở cùng lúc trên máy khác (${check.otherMachines.join(', ')}).\nHệ thống đã ghi nhận lần thứ ${check.nextCount}. Vui lòng không chia sẻ tài khoản để tránh bị khóa tự động!`
                        : '';

                    return res.status(200).json({
                        success: true,
                        status: check.isConcurrent ? 'CONCURRENT_WARN' : 'OK',
                        concurrentWarning: check.isConcurrent,
                        showWarningPopup: Boolean(check.showWarningPopup),
                        violationLevel: check.isConcurrent ? 1 : 0,
                        otherDevices: check.otherMachines || [],
                        message: warnMsg,
                        windowMinutes: config.concurrentWindowMinutes,
                        serverTime: now
                    });
                }

                // Chặn rớt xuống nhánh used_trials nếu tài khoản trả phí đã bị xóa
                if (isPaidPlan) {
                    return res.status(403).json({
                        success: false,
                        revoked: true,
                        status: 'ACCOUNT_DELETED',
                        message: `Tài khoản bản quyền ${email} đã bị xóa hoặc không còn tồn tại trên hệ thống. Liên hệ Zalo ${ZALO_PHONE}.`
                    });
                }
            }

            // Heartbeat cho máy đang dùng thử
            const trial = await usedTrials.findOne({ hwid });
            if (!trial) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    message: `Không tìm thấy thông tin bản quyền. Liên hệ Zalo ${ZALO_PHONE}.`
                });
            }
            if (trial.isRevoked === true) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    status: 'TRIAL_REVOKED',
                    message: `Phiên dùng thử trên máy này đã bị tạm khóa. Liên hệ Zalo ${ZALO_PHONE}.`
                });
            }
            if (now > new Date(trial.expiresAt).getTime()) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    status: 'TRIAL_EXPIRED',
                    message: `Đã hết hạn dùng thử. Liên hệ Zalo ${ZALO_PHONE} để mua bản quyền!`
                });
            }

            const trialSet = {
                sessionActive: true,
                lastHeartbeatAt: nowDate,
                ...(cadVersion ? { cadVersion } : {}),
                ...(pluginVersion ? { pluginVersion } : {}),
                ...(geo.ip ? { lastIp: geo.ip } : {}),
                ...(geo.location ? { lastCity: geo.location } : {})
            };
            if (cmdStats) trialSet.commandStats = mergeCommandStats(trial.commandStats, cmdStats);

            await usedTrials.updateOne({ _id: trial._id }, { $set: trialSet });
            return res.status(200).json({ success: true, status: 'TRIAL_OK', serverTime: now });
        }

        // ============================================================
        // 1. DÙNG THỬ BẰNG @GMAIL.COM + OTP (KHÓA KÉP HWID & GMAIL)
        // ============================================================
        if (mode === 'trial') {
            const existingTrialByHwid = await usedTrials.findOne({ hwid });
            if (existingTrialByHwid) {
                if (existingTrialByHwid.isRevoked === true) {
                    return res.status(403).json({
                        success: false,
                        status: 'TRIAL_REVOKED',
                        zalo: ZALO_PHONE,
                        message: `Phiên dùng thử trên máy tính này đã bị khóa.\nVui lòng liên hệ Zalo ${ZALO_PHONE} để được hỗ trợ!`
                    });
                }

                const trialExpMs = new Date(existingTrialByHwid.expiresAt).getTime();
                if (now < trialExpMs) {
                    const daysLeft = Math.max(1, Math.ceil((trialExpMs - now) / DAY_MS));
                    await usedTrials.updateOne(
                        { _id: existingTrialByHwid._id },
                        {
                            $set: {
                                sessionActive: true,
                                lastSyncAt: nowDate,
                                lastHeartbeatAt: nowDate,
                                machineName,
                                ...(cadVersion ? { cadVersion } : {}),
                                ...(pluginVersion ? { pluginVersion } : {}),
                                ...(geo.ip ? { lastIp: geo.ip } : {}),
                                ...(geo.location ? { lastCity: geo.location } : {})
                            },
                            $inc: { launchCount: 1 }
                        }
                    );
                    const ticket = signTicket({
                        plan: 'trial',
                        email: existingTrialByHwid.email || 'TRIAL',
                        hwid,
                        realExpirationMs: trialExpMs,
                        offlineDays: config.offlineDays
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

            const currentTrialDays = config.trialDays;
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

            const paidCustomer = await customers.findOne({ email });
            if (paidCustomer) {
                return res.status(400).json({
                    success: false,
                    message: `Gmail "${email}" đã có bản quyền chính thức. Vui lòng bấm nút "Kích hoạt bản quyền" thay vì dùng thử!`
                });
            }

            const existingTrialByEmail = await usedTrials.findOne({ canonicalEmail });
            if (existingTrialByEmail) {
                return res.status(403).json({
                    success: false,
                    status: 'TRIAL_EMAIL_USED',
                    zalo: ZALO_PHONE,
                    message: `Gmail "${email}" đã từng kích hoạt dùng thử trên máy khác (${existingTrialByEmail.machineName || 'PC'}).\nVui lòng liên hệ Zalo ${ZALO_PHONE} để mua bản quyền chính thức!`
                });
            }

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
                await sendOtpEmail(email, otpCode, machineName, true, currentTrialDays);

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
                cadVersion,
                pluginVersion,
                lastIp: geo.ip,
                lastCity: geo.location,
                commandStats: {},
                note: '',
                isRevoked: false,
                sessionActive: true,
                startedAt: nowDate,
                expiresAt,
                lastSyncAt: nowDate,
                lastHeartbeatAt: nowDate,
                launchCount: 1
            });
            await trialOtps.deleteOne({ hwid }).catch(() => {});

            const loc = geo.location || geo.ip || 'N/A';
            await notifyAdminChannels(db, {
                title: `Dùng thử mới (${currentTrialDays} ngày)`,
                body: `${email}\nMáy: ${machineName} (${loc}) • CAD ${cadVersion || '?'}`,
                telegramText:
                    `[TTFL DÙNG THỬ MỚI] ${email}\n` +
                    `• Máy: ${machineName} (${loc})\n` +
                    `• Môi trường: CAD ${cadVersion || '?'} • TTFL ${pluginVersion || '?'}\n` +
                    `• Hạn thử: ${currentTrialDays} ngày`,
                channel: 'ttfl_license',
                event: 'trial',
                email
            });

            const ticket = signTicket({
                plan: 'trial',
                email,
                hwid,
                realExpirationMs: expiresAt.getTime(),
                offlineDays: config.offlineDays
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
        // 2. GIA HẠN NGẦM VÉ OFFLINE + KIỂM TRA SONG SONG + TELEMETRY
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

                    const currentName = (machineName && machineName !== 'UNKNOWN_PC')
                        ? machineName
                        : (devices[idx].machineName || 'PC');
                    const check = inspectConcurrency(customer, devices, hwid, currentName, geo, now, windowMs);

                    if (check.isConcurrent && check.isLevel2) {
                        await customers.updateOne(
                            { _id: customer._id },
                            { $set: { ...check.violationPatch, updatedAt: nowDate } }
                        );
                        if (check.shouldIncrement) {
                            const loc = geo.location || geo.ip || 'N/A';
                            await notifyAdminChannels(db, {
                                title: `Chặn song song Mức 2: ${email}`,
                                body: `Máy bị chặn: ${currentName} (${loc}) • Đang chạy: ${check.otherMachines.join(', ')} • Lần ${check.nextCount}`,
                                channel: 'ttfl_alert',
                                event: 'block_l2',
                                email
                            });
                        }
                        return res.status(403).json({
                            success: false,
                            revoked: false,
                            concurrentBlocked: true,
                            status: 'CONCURRENT_BLOCKED',
                            violationLevel: 2,
                            otherDevices: check.otherMachines,
                            zalo: ZALO_PHONE,
                            message: `Tài khoản đang hoạt động trên máy khác (${check.otherMachines.join(', ')}) trong khung ${config.concurrentWindowMinutes} phút.\nVui lòng tắt AutoCAD ở máy kia hoặc liên hệ Zalo ${ZALO_PHONE}!`
                        });
                    }

                    devices[idx].lastSyncAt = nowDate;
                    devices[idx].launchCount = (Number(devices[idx].launchCount) || 0) + 1;
                    applyDeviceTelemetry(devices[idx], {
                        machineName,
                        cadVersion,
                        pluginVersion,
                        geo,
                        nowDate,
                        setActive: true
                    });

                    const setPayload = { devices, updatedAt: nowDate };
                    if (cmdStats) setPayload.commandStats = mergeCommandStats(customer.commandStats, cmdStats);
                    if (check.isConcurrent && check.violationPatch) {
                        Object.assign(setPayload, check.violationPatch);
                    }

                    await customers.updateOne(
                        { _id: customer._id },
                        {
                            $set: setPayload,
                            $inc: { launchCount: 1 }
                        }
                    );

                    if (check.isConcurrent && check.shouldIncrement) {
                        const loc = geo.location || geo.ip || 'N/A';
                        await notifyAdminChannels(db, {
                            title: `Cảnh báo song song Mức 1: ${email}`,
                            body: `Máy mới: ${currentName} (${loc}) • Trùng: ${check.otherMachines.join(', ')} • Lần ${check.nextCount}`,
                            channel: 'ttfl_alert',
                            event: 'warn_l1',
                            email
                        });
                    }

                    const effectiveOfflineDays = resolveEffectiveOfflineDays(customer, config.offlineDays);
                    const ticket = signTicket({
                        plan: realExpMs === null ? 'lifetime' : 'pro',
                        email,
                        hwid,
                        realExpirationMs: realExpMs,
                        offlineDays: effectiveOfflineDays
                    });

                    const warnMsg = check.showWarningPopup
                        ? `CẢNH BÁO BẢN QUYỀN TTFL:\nPhát hiện tài khoản đang mở cùng lúc trên máy khác (${check.otherMachines.join(', ')}).\nHệ thống đã ghi nhận lần thứ ${check.nextCount}. Vui lòng không chia sẻ tài khoản!`
                        : '';

                    return res.status(200).json({
                        success: true,
                        concurrentWarning: check.isConcurrent,
                        showWarningPopup: Boolean(check.showWarningPopup),
                        violationLevel: check.isConcurrent ? 1 : 0,
                        otherDevices: check.otherMachines || [],
                        message: warnMsg,
                        serverTime: now,
                        ...ticket
                    });
                }

                // Chặn rớt xuống nhánh used_trials nếu tài khoản trả phí đã bị xóa
                if (isPaidPlan) {
                    return res.status(403).json({
                        success: false,
                        revoked: true,
                        status: 'ACCOUNT_DELETED',
                        message: `Tài khoản bản quyền ${email} đã bị xóa hoặc không còn tồn tại trên hệ thống. Liên hệ Zalo ${ZALO_PHONE}.`
                    });
                }
            }

            const trial = await usedTrials.findOne({ hwid });
            if (!trial) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    message: `Không tìm thấy thông tin bản quyền hoặc dùng thử. Liên hệ Zalo ${ZALO_PHONE}.`
                });
            }

            if (trial.isRevoked === true) {
                return res.status(403).json({
                    success: false,
                    revoked: true,
                    status: 'TRIAL_REVOKED',
                    message: `Phiên dùng thử trên máy này đã bị tạm khóa. Liên hệ Zalo ${ZALO_PHONE}.`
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

            const trialSet = {
                sessionActive: true,
                lastSyncAt: nowDate,
                lastHeartbeatAt: nowDate,
                ...(machineName !== 'UNKNOWN_PC' ? { machineName } : {}),
                ...(cadVersion ? { cadVersion } : {}),
                ...(pluginVersion ? { pluginVersion } : {}),
                ...(geo.ip ? { lastIp: geo.ip } : {}),
                ...(geo.location ? { lastCity: geo.location } : {})
            };
            if (cmdStats) trialSet.commandStats = mergeCommandStats(trial.commandStats, cmdStats);

            await usedTrials.updateOne(
                { _id: trial._id },
                { $set: trialSet, $inc: { launchCount: 1 } }
            );

            const ticket = signTicket({
                plan: 'trial',
                email: trial.email || 'TRIAL',
                hwid,
                realExpirationMs: trialExpMs,
                offlineDays: config.offlineDays
            });
            return res.status(200).json({ success: true, serverTime: now, ...ticket });
        }

        // ============================================================
        // 3. KÍCH HOẠT BẢN QUYỀN CHÍNH THỨC (GMAIL + OTP)
        // ============================================================
        if (!email || !email.includes('@') || !email.includes('.')) {
            return res.status(400).json({ success: false, message: 'Vui lòng nhập địa chỉ Gmail hợp lệ!' });
        }

        const customer = await customers.findOne({ email });
        if (!customer) {
            const trialHint = config.trialDays > 0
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
        const effectiveOfflineDays = resolveEffectiveOfflineDays(customer, config.offlineDays);

        if (existingIdx !== -1) {
            const check = inspectConcurrency(customer, devices, hwid, machineName, geo, now, windowMs);
            if (check.isConcurrent && check.isLevel2) {
                await customers.updateOne(
                    { _id: customer._id },
                    { $set: { ...check.violationPatch, updatedAt: nowDate } }
                );
                return res.status(403).json({
                    success: false,
                    concurrentBlocked: true,
                    status: 'CONCURRENT_BLOCKED',
                    violationLevel: 2,
                    otherDevices: check.otherMachines,
                    zalo: ZALO_PHONE,
                    message: `Tài khoản đang được sử dụng trên máy khác (${check.otherMachines.join(', ')}) trong khung ${config.concurrentWindowMinutes} phút.\nVui lòng tắt AutoCAD ở máy kia hoặc liên hệ Zalo ${ZALO_PHONE}!`
                });
            }

            devices[existingIdx].lastSyncAt = nowDate;
            devices[existingIdx].launchCount = (Number(devices[existingIdx].launchCount) || 0) + 1;
            applyDeviceTelemetry(devices[existingIdx], {
                machineName,
                cadVersion,
                pluginVersion,
                geo,
                nowDate,
                setActive: true
            });

            const setPayload = { devices, updatedAt: nowDate };
            if (check.isConcurrent && check.violationPatch) {
                Object.assign(setPayload, check.violationPatch);
            }

            await customers.updateOne(
                { _id: customer._id },
                { $set: setPayload, $inc: { launchCount: 1 } }
            );

            const ticket = signTicket({
                plan: realExpMs === null ? 'lifetime' : 'pro',
                email,
                hwid,
                realExpirationMs: realExpMs,
                offlineDays: effectiveOfflineDays
            });
            return res.status(200).json({ success: true, serverTime: now, ...ticket });
        }

        if (devices.length >= maxDevices) {
            const names = devices.map((d) => d.machineName || 'PC');
            const loc = geo.location || geo.ip || 'N/A';
            await notifyAdminChannels(db, {
                title: `Vượt giới hạn máy: ${email}`,
                body: `Thử kích hoạt trên ${machineName} (${loc}) nhưng đã đủ ${maxDevices}/${maxDevices} máy (${names.join(', ')}).`,
                channel: 'ttfl_alert',
                event: 'device_limit',
                email
            });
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
            cadVersion,
            pluginVersion,
            lastIp: geo.ip,
            lastCity: geo.location,
            sessionActive: true,
            activatedAt: nowDate,
            lastSyncAt: nowDate,
            lastHeartbeatAt: nowDate,
            launchCount: 1
        };

        const check = inspectConcurrency(customer, devices, hwid, machineName, geo, now, windowMs);
        const extraSet = { pendingOtp: null, updatedAt: nowDate };
        if (check.isConcurrent && check.violationPatch) {
            Object.assign(extraSet, check.violationPatch);
        }

        const writeRes = await customers.updateOne(
            {
                _id: customer._id,
                $expr: { $lt: [{ $size: { $ifNull: ['$devices', []] } }, maxDevices] }
            },
            {
                $push: { devices: newDevice },
                $set: extraSet,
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

        const planLabel = realExpMs === null ? 'Vĩnh viễn' : 'Bản quyền Pro';
        const usedSlots = devices.length + 1;
        const loc = geo.location || geo.ip || 'N/A';
        await notifyAdminChannels(db, {
            title: `Kích hoạt bản quyền (${planLabel})`,
            body: `${email}${customer.name ? ' - ' + customer.name : ''}\nMáy: ${machineName} (${loc}) • Slot ${usedSlots}/${maxDevices}`,
            telegramText:
                `[TTFL KÍCH HOẠT BẢN QUYỀN] ${email}${customer.name ? ' (' + customer.name + ')' : ''}\n` +
                `• Gói: ${planLabel} • Slot máy: ${usedSlots}/${maxDevices}\n` +
                `• Máy mới: ${machineName} (${loc})\n` +
                `• Môi trường: CAD ${cadVersion || '?'} • TTFL ${pluginVersion || '?'}`,
            channel: 'ttfl_license',
            event: 'activate',
            email
        });

        const ticket = signTicket({
            plan: realExpMs === null ? 'lifetime' : 'pro',
            email,
            hwid,
            realExpirationMs: realExpMs,
            offlineDays: effectiveOfflineDays
        });
        return res.status(200).json({ success: true, serverTime: now, ...ticket });

    } catch (err) {
        console.error('[TTFL V2 Activate Error]', err);
        return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
    }
};
