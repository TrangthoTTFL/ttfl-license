const { ObjectId } = require('mongodb');
const {
    DAY_MS,
    getDb,
    parseJsonBody,
    verifyAdminPassword,
    endOfVnDayFromNow
} = require('../lib/core');

module.exports = async (req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (!verifyAdminPassword(req)) {
        return res.status(401).json({ success: false, message: 'Sai mật khẩu quản trị!' });
    }

    try {
        const db = await getDb();
        const customers = db.collection('customers');
        const usedTrials = db.collection('used_trials');

        // GET: Lấy danh sách khách hàng + thống kê nhanh
        if (req.method === 'GET') {
            const q = String(req.query.q || '').trim();
            const filter = {};
            if (q) {
                const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const regex = new RegExp(escaped, 'i');
                filter.$or = [
                    { email: regex },
                    { name: regex },
                    { phone: regex },
                    { note: regex },
                    { 'devices.machineName': regex }
                ];
            }

            const [list, totalCustomers, totalTrials] = await Promise.all([
                customers.find(filter).sort({ updatedAt: -1 }).limit(300).toArray(),
                customers.countDocuments({}),
                usedTrials.countDocuments({})
            ]);

            const now = Date.now();
            const activeCount = list.filter(
                (c) => !c.isRevoked && (!c.expiresAt || new Date(c.expiresAt).getTime() > now)
            ).length;

            return res.status(200).json({
                success: true,
                stats: {
                    totalCustomers,
                    activeCount,
                    totalTrials
                },
                customers: list
            });
        }

        if (req.method !== 'POST') {
            return res.status(405).json({ success: false, message: 'Method Not Allowed' });
        }

        const body = parseJsonBody(req);
        const action = String(body.action || '').trim();
        const nowDate = new Date();

        // 1. THÊM HOẶC SỬA KHÁCH HÀNG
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

            let expiresAt = null;
            if (body.expiryMode === 'lifetime') {
                expiresAt = null;
            } else if (body.expiryMode === 'days' && Number(body.days) > 0) {
                expiresAt = endOfVnDayFromNow(Number(body.days));
            } else if (body.expiresAtDate) {
                expiresAt = new Date(`${String(body.expiresAtDate).trim()}T23:59:59+07:00`);
                if (Number.isNaN(expiresAt.getTime())) {
                    return res.status(400).json({ success: false, message: 'Ngày hết hạn không hợp lệ!' });
                }
            }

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

        // 2. GIA HẠN NHANH (+N NGÀY HOẶC VĨNH VIỄN)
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

        // 3. GỠ 1 MÁY KHỎI DANH SÁCH 2 SLOT (KHI KHÁCH ĐỔI MÁY / SỬA MAIN)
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

        // 4. KHÓA / MỞ KHÓA TÀI KHOẢN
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

        // 5. XÓA KHÁCH HÀNG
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
