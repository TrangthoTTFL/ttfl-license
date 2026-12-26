const { ObjectId } = require('mongodb');
const {
    DAY_MS,
    getDb,
    getDynamicTrialDays,
    parseJsonBody,
    verifyAdminPassword,
    endOfVnDayFromNow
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

function addVnDays(baseMs, addDays) {
    const target = new Date(baseMs + addDays * DAY_MS + 7 * 60 * 60 * 1000);
    const yyyy = target.getUTCFullYear();
    const mm = String(target.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(target.getUTCDate()).padStart(2, '0');
    return new Date(`${yyyy}-${mm}-${dd}T23:59:59+07:00`);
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
        const settings = db.collection('settings');

        // GET: Lấy danh sách khách trả tiền + dùng thử + cấu hình số ngày dùng thử
        if (req.method === 'GET') {
            const isExport = String(req.query.export || '').trim().toLowerCase() === 'all';
            const q = isExport ? '' : String(req.query.q || '').trim();
            const customerFilter = {};
            const trialFilter = {};

            if (q) {
                const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const regex = new RegExp(escaped, 'i');
                customerFilter.$or = [
                    { email: regex },
                    { name: regex },
                    { phone: regex },
                    { note: regex },
                    { 'devices.machineName': regex }
                ];
                trialFilter.$or = [
                    { email: regex },
                    { machineName: regex },
                    { hwid: regex }
                ];
            }

            const nowDate = new Date();
            const customerCursor = customers.find(customerFilter).sort({ updatedAt: -1 });
            const trialCursor = usedTrials.find(trialFilter).sort({ startedAt: -1 });
            if (!isExport) {
                customerCursor.limit(300);
                trialCursor.limit(200);
            }

            const [customerList, trialList, totalCustomers, activeCount, totalTrials, trialDays] = await Promise.all([
                customerCursor.toArray(),
                trialCursor.toArray(),
                customers.countDocuments({}),
                customers.countDocuments({
                    isRevoked: { $ne: true },
                    $or: [
                        { expiresAt: null },
                        { expiresAt: { $exists: false } },
                        { expiresAt: { $gt: nowDate } }
                    ]
                }),
                usedTrials.countDocuments({}),
                getDynamicTrialDays(db)
            ]);

            return res.status(200).json({
                success: true,
                stats: {
                    totalCustomers,
                    activeCount,
                    totalTrials
                },
                settings: {
                    trialDays
                },
                customers: customerList,
                trials: trialList
            });
        }

        if (req.method !== 'POST') {
            return res.status(405).json({ success: false, message: 'Method Not Allowed' });
        }

        const body = parseJsonBody(req);
        const action = String(body.action || '').trim();
        const nowDate = new Date();

        // 0. LƯU CẤU HÌNH SỐ NGÀY DÙNG THỬ MẶC ĐỊNH
        if (action === 'save_settings') {
            const rawDays = Number(body.trialDays);
            if (!Number.isFinite(rawDays) || rawDays < 0 || rawDays > 365) {
                return res.status(400).json({
                    success: false,
                    message: 'Số ngày dùng thử phải nằm trong khoảng 0 đến 365!'
                });
            }
            const trialDays = Math.floor(rawDays);
            await settings.updateOne(
                { _id: 'config' },
                { $set: { trialDays, updatedAt: nowDate } },
                { upsert: true }
            );
            return res.status(200).json({
                success: true,
                trialDays,
                message: trialDays === 0
                    ? 'Đã tạm tắt tính năng dùng thử cho máy mới!'
                    : `Đã cập nhật dùng thử mặc định thành ${trialDays} ngày!`
            });
        }

        // 1. THÊM HOẶC SỬA KHÁCH HÀNG CHÍNH THỨC
        if (action === 'save_customer') {
            const id = body.id ? String(body.id).trim() : '';
            const email = String(body.email || '').trim().toLowerCase();
            const name = String(body.name || '').trim();
            const phone = String(body.phone || '').trim();
            const note = String(body.note || '').trim();
            const maxDevices = Math.max(1, Math.min(5, Number(body.maxDevices) || 2));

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
                            expiresAt,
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
                expiresAt,
                isRevoked: false,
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
            const maxDevices = Math.max(1, Math.min(5, Number(body.maxDevices) || 2));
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
                activatedAt: trial.startedAt || nowDate,
                lastSyncAt: trial.lastSyncAt || nowDate,
                launchCount: Number(trial.launchCount) || 1
            };

            await customers.insertOne({
                email,
                name,
                phone,
                note,
                maxDevices,
                expiresAt,
                isRevoked: false,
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

        // 2B. GIA HẠN THÊM NGÀY CHO 1 MÁY DÙNG THỬ
        if (action === 'extend_trial') {
            const id = String(body.id || '').trim();
            const addDays = Math.floor(Number(body.days) || 0);
            if (addDays <= 0 || addDays > 365) {
                return res.status(400).json({ success: false, message: 'Số ngày cộng thêm phải từ 1 đến 365!' });
            }
            const trial = await usedTrials.findOne({ _id: new ObjectId(id) });
            if (!trial) {
                return res.status(404).json({ success: false, message: 'Không tìm thấy bản ghi dùng thử.' });
            }
            const baseMs = (trial.expiresAt && new Date(trial.expiresAt).getTime() > Date.now())
                ? new Date(trial.expiresAt).getTime()
                : Date.now();
            const newExp = addVnDays(baseMs, addDays);

            await usedTrials.updateOne(
                { _id: trial._id },
                { $set: { expiresAt: newExp } }
            );
            return res.status(200).json({
                success: true,
                message: `Đã cộng thêm ${addDays} ngày dùng thử cho ${trial.email || trial.machineName}!`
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

        // 4. GIA HẠN NHANH (+N NGÀY HOẶC VĨNH VIỄN)
        if (action === 'extend') {
            const id = String(body.id || '').trim();
            const customer = await customers.findOne({ _id: new ObjectId(id) });
            if (!customer) return res.status(404).json({ success: false, message: 'Không tìm thấy khách hàng.' });

            let newExp = null;
            if (body.lifetime === true) {
                newExp = null;
            } else {
                const addDays = Number(body.days) || 365;
                const baseMs = (customer.expiresAt && new Date(customer.expiresAt).getTime() > Date.now())
                    ? new Date(customer.expiresAt).getTime()
                    : Date.now();
                newExp = addVnDays(baseMs, addDays);
            }

            await customers.updateOne(
                { _id: customer._id },
                { $set: { expiresAt: newExp, isRevoked: false, updatedAt: nowDate } }
            );
            return res.status(200).json({ success: true, message: 'Đã gia hạn thành công!' });
        }

        // 5. GỠ 1 MÁY KHỎI DANH SÁCH SLOT
        if (action === 'remove_device') {
            const id = String(body.id || '').trim();
            const hwid = String(body.hwid || '').trim();
            await customers.updateOne(
                { _id: new ObjectId(id) },
                {
                    $pull: { devices: { hwid } },
                    $set: { updatedAt: nowDate }
                }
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

        // 7. XÓA KHÁCH HÀNG
        if (action === 'delete_customer') {
            const id = String(body.id || '').trim();
            await customers.deleteOne({ _id: new ObjectId(id) });
            return res.status(200).json({ success: true, message: 'Đã xóa khách hàng.' });
        }

        return res.status(400).json({ success: false, message: 'Hành động không hợp lệ.' });
    } catch (err) {
        console.error('[TTFL Admin Error]', err);
        return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
    }
};
