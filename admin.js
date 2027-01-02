const { ObjectId } = require('mongodb');
const {
    DAY_MS,
    getDb,
    getSystemConfig,
    resolveEffectiveOfflineDays,
    parseJsonBody,
    verifyAdminPassword,
    verifyAdminPasswordString,
    endOfVnDayFromNow,
    saveAdminPushToken,
    sendPushAlert
} = require('../lib/core');

function parseExpiryFromBody(body) {
    if (body.expiryMode === 'lifetime') return null;
    if (body.expiryMode === 'days' && Number(body.days) > 0) {
        return endOfVnDayFromNow(Number(body.days));
    }
    if (body.expiresAtDate) {
        const dt = new Date(`${String(body.expiresAtDate).trim()}T23:59:59+07:00`);
        if (Number.isNaN(dt.getTime())) throw new Error('Ngày hết hạn không hợp lệ!');
        return dt;
    }
    return null;
}

function addVnDays(baseMs, deltaDays) {
    const target = new Date(baseMs + deltaDays * DAY_MS + 7 * 60 * 60 * 1000);
    const yyyy = target.getUTCFullYear();
    const mm = String(target.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(target.getUTCDate()).padStart(2, '0');
    return new Date(`${yyyy}-${mm}-${dd}T23:59:59+07:00`);
}

function getActiveDevicesInWindow(customer, now, windowMs) {
    const devices = Array.isArray(customer.devices) ? customer.devices : [];
    return devices.filter((d) => {
        if (d.sessionActive === false) return false;
        const raw = d.lastHeartbeatAt || d.lastSyncAt;
        if (!raw) return false;
        const ms = new Date(raw).getTime();
        return !Number.isNaN(ms) && (now - ms) <= windowMs;
    });
}

function parseOptionalOfflineDays(val) {
    if (val === '' || val === null || val === undefined) return null;
    const n = Math.floor(Number(val));
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.max(1, Math.min(60, n));
}

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (!verifyAdminPassword(req)) {
        return res.status(401).json({ success: false, message: 'Sai mật khẩu quản trị!' });
    }

    try {
        const db = await getDb();
        const customers = db.collection('customers');
        const usedTrials = db.collection('used_trials');
        const trialOtps = db.collection('trial_otps');
        const bannedHwids = db.collection('banned_hwids');
        const settings = db.collection('settings');

        // ============================================================
        // GET: LẤY DỮ LIỆU KHÁCH HÀNG, DÙNG THỬ, VI PHẠM, BLACKLIST & CẤU HÌNH
        // ============================================================
        if (req.method === 'GET') {
            const isExport = String(req.query.export || '').trim().toLowerCase() === 'all';
            const q = isExport ? '' : String(req.query.q || '').trim();
            const customerFilter = {};
            const trialFilter = {};
            const banFilter = {};

            if (q) {
                const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const regex = new RegExp(escaped, 'i');
                customerFilter.$or = [
                    { email: regex },
                    { name: regex },
                    { phone: regex },
                    { note: regex },
                    { 'devices.machineName': regex },
                    { 'devices.hwid': regex },
                    { 'devices.lastCity': regex },
                    { 'devices.lastIp': regex }
                ];
                trialFilter.$or = [
                    { email: regex },
                    { machineName: regex },
                    { hwid: regex },
                    { note: regex },
                    { lastCity: regex },
                    { lastIp: regex }
                ];
                banFilter.$or = [
                    { hwid: regex },
                    { email: regex },
                    { machineName: regex },
                    { reason: regex }
                ];
            }

            const now = Date.now();
            const nowDate = new Date(now);
            const soonDate = new Date(now + 7 * DAY_MS);

            const customerCursor = customers.find(customerFilter).sort({ updatedAt: -1 });
            const trialCursor = usedTrials.find(trialFilter).sort({ startedAt: -1 });
            const banCursor = bannedHwids.find(banFilter).sort({ bannedAt: -1 });
            if (!isExport) {
                customerCursor.limit(400);
                trialCursor.limit(250);
                banCursor.limit(200);
            }

            const [
                customerList,
                trialList,
                banList,
                totalCustomers,
                activeCount,
                expiringSoonCount,
                totalTrials,
                bannedCount,
                config
            ] = await Promise.all([
                customerCursor.toArray(),
                trialCursor.toArray(),
                banCursor.toArray(),
                customers.countDocuments({}),
                customers.countDocuments({
                    isRevoked: { $ne: true },
                    $or: [
                        { expiresAt: null },
                        { expiresAt: { $exists: false } },
                        { expiresAt: { $gt: nowDate } }
                    ]
                }),
                customers.countDocuments({
                    isRevoked: { $ne: true },
                    expiresAt: { $gt: nowDate, $lte: soonDate }
                }),
                usedTrials.countDocuments({}),
                bannedHwids.countDocuments({}),
                getSystemConfig(db)
            ]);

            const windowMs = config.concurrentWindowMinutes * 60 * 1000;

            const enrichedCustomers = customerList.map((c) => {
                const activeNow = getActiveDevicesInWindow(c, now, windowMs);
                return {
                    ...c,
                    effectiveOfflineDays: resolveEffectiveOfflineDays(c, config.offlineDays),
                    activeNowCount: activeNow.length,
                    isConcurrentNow: activeNow.length >= 2,
                    activeNowDevices: activeNow.map((d) => ({
                        hwid: d.hwid,
                        machineName: d.machineName || 'PC',
                        ip: d.lastIp || '',
                        location: d.lastCity || '',
                        lastSeenAt: d.lastHeartbeatAt || d.lastSyncAt
                    }))
                };
            });

            const violations = enrichedCustomers
                .filter((c) => (Number(c.concurrentViolationCount) || 0) > 0 || c.isConcurrentNow)
                .sort((a, b) => {
                    if (a.isConcurrentNow !== b.isConcurrentNow) return a.isConcurrentNow ? -1 : 1;
                    if (Boolean(a.hasDifferentIpViolation) !== Boolean(b.hasDifferentIpViolation)) {
                        return a.hasDifferentIpViolation ? -1 : 1;
                    }
                    const diffCount = (Number(b.concurrentViolationCount) || 0) - (Number(a.concurrentViolationCount) || 0);
                    if (diffCount !== 0) return diffCount;
                    const aTime = a.lastViolationAt ? new Date(a.lastViolationAt).getTime() : 0;
                    const bTime = b.lastViolationAt ? new Date(b.lastViolationAt).getTime() : 0;
                    return bTime - aTime;
                });

            const violationCount = await customers.countDocuments({ concurrentViolationCount: { $gt: 0 } });
            const activeConcurrentCount = violations.filter((v) => v.isConcurrentNow).length;

            return res.status(200).json({
                success: true,
                stats: {
                    totalCustomers,
                    activeCount,
                    expiringSoonCount,
                    totalTrials,
                    violationCount: Math.max(violationCount, violations.length),
                    activeConcurrentCount,
                    bannedCount
                },
                settings: config,
                customers: enrichedCustomers,
                trials: trialList,
                violations,
                bannedHwids: banList
            });
        }

        if (req.method !== 'POST') {
            return res.status(405).json({ success: false, message: 'Method Not Allowed' });
        }

        const body = parseJsonBody(req);
        const action = String(body.action || '').trim();
        const nowDate = new Date();

        // 0A. ĐĂNG KÝ ĐIỆN THOẠI ADMIN NHẬN THÔNG BÁO ĐẨY (FCM)
        if (action === 'register_push_token') {
            const count = await saveAdminPushToken(db, body.token, body.deviceName);
            return res.status(200).json({
                success: true,
                registeredDevices: count,
                message: `Đã đăng ký nhận thông báo đẩy TTFL (${count} thiết bị Admin).`
            });
        }

        // 0B. GỬI THỬ THÔNG BÁO ĐẨY ĐỂ KIỂM TRA KẾT NỐI FIREBASE
        if (action === 'test_push') {
            const result = await sendPushAlert(db, {
                title: 'TTFL Admin đã kết nối thông báo!',
                body: 'Điện thoại này sẽ nhận thông báo ngay khi có người dùng thử, kích hoạt bản quyền hoặc vi phạm song song.',
                channel: 'ttfl_license',
                event: 'test'
            });
            if (result.sent > 0) {
                return res.status(200).json({
                    success: true,
                    message: `Đã gửi thông báo thử tới ${result.sent}/${result.total} thiết bị Admin!`
                });
            }
            return res.status(400).json({
                success: false,
                message: result.error || 'Không gửi được thông báo thử. Kiểm tra lại cấu hình Firebase trên Vercel.'
            });
        }

        // 0. LƯU CẤU HÌNH HỆ THỐNG
        if (action === 'save_settings') {
            const rawTrial = Number(body.trialDays);
            const rawOffline = body.offlineDays !== undefined ? Number(body.offlineDays) : 10;
            const rawWindow = body.concurrentWindowMinutes !== undefined ? Number(body.concurrentWindowMinutes) : 30;

            if (!Number.isFinite(rawTrial) || rawTrial < 0 || rawTrial > 365) {
                return res.status(400).json({ success: false, message: 'Số ngày dùng thử phải từ 0 đến 365!' });
            }
            if (!Number.isFinite(rawOffline) || rawOffline < 1 || rawOffline > 60) {
                return res.status(400).json({ success: false, message: 'Số ngày Offline tối đa phải từ 1 đến 60!' });
            }
            if (!Number.isFinite(rawWindow) || rawWindow < 5 || rawWindow > 120) {
                return res.status(400).json({ success: false, message: 'Cửa sổ phát hiện song song phải từ 5 đến 120 phút!' });
            }

            const trialDays = Math.floor(rawTrial);
            const offlineDays = Math.floor(rawOffline);
            const concurrentWindowMinutes = Math.floor(rawWindow);

            await settings.updateOne(
                { _id: 'config' },
                { $set: { trialDays, offlineDays, concurrentWindowMinutes, updatedAt: nowDate } },
                { upsert: true }
            );

            return res.status(200).json({
                success: true,
                settings: { trialDays, offlineDays, concurrentWindowMinutes },
                message: `Đã lưu cài đặt: Thử ${trialDays}n • Offline ${offlineDays}n • Song song ${concurrentWindowMinutes}p!`
            });
        }

        // 1. THÊM HOẶC SỬA KHÁCH HÀNG CHÍNH THỨC
        if (action === 'save_customer') {
            const id = body.id ? String(body.id).trim() : '';
            const email = String(body.email || '').trim().toLowerCase();
            const name = String(body.name || '').trim();
            const phone = String(body.phone || '').trim();
            const note = String(body.note || '').trim();
            const maxDevices = Math.max(1, Math.min(20, Math.floor(Number(body.maxDevices) || 2)));
            const customOfflineDays = parseOptionalOfflineDays(body.customOfflineDays);
            const blockConcurrent = Boolean(body.blockConcurrent);

            if (!email || !email.includes('@')) {
                return res.status(400).json({ success: false, message: 'Gmail không hợp lệ!' });
            }

            const expiresAt = parseExpiryFromBody(body);

            if (id) {
                const objId = new ObjectId(id);
                const dup = await customers.findOne({ email, _id: { $ne: objId } });
                if (dup) {
                    return res.status(409).json({ success: false, message: 'Gmail này đã thuộc khách hàng khác!' });
                }

                await customers.updateOne(
                    { _id: objId },
                    {
                        $set: {
                            email,
                            name,
                            phone,
                            note,
                            maxDevices,
                            customOfflineDays,
                            expiresAt,
                            blockConcurrent,
                            updatedAt: nowDate
                        }
                    }
                );
                return res.status(200).json({ success: true, message: 'Đã cập nhật thông tin khách hàng!' });
            }

            const existed = await customers.findOne({ email });
            if (existed) {
                return res.status(409).json({ success: false, message: 'Gmail này đã tồn tại trong danh sách!' });
            }

            await customers.insertOne({
                email,
                name,
                phone,
                note,
                maxDevices,
                customOfflineDays,
                expiresAt,
                isRevoked: false,
                blockConcurrent,
                violationLevel: 0,
                concurrentViolationCount: 0,
                hasDifferentIpViolation: false,
                lastViolationAt: null,
                lastViolationAction: '',
                lastViolationDevices: [],
                recentViolations: [],
                commandStats: {},
                devices: [],
                pendingOtp: null,
                launchCount: 0,
                createdAt: nowDate,
                updatedAt: nowDate
            });

            return res.status(200).json({ success: true, message: 'Đã cấp quyền thành công cho ' + email });
        }

        // 2. NÂNG CẤP 1 CHẠM TỪ DÙNG THỬ -> KHÁCH TRẢ TIỀN
        if (action === 'upgrade_trial') {
            const trialId = String(body.trialId || '').trim();
            const trial = await usedTrials.findOne({ _id: new ObjectId(trialId) });
            if (!trial) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi dùng thử.' });
            }

            const email = String(body.email || trial.email || '').trim().toLowerCase();
            const name = String(body.name || '').trim();
            const phone = String(body.phone || '').trim();
            const note = String(body.note || '').trim();
            const maxDevices = Math.max(1, Math.min(20, Math.floor(Number(body.maxDevices) || 2)));
            const customOfflineDays = parseOptionalOfflineDays(body.customOfflineDays);
            const blockConcurrent = Boolean(body.blockConcurrent);
            const expiresAt = parseExpiryFromBody(body);

            if (!email || !email.includes('@')) {
                return res.status(400).json({ success: false, message: 'Gmail không hợp lệ!' });
            }

            const existed = await customers.findOne({ email });
            if (existed) {
                return res.status(409).json({ success: false, message: 'Gmail này đã có trong danh sách khách chính thức!' });
            }

            const trialDevice = {
                hwid: trial.hwid,
                machineName: trial.machineName || 'PC',
                cadVersion: trial.cadVersion || '',
                pluginVersion: trial.pluginVersion || '',
                lastIp: trial.lastIp || '',
                lastCity: trial.lastCity || '',
                sessionActive: trial.sessionActive !== false,
                activatedAt: trial.startedAt || nowDate,
                lastSyncAt: trial.lastSyncAt || nowDate,
                lastHeartbeatAt: trial.lastHeartbeatAt || trial.lastSyncAt || nowDate,
                launchCount: Number(trial.launchCount) || 1
            };

            await customers.insertOne({
                email,
                name,
                phone,
                note,
                maxDevices,
                customOfflineDays,
                expiresAt,
                isRevoked: false,
                blockConcurrent,
                violationLevel: 0,
                concurrentViolationCount: 0,
                hasDifferentIpViolation: false,
                lastViolationAt: null,
                lastViolationAction: '',
                lastViolationDevices: [],
                recentViolations: [],
                commandStats: trial.commandStats || {},
                devices: [trialDevice],
                pendingOtp: null,
                launchCount: trialDevice.launchCount,
                createdAt: nowDate,
                updatedAt: nowDate
            });

            await usedTrials.deleteOne({ _id: trial._id });
            await trialOtps.deleteOne({ hwid: trial.hwid }).catch(() => {});

            return res.status(200).json({
                success: true,
                message: `Đã nâng cấp ${email} lên bản quyền chính thức (gắn sẵn máy ${trialDevice.machineName})!`
            });
        }

        // 2B. CỘNG HOẶC TRỪ NGÀY CHO 1 MÁY DÙNG THỬ
        if (action === 'extend_trial' || action === 'adjust_trial_days') {
            const id = String(body.id || '').trim();
            const deltaDays = Math.trunc(Number(body.days) || 0);
            if (!deltaDays || deltaDays < -365 || deltaDays > 365) {
                return res.status(400).json({ success: false, message: 'Nhập số ngày từ -365 đến +365 (khác 0)!' });
            }

            const trial = await usedTrials.findOne({ _id: new ObjectId(id) });
            if (!trial) return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi dùng thử.' });

            const curExpMs = trial.expiresAt ? new Date(trial.expiresAt).getTime() : Date.now();
            const baseMs = deltaDays > 0 ? Math.max(curExpMs, Date.now()) : curExpMs;
            const newExp = addVnDays(baseMs, deltaDays);

            await usedTrials.updateOne(
                { _id: trial._id },
                { $set: { expiresAt: newExp, ...(deltaDays > 0 ? { isRevoked: false } : {}) } }
            );
            const verb = deltaDays > 0 ? `cộng thêm ${deltaDays}` : `trừ bớt ${Math.abs(deltaDays)}`;
            return res.status(200).json({
                success: true,
                message: `Đã ${verb} ngày dùng thử cho ${trial.email || trial.machineName}!`
            });
        }

        // 2C. SỬA THÔNG TIN DÙNG THỬ
        if (action === 'edit_trial') {
            const id = String(body.id || '').trim();
            const trial = await usedTrials.findOne({ _id: new ObjectId(id) });
            if (!trial) return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi dùng thử.' });

            const updateDoc = {
                note: String(body.note || '').trim(),
                isRevoked: Boolean(body.isRevoked)
            };
            if (body.expiresAtDate) {
                const dt = new Date(`${String(body.expiresAtDate).trim()}T23:59:59+07:00`);
                if (Number.isNaN(dt.getTime())) {
                    return res.status(400).json({ success: false, message: 'Ngày hết hạn không hợp lệ!' });
                }
                updateDoc.expiresAt = dt;
            }

            await usedTrials.updateOne({ _id: trial._id }, { $set: updateDoc });
            return res.status(200).json({ success: true, message: 'Đã cập nhật thông tin máy dùng thử!' });
        }

        // 2D. KHÓA / MỞ KHÓA 1 MÁY DÙNG THỬ
        if (action === 'toggle_trial_revoke') {
            const id = String(body.id || '').trim();
            const isRevoked = Boolean(body.isRevoked);
            await usedTrials.updateOne({ _id: new ObjectId(id) }, { $set: { isRevoked } });
            return res.status(200).json({
                success: true,
                message: isRevoked ? 'Đã khóa phiên dùng thử này!' : 'Đã mở khóa lại phiên dùng thử!'
            });
        }

        // 3. XÓA / RESET 1 MÁY DÙNG THỬ
        if (action === 'delete_trial') {
            const id = String(body.id || '').trim();
            const trial = await usedTrials.findOne({ _id: new ObjectId(id) });
            if (trial) {
                await usedTrials.deleteOne({ _id: trial._id });
                await trialOtps.deleteOne({ hwid: trial.hwid }).catch(() => {});
            }
            return res.status(200).json({ success: true, message: 'Đã xóa lịch sử dùng thử của máy này!' });
        }

        // 4. GIA HẠN / CỘNG-TRỪ NGÀY KHÁCH HÀNG
        if (action === 'extend' || action === 'adjust_customer_days') {
            const id = String(body.id || '').trim();
            const customer = await customers.findOne({ _id: new ObjectId(id) });
            if (!customer) return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng.' });

            let newExp = null;
            let msg = 'Đã cập nhật hạn bản quyền!';

            if (body.lifetime === true) {
                newExp = null;
                msg = 'Đã chuyển tài khoản sang VĨNH VIỄN!';
            } else {
                const deltaDays = Math.trunc(Number(body.days) || 0);
                if (!deltaDays || deltaDays < -3650 || deltaDays > 3650) {
                    return res.status(400).json({ success: false, message: 'Số ngày cộng/trừ không hợp lệ!' });
                }
                const curExpMs = customer.expiresAt ? new Date(customer.expiresAt).getTime() : Date.now();
                const baseMs = deltaDays > 0 ? Math.max(curExpMs, Date.now()) : curExpMs;
                newExp = addVnDays(baseMs, deltaDays);
                msg = deltaDays > 0
                    ? `Đã cộng thêm ${deltaDays} ngày bản quyền!`
                    : `Đã trừ bớt ${Math.abs(deltaDays)} ngày bản quyền!`;
            }

            await customers.updateOne(
                { _id: customer._id },
                {
                    $set: {
                        expiresAt: newExp,
                        ...(body.lifetime === true || Number(body.days) > 0 ? { isRevoked: false } : {}),
                        updatedAt: nowDate
                    }
                }
            );
            return res.status(200).json({ success: true, message: msg });
        }

        // 4B. PHẠT KHÁCH HÀNG VI PHẠM (NẤC 3 — TRỪ NGÀY + BẬT MỨC 2 ÉP OFFLINE 1N + HẠ CÒN 1 MÁY)
        if (action === 'penalize_customer') {
            const id = String(body.id || '').trim();
            const customer = await customers.findOne({ _id: new ObjectId(id) });
            if (!customer) return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng.' });

            const deductDays = Math.max(0, Math.min(3650, Math.floor(Number(body.deductDays) || 0)));
            const enableLevel2 = Boolean(body.enableLevel2);
            const limitOneDevice = Boolean(body.limitOneDevice);
            const reason = String(body.reason || 'Vi phạm chia sẻ tài khoản').trim();

            const setDoc = { updatedAt: nowDate };
            const summary = [];

            if (deductDays > 0 && customer.expiresAt) {
                const curExpMs = new Date(customer.expiresAt).getTime();
                setDoc.expiresAt = addVnDays(curExpMs, -deductDays);
                summary.push(`trừ ${deductDays} ngày`);
            }
            if (enableLevel2) {
                setDoc.blockConcurrent = true;
                setDoc.violationLevel = 2;
                summary.push('bật Mức 2 (ép Offline 1 ngày)');
            }
            if (limitOneDevice) {
                setDoc.maxDevices = 1;
                summary.push('hạ còn 1 máy');
            }

            const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
            const stamp = `${String(vn.getUTCDate()).padStart(2, '0')}/${String(vn.getUTCMonth() + 1).padStart(2, '0')}/${vn.getUTCFullYear()}`;
            const penaltyTag = `[Phạt ${stamp}: ${reason}${summary.length ? ' — ' + summary.join(', ') : ''}]`;
            setDoc.note = customer.note ? `${customer.note}\n${penaltyTag}` : penaltyTag;

            await customers.updateOne({ _id: customer._id }, { $set: setDoc });
            return res.status(200).json({
                success: true,
                message: `Đã áp dụng phạt cho ${customer.email}${summary.length ? ': ' + summary.join(', ') : ''}!`
            });
        }

        // 5. GỠ 1 MÁY KHỎI DANH SÁCH SLOT
        if (action === 'remove_device') {
            const id = String(body.id || '').trim();
            const hwid = String(body.hwid || '').trim();
            await customers.updateOne(
                { _id: new ObjectId(id) },
                { $pull: { devices: { hwid } }, $set: { updatedAt: nowDate } }
            );
            return res.status(200).json({ success: true, message: 'Đã gỡ máy cũ thành công!' });
        }

        // 6. KHÓA / MỞ KHÓA TÀI KHOẢN
        if (action === 'toggle_revoke') {
            const id = String(body.id || '').trim();
            const isRevoked = Boolean(body.isRevoked);
            await customers.updateOne(
                { _id: new ObjectId(id) },
                { $set: { isRevoked, updatedAt: nowDate } }
            );
            return res.status(200).json({
                success: true,
                message: isRevoked ? 'Đã khóa bản quyền tài khoản!' : 'Đã mở khóa bản quyền!'
            });
        }

        // 6B. BẬT / TẮT CHẶN SONG SONG MỨC 2
        if (action === 'toggle_block_concurrent') {
            const id = String(body.id || '').trim();
            const blockConcurrent = Boolean(body.blockConcurrent);
            await customers.updateOne(
                { _id: new ObjectId(id) },
                {
                    $set: {
                        blockConcurrent,
                        violationLevel: blockConcurrent ? 2 : 1,
                        updatedAt: nowDate
                    }
                }
            );
            return res.status(200).json({
                success: true,
                message: blockConcurrent
                    ? 'Đã bật MỨC 2: Chặn song song + ép Offline tối đa 1 ngày!'
                    : 'Đã hạ về MỨC 1: Chỉ cảnh báo & ghi log!'
            });
        }

        // 6C. XÓA CỜ VI PHẠM SONG SONG
        if (action === 'clear_violations') {
            const id = String(body.id || '').trim();
            await customers.updateOne(
                { _id: new ObjectId(id) },
                {
                    $set: {
                        violationLevel: 0,
                        concurrentViolationCount: 0,
                        hasDifferentIpViolation: false,
                        lastViolationAt: null,
                        lastViolationAction: '',
                        lastViolationDifferentIp: false,
                        lastViolationDevices: [],
                        recentViolations: [],
                        updatedAt: nowDate
                    }
                }
            );
            return res.status(200).json({ success: true, message: 'Đã xóa cờ vi phạm song song!' });
        }

        // 6D. CẤM HWID VĨNH VIỄN (NẤC 4 — BLACKLIST)
        if (action === 'ban_hwid') {
            const hwid = String(body.hwid || '').trim().toUpperCase();
            if (!hwid || hwid.length < 4) {
                return res.status(400).json({ success: false, message: 'Mã HWID không hợp lệ!' });
            }
            const reason = String(body.reason || 'Vi phạm điều khoản sử dụng').trim();
            const email = String(body.email || '').trim().toLowerCase();
            const machineName = String(body.machineName || '').trim();

            await bannedHwids.updateOne(
                { hwid },
                { $set: { hwid, email, machineName, reason, bannedAt: nowDate } },
                { upsert: true }
            );

            await usedTrials.updateOne({ hwid }, { $set: { isRevoked: true } }).catch(() => {});

            return res.status(200).json({
                success: true,
                message: `Đã đưa HWID ${hwid.slice(0, 14)} vào danh sách CẤM vĩnh viễn!`
            });
        }

        // 6E. GỠ CẤM HWID
        if (action === 'unban_hwid') {
            const hwid = String(body.hwid || '').trim().toUpperCase();
            await bannedHwids.deleteOne({ hwid });
            return res.status(200).json({ success: true, message: 'Đã gỡ cấm cho thiết bị này!' });
        }

        // 7. XÓA KHÁCH HÀNG (BẮT BUỘC XÁC NHẬN MẬT KHẨU LẦN 2)
        if (action === 'delete_customer') {
            const id = String(body.id || '').trim();
            const confirmPassword = String(body.confirmPassword || '');

            if (!verifyAdminPasswordString(confirmPassword)) {
                return res.status(403).json({
                    success: false,
                    message: 'Mật khẩu xác nhận lần 2 không đúng! Đã hủy thao tác xóa.'
                });
            }

            const target = await customers.findOne({ _id: new ObjectId(id) });
            if (!target) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng cần xóa.' });
            }

            await customers.deleteOne({ _id: target._id });
            return res.status(200).json({
                success: true,
                message: `Đã xóa vĩnh viễn tài khoản ${target.email}.`
            });
        }

        return res.status(400).json({ success: false, message: 'Hành động không hợp lệ.' });
    } catch (err) {
        console.error('[TTFL Admin Error]', err);
        return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
    }
};
