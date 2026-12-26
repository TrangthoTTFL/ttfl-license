const { ObjectId } = require('mongodb');
const {
    DAY_MS,
    getDb,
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

        // GET: Lấy cả danh sách khách trả tiền + danh sách máy dùng thử
        if (req.method === 'GET') {
            const q = String(req.query.q || '').trim();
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

            const [customerList, trialList, totalCustomers, totalTrials] = await Promise.all([
                customers.find(customerFilter).sort({ updatedAt: -1 }).limit(300).toArray(),
                usedTrials.find(trialFilter).sort({ startedAt: -1 }).limit(200).toArray(),
                customers.countDocuments({}),
                usedTrials.countDocuments({})
            ]);

            const now = Date.now();
            const activeCount = customerList.filter(
                (c) => !c.isRevoked && (!c.expiresAt || new Date(c.expiresAt).getTime() > now)
            ).length;

            return res.status(200).json({
                success: true,
                stats: {
                    totalCustomers,
                    activeCount,
                    totalTrials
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
                await customers.updateOne(
                    { _id: new ObjectId(id) },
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

        // 2. NÂNG CẤP 1 CHẠM TỪ DÙNG THỬ -> KHÁCH TRẢ TIỀN (GẮN SẴN MÁY ĐANG DÙNG THỬ)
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

        // 3. XÓA / RESET 1 MÁY DÙNG THỬ (ĐỂ TỰ TEST HOẶC CHO KHÁCH THỬ LẠI)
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
                const target = new Date(baseMs + addDays * DAY_MS + 7 * 60 * 60 * 1000);
                const yyyy = target.getUTCFullYear();
                const mm = String(target.getUTCMonth() + 1).padStart(2, '0');
                const dd = String(target.getUTCDate()).padStart(2, '0');
                newExp = new Date(`${yyyy}-${mm}-${dd}T23:59:59+07:00`);
            }

            await customers.updateOne(
                { _id: customer._id },
                { $set: { expiresAt: newExp, isRevoked: false, updatedAt: nowDate } }
            );
            return res.status(200).json({ success: true, message: 'Đã gia hạn thành công!' });
        }

        // 5. GỠ 1 MÁY KHỎI DANH SÁCH 2 SLOT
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
