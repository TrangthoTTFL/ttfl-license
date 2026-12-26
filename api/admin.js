<!DOCTYPE html>
<html lang="vi">
<head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <title>TTFL Admin — Quản Lý Bản Quyền</title>
    <script src="https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js" defer></script>
    <style>
        :root {
            --bg: #0b1120;
            --card: #131c31;
            --card-2: #19243d;
            --border: #24324d;
            --text: #e2e8f0;
            --muted: #94a3b8;
            --cyan: #00d4ff;
            --green: #22c55e;
            --amber: #f59e0b;
            --red: #ef4444;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: var(--bg);
            color: var(--text);
            min-height: 100vh;
            padding-bottom: 90px;
        }
        .wrap { max-width: 760px; margin: 0 auto; padding: 16px; }
        .hidden { display: none !important; }

        /* Login */
        .login-wrap { min-height: 90vh; display: flex; align-items: center; justify-content: center; padding: 16px; }
        .login-box {
            width: 100%; max-width: 390px; background: var(--card); border: 1px solid var(--border);
            border-radius: 16px; padding: 26px 22px;
        }
        .login-title { color: var(--cyan); font-size: 20px; font-weight: 800; text-align: center; }
        .login-sub { color: var(--muted); font-size: 13px; text-align: center; margin: 4px 0 20px; }

        label { display: block; font-size: 12.5px; color: var(--muted); margin-bottom: 6px; font-weight: 600; }
        input, select, textarea {
            width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border);
            border-radius: 10px; padding: 11px 12px; font-size: 14px; outline: none; font-family: inherit;
        }
        input:focus, select:focus, textarea:focus { border-color: var(--cyan); }
        textarea { resize: vertical; min-height: 68px; }

        .btn {
            display: inline-flex; align-items: center; justify-content: center; gap: 6px;
            border: 1px solid var(--border); background: var(--card-2); color: var(--text);
            border-radius: 10px; padding: 9px 13px; font-size: 13px; font-weight: 600;
            cursor: pointer; transition: opacity .15s;
        }
        .btn:active { opacity: .8; }
        .btn:disabled { opacity: .5; cursor: not-allowed; }
        .btn-primary { background: var(--cyan); color: #051624; border-color: var(--cyan); font-weight: 700; }
        .btn-green { background: #16a34a; color: #fff; border-color: #16a34a; }
        .btn-amber { background: #b45309; color: #fff; border-color: #b45309; }
        .btn-red { background: rgba(239,68,68,.15); color: #fca5a5; border-color: rgba(239,68,68,.4); }
        .btn-sm { padding: 6px 10px; font-size: 12px; border-radius: 8px; }
        .btn-full { width: 100%; padding: 12px; font-size: 14px; }

        /* Top bar */
        .topbar { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }
        .brand { color: var(--cyan); font-size: 20px; font-weight: 800; letter-spacing: .3px; }
        .sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
        .top-actions { display: flex; gap: 8px; }

        /* Stats */
        .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 12px; }
        .stat {
            background: var(--card); border: 1px solid var(--border); border-radius: 12px;
            padding: 12px 10px; text-align: center;
        }
        .stat-num { font-size: 22px; font-weight: 800; line-height: 1.2; }
        .stat-lbl { font-size: 11.5px; color: var(--muted); margin-top: 3px; }
        .c-cyan { color: var(--cyan); }
        .c-green { color: var(--green); }
        .c-amber { color: var(--amber); }

        /* Trial Settings Bar */
        .settings-bar {
            background: var(--card); border: 1px solid var(--border); border-radius: 12px;
            padding: 10px 12px; margin-bottom: 12px; display: flex; align-items: center;
            justify-content: space-between; gap: 10px; flex-wrap: wrap;
        }
        .settings-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .settings-label { font-size: 13px; font-weight: 600; color: var(--text); }
        .settings-hint { font-size: 11.5px; color: var(--muted); }
        .trial-input { width: 72px; padding: 7px 8px; text-align: center; font-weight: 700; color: var(--cyan); }

        /* Tabs */
        .tabs {
            display: grid; grid-template-columns: 1fr 1fr; gap: 6px;
            background: var(--card); border: 1px solid var(--border); border-radius: 12px;
            padding: 5px; margin-bottom: 12px;
        }
        .tab {
            border: 1px solid transparent; background: transparent; color: var(--muted);
            padding: 9px 10px; border-radius: 9px; font-size: 13px; font-weight: 700; cursor: pointer;
        }
        .tab.active { background: #102542; color: var(--cyan); border-color: #1d4e89; }

        /* Search */
        .search-wrap { margin-bottom: 12px; }

        /* Cards */
        .empty {
            background: var(--card); border: 1px solid var(--border); border-radius: 14px;
            padding: 26px 16px; text-align: center; color: var(--muted); font-size: 13.5px;
        }
        .card {
            background: var(--card); border: 1px solid var(--border); border-radius: 14px;
            padding: 14px; margin-bottom: 10px;
        }
        .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 8px; }
        .card-email { font-size: 15px; font-weight: 700; color: #fff; word-break: break-all; }
        .card-meta { font-size: 12.5px; color: var(--muted); margin-top: 3px; line-height: 1.5; }
        .badge {
            font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 99px; white-space: nowrap;
        }
        .b-ok { background: rgba(34,197,94,.16); color: #4ade80; }
        .b-life { background: rgba(0,212,255,.16); color: #38bdf8; }
        .b-exp { background: rgba(245,158,11,.18); color: #fbbf24; }
        .b-lock { background: rgba(239,68,68,.18); color: #f87171; }

        .dev-list { margin: 10px 0; display: flex; flex-direction: column; gap: 6px; }
        .dev-item {
            background: var(--bg); border: 1px solid var(--border); border-radius: 9px;
            padding: 8px 10px; display: flex; justify-content: space-between; align-items: center; gap: 8px;
        }
        .dev-info { font-size: 12px; line-height: 1.45; }
        .dev-name { font-weight: 700; color: #e2e8f0; }
        .dev-sub { color: var(--muted); font-size: 11px; }

        .card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }

        /* FAB */
        .fab {
            position: fixed; right: 18px; bottom: 20px; z-index: 40;
            background: var(--cyan); color: #051624; border: none; border-radius: 99px;
            padding: 13px 20px; font-size: 14px; font-weight: 800; cursor: pointer;
            box-shadow: 0 8px 24px rgba(0,212,255,.35);
        }

        /* Modal */
        .modal-bg {
            position: fixed; inset: 0; background: rgba(2,6,23,.78); z-index: 60;
            display: flex; align-items: center; justify-content: center; padding: 14px;
        }
        .modal {
            width: 100%; max-width: 440px; max-height: 92vh; overflow-y: auto;
            background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 18px;
        }
        .modal-title { font-size: 16px; font-weight: 800; color: var(--cyan); margin-bottom: 14px; }
        .fg { margin-bottom: 11px; }
        .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
        .modal-actions { display: flex; gap: 8px; margin-top: 14px; }

        /* Toast */
        .toast {
            position: fixed; left: 50%; bottom: 78px; transform: translateX(-50%); z-index: 80;
            background: #0f172a; color: #f8fafc; border: 1px solid var(--cyan);
            border-radius: 12px; padding: 10px 16px; font-size: 13px; max-width: 90vw;
            text-align: center; box-shadow: 0 8px 24px rgba(0,0,0,.5);
        }
    </style>
</head>
<body>

    <!-- MÀN HÌNH ĐĂNG NHẬP -->
    <div id="loginView" class="login-wrap">
        <div class="login-box">
            <div class="login-title">TTFL ADMIN MINI</div>
            <div class="login-sub">Quản lý bản quyền AutoCAD PCCC</div>
            <div class="fg">
                <label for="pwdInput">Mật khẩu quản trị (ADMIN_PASSWORD)</label>
                <input id="pwdInput" type="password" placeholder="Nhập mật khẩu..." autocomplete="current-password" />
            </div>
            <button id="btnLogin" class="btn btn-primary btn-full" onclick="doLogin()">ĐĂNG NHẬP</button>
        </div>
    </div>

    <!-- MÀN HÌNH QUẢN TRỊ CHÍNH -->
    <div id="appView" class="wrap hidden">
        <div class="topbar">
            <div>
                <div class="brand">TTFL ADMIN</div>
                <div class="sub">2 máy / Gmail • Offline 10 ngày • Zalo 0337243393</div>
            </div>
            <div class="top-actions">
                <button id="btnExport" class="btn btn-green btn-sm" onclick="exportExcel()">Xuất Excel</button>
                <button class="btn btn-sm" onclick="doLogout()">Đăng xuất</button>
            </div>
        </div>

        <div class="stats">
            <div class="stat">
                <div id="stTotal" class="stat-num c-cyan">0</div>
                <div class="stat-lbl">Khách trả tiền</div>
            </div>
            <div class="stat">
                <div id="stActive" class="stat-num c-green">0</div>
                <div class="stat-lbl">Đang hoạt động</div>
            </div>
            <div class="stat">
                <div id="stTrials" class="stat-num c-amber">0</div>
                <div class="stat-lbl">Máy dùng thử</div>
            </div>
        </div>

        <!-- CÀI ĐẶT NGÀY DÙNG THỬ ĐỘNG -->
        <div class="settings-bar">
            <div class="settings-left">
                <span class="settings-label">Dùng thử mặc định:</span>
                <input id="trialDaysInput" class="trial-input" type="number" min="0" max="365" value="7" />
                <span class="settings-label">ngày</span>
                <button id="btnSaveTrialDays" class="btn btn-primary btn-sm" onclick="saveTrialDays()">Lưu</button>
            </div>
            <span class="settings-hint">Nhập 0 để tạm tắt dùng thử</span>
        </div>

        <div class="tabs">
            <button id="tabCustomers" class="tab active" onclick="switchTab('customers')">Khách bản quyền (0)</button>
            <button id="tabTrials" class="tab" onclick="switchTab('trials')">Dùng thử (0)</button>
        </div>

        <div class="search-wrap">
            <input id="searchInput" type="search" placeholder="Tìm theo Gmail, Tên, SĐT, Tên máy..." oninput="onSearchInput()" />
        </div>

        <div id="listContainer"></div>
        <button class="fab" onclick="openAddModal()">+ Cấp quyền mới</button>
    </div>

    <!-- MODAL THÊM / SỬA / NÂNG CẤP -->
    <div id="modalBg" class="modal-bg hidden" onclick="if(event.target===this) closeModal()">
        <div class="modal">
            <div id="modalTitle" class="modal-title">Cấp bản quyền mới</div>
            <input type="hidden" id="mId" />
            <input type="hidden" id="mTrialId" />

            <div class="fg">
                <label>Gmail khách hàng *</label>
                <input id="mEmail" type="email" placeholder="khachhang@gmail.com" />
            </div>
            <div class="row-2">
                <div class="fg">
                    <label>Họ tên</label>
                    <input id="mName" type="text" placeholder="Nguyễn Văn A" />
                </div>
                <div class="fg">
                    <label>Số điện thoại / Zalo</label>
                    <input id="mPhone" type="text" placeholder="09xxxxxxxx" />
                </div>
            </div>
            <div class="row-2">
                <div class="fg">
                    <label>Gói hạn sử dụng</label>
                    <select id="mExpiryMode" onchange="onExpiryModeChange()">
                        <option value="days_365">1 năm (365 ngày)</option>
                        <option value="days_180">6 tháng (180 ngày)</option>
                        <option value="days_30">1 tháng (30 ngày)</option>
                        <option value="lifetime">Vĩnh viễn</option>
                        <option value="date">Chọn ngày cụ thể</option>
                    </select>
                </div>
                <div class="fg">
                    <label>Số máy tối đa</label>
                    <input id="mMaxDevices" type="number" min="1" max="5" value="2" />
                </div>
            </div>
            <div id="mDateWrap" class="fg hidden">
                <label>Ngày hết hạn (cuối ngày giờ VN)</label>
                <input id="mDate" type="date" />
            </div>
            <div class="fg">
                <label>Ghi chú (giá bán, nguồn khách...)</label>
                <textarea id="mNote" placeholder="VD: Đã CK 1tr, gói 1 năm..."></textarea>
            </div>
            <div class="modal-actions">
                <button class="btn" style="flex:1" onclick="closeModal()">Hủy</button>
                <button id="btnSaveModal" class="btn btn-primary" style="flex:1.4" onclick="submitModal()">Lưu thông tin</button>
            </div>
        </div>
    </div>

    <div id="toast" class="toast hidden"></div>

<script>
    const STATE = {
        pwd: sessionStorage.getItem('ttfl_admin_pwd') || '',
        tab: 'customers',
        customers: [],
        trials: [],
        trialDays: 7,
        searchTimer: null
    };

    const $ = (id) => document.getElementById(id);

    function showToast(msg) {
        const el = $('toast');
        el.textContent = msg;
        el.classList.remove('hidden');
        clearTimeout(el._t);
        el._t = setTimeout(() => el.classList.add('hidden'), 3200);
    }

    function escHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function fmtVnDate(iso, withTime = false) {
        if (!iso) return '—';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '—';
        const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
        const dd = String(vn.getUTCDate()).padStart(2, '0');
        const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
        const yy = vn.getUTCFullYear();
        if (!withTime) return `${dd}/${mm}/${yy}`;
        const hh = String(vn.getUTCHours()).padStart(2, '0');
        const mi = String(vn.getUTCMinutes()).padStart(2, '0');
        return `${dd}/${mm}/${yy} ${hh}:${mi}`;
    }

    function toVnInputDate(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '';
        const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
        const dd = String(vn.getUTCDate()).padStart(2, '0');
        const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
        return `${vn.getUTCFullYear()}-${mm}-${dd}`;
    }

    async function apiRequest(method, query = '', body = null) {
        const opts = {
            method,
            headers: { 'x-admin-password': STATE.pwd }
        };
        if (body !== null) {
            opts.headers['Content-Type'] = 'application/json';
            opts.body = JSON.stringify(body);
        }
        const res = await fetch('/api/admin' + query, opts);
        const data = await res.json().catch(() => ({ success: false, message: 'Phản hồi máy chủ không hợp lệ.' }));
        if (res.status === 401) {
            STATE.pwd = '';
            sessionStorage.removeItem('ttfl_admin_pwd');
            $('appView').classList.add('hidden');
            $('loginView').classList.remove('hidden');
        }
        if (!res.ok || !data.success) {
            throw new Error(data.message || `Lỗi HTTP ${res.status}`);
        }
        return data;
    }

    async function doLogin() {
        const pwd = $('pwdInput').value.trim();
        if (!pwd) return showToast('Vui lòng nhập mật khẩu quản trị!');
        STATE.pwd = pwd;
        $('btnLogin').disabled = true;
        try {
            await loadData();
            sessionStorage.setItem('ttfl_admin_pwd', pwd);
            $('loginView').classList.add('hidden');
            $('appView').classList.remove('hidden');
        } catch (e) {
            STATE.pwd = '';
            showToast(e.message);
        } finally {
            $('btnLogin').disabled = false;
        }
    }

    function doLogout() {
        STATE.pwd = '';
        sessionStorage.removeItem('ttfl_admin_pwd');
        $('pwdInput').value = '';
        $('appView').classList.add('hidden');
        $('loginView').classList.remove('hidden');
    }

    async function loadData() {
        const q = ($('searchInput').value || '').trim();
        const qs = q ? '?q=' + encodeURIComponent(q) : '';
        const data = await apiRequest('GET', qs);
        STATE.customers = data.customers || [];
        STATE.trials = data.trials || [];
        if (data.settings && typeof data.settings.trialDays === 'number') {
            STATE.trialDays = data.settings.trialDays;
            $('trialDaysInput').value = STATE.trialDays;
        }

        $('stTotal').textContent = data.stats.totalCustomers || 0;
        $('stActive').textContent = data.stats.activeCount || 0;
        $('stTrials').textContent = data.stats.totalTrials || 0;
        $('tabCustomers').textContent = `Khách bản quyền (${STATE.customers.length})`;
        $('tabTrials').textContent = `Dùng thử (${STATE.trials.length})`;
        renderList();
    }

    function onSearchInput() {
        clearTimeout(STATE.searchTimer);
        STATE.searchTimer = setTimeout(() => loadData().catch((e) => showToast(e.message)), 300);
    }

    function switchTab(tab) {
        STATE.tab = tab;
        $('tabCustomers').classList.toggle('active', tab === 'customers');
        $('tabTrials').classList.toggle('active', tab === 'trials');
        renderList();
    }

    async function saveTrialDays() {
        const val = Number($('trialDaysInput').value);
        if (!Number.isFinite(val) || val < 0 || val > 365) {
            return showToast('Nhập số ngày từ 0 đến 365!');
        }
        $('btnSaveTrialDays').disabled = true;
        try {
            const res = await apiRequest('POST', '', { action: 'save_settings', trialDays: Math.floor(val) });
            STATE.trialDays = res.trialDays;
            $('trialDaysInput').value = res.trialDays;
            showToast(res.message);
        } catch (e) {
            showToast(e.message);
        } finally {
            $('btnSaveTrialDays').disabled = false;
        }
    }

    function renderList() {
        const box = $('listContainer');
        const now = Date.now();

        if (STATE.tab === 'customers') {
            if (!STATE.customers.length) {
                box.innerHTML = '<div class="empty">Chưa có khách hàng bản quyền nào. Bấm "+ Cấp quyền mới" để thêm!</div>';
                return;
            }
            box.innerHTML = STATE.customers.map((c) => {
                const expMs = c.expiresAt ? new Date(c.expiresAt).getTime() : null;
                const isExpired = expMs !== null && now > expMs;
                let badge = '<span class="badge b-ok">Hoạt động</span>';
                if (c.isRevoked) badge = '<span class="badge b-lock">Đã khóa</span>';
                else if (isExpired) badge = '<span class="badge b-exp">Hết hạn</span>';
                else if (expMs === null) badge = '<span class="badge b-life">Vĩnh viễn</span>';

                const devices = Array.isArray(c.devices) ? c.devices : [];
                const maxDev = c.maxDevices || 2;
                const expText = expMs === null ? 'Vĩnh viễn' : fmtVnDate(c.expiresAt);

                const devHtml = devices.length
                    ? `<div class="dev-list">${devices.map((d) => `
                        <div class="dev-item">
                            <div class="dev-info">
                                <div class="dev-name">${escHtml(d.machineName || 'PC')} • Mở CAD: ${d.launchCount || 0} lần</div>
                                <div class="dev-sub">HWID: ${escHtml(String(d.hwid || '').slice(0, 12))} • Đồng bộ: ${fmtVnDate(d.lastSyncAt, true)}</div>
                            </div>
                            <button class="btn btn-red btn-sm" onclick="removeDevice('${c._id}','${escHtml(d.hwid)}')">Gỡ máy</button>
                        </div>`).join('')}</div>`
                    : '<div class="card-meta" style="margin-top:6px;">Chưa kích hoạt máy nào (0/' + maxDev + ')</div>';

                return `
                    <div class="card">
                        <div class="card-head">
                            <div>
                                <div class="card-email">${escHtml(c.email)}</div>
                                <div class="card-meta">
                                    ${c.name ? '<b>' + escHtml(c.name) + '</b> • ' : ''}${c.phone ? escHtml(c.phone) + ' • ' : ''}Hạn: <b>${expText}</b> • Máy: ${devices.length}/${maxDev} • Tổng mở: ${c.launchCount || 0}
                                    ${c.note ? '<br/>Ghi chú: ' + escHtml(c.note) : ''}
                                </div>
                            </div>
                            ${badge}
                        </div>
                        ${devHtml}
                        <div class="card-actions">
                            <button class="btn btn-sm" onclick="openEditModal('${c._id}')">Sửa</button>
                            <button class="btn btn-green btn-sm" onclick="extendCustomer('${c._id}', 365, false)">+1 năm</button>
                            <button class="btn btn-sm" onclick="extendCustomer('${c._id}', 0, true)">Vĩnh viễn</button>
                            <button class="btn btn-amber btn-sm" onclick="toggleRevoke('${c._id}', ${!c.isRevoked})">${c.isRevoked ? 'Mở khóa' : 'Khóa'}</button>
                            <button class="btn btn-red btn-sm" onclick="deleteCustomer('${c._id}')">Xóa</button>
                        </div>
                    </div>`;
            }).join('');
            return;
        }

        // TAB DÙNG THỬ
        if (!STATE.trials.length) {
            box.innerHTML = '<div class="empty">Chưa có máy nào kích hoạt dùng thử.</div>';
            return;
        }
        box.innerHTML = STATE.trials.map((t) => {
            const expMs = t.expiresAt ? new Date(t.expiresAt).getTime() : 0;
            const daysLeft = Math.ceil((expMs - now) / 86400000);
            const badge = daysLeft > 0
                ? `<span class="badge b-ok">Còn ${daysLeft} ngày</span>`
                : '<span class="badge b-exp">Hết hạn thử</span>';

            return `
                <div class="card">
                    <div class="card-head">
                        <div>
                            <div class="card-email">${escHtml(t.email || '(Không có Gmail)')}</div>
                            <div class="card-meta">
                                Máy: <b>${escHtml(t.machineName || 'PC')}</b> • HWID: ${escHtml(String(t.hwid || '').slice(0, 12))}<br/>
                                Bắt đầu: ${fmtVnDate(t.startedAt, true)} • Hết hạn: <b>${fmtVnDate(t.expiresAt, true)}</b><br/>
                                Mở CAD: <b>${t.launchCount || 0} lần</b> • Đồng bộ gần nhất: ${fmtVnDate(t.lastSyncAt, true)}
                            </div>
                        </div>
                        ${badge}
                    </div>
                    <div class="card-actions">
                        <button class="btn btn-primary btn-sm" onclick="openUpgradeModal('${t._id}')">Nâng cấp trả tiền</button>
                        <button class="btn btn-green btn-sm" onclick="extendTrial('${t._id}')">+Ngày thử</button>
                        <button class="btn btn-red btn-sm" onclick="deleteTrial('${t._id}')">Xóa / Reset thử</button>
                    </div>
                </div>`;
        }).join('');
    }

    function onExpiryModeChange() {
        $('mDateWrap').classList.toggle('hidden', $('mExpiryMode').value !== 'date');
    }

    function openAddModal() {
        $('modalTitle').textContent = 'Cấp bản quyền mới';
        $('mId').value = '';
        $('mTrialId').value = '';
        $('mEmail').value = '';
        $('mName').value = '';
        $('mPhone').value = '';
        $('mMaxDevices').value = '2';
        $('mExpiryMode').value = 'days_365';
        $('mDate').value = '';
        $('mNote').value = '';
        onExpiryModeChange();
        $('modalBg').classList.remove('hidden');
    }

    function openEditModal(id) {
        const c = STATE.customers.find((x) => x._id === id);
        if (!c) return;
        $('modalTitle').textContent = 'Chỉnh sửa khách hàng';
        $('mId').value = c._id;
        $('mTrialId').value = '';
        $('mEmail').value = c.email || '';
        $('mName').value = c.name || '';
        $('mPhone').value = c.phone || '';
        $('mMaxDevices').value = c.maxDevices || 2;
        if (!c.expiresAt) {
            $('mExpiryMode').value = 'lifetime';
            $('mDate').value = '';
        } else {
            $('mExpiryMode').value = 'date';
            $('mDate').value = toVnInputDate(c.expiresAt);
        }
        $('mNote').value = c.note || '';
        onExpiryModeChange();
        $('modalBg').classList.remove('hidden');
    }

    function openUpgradeModal(trialId) {
        const t = STATE.trials.find((x) => x._id === trialId);
        if (!t) return;
        $('modalTitle').textContent = 'Nâng cấp Dùng thử → Trả tiền';
        $('mId').value = '';
        $('mTrialId').value = t._id;
        $('mEmail').value = t.email || '';
        $('mName').value = '';
        $('mPhone').value = '';
        $('mMaxDevices').value = '2';
        $('mExpiryMode').value = 'days_365';
        $('mDate').value = '';
        $('mNote').value = `Nâng cấp từ máy ${t.machineName || 'PC'}`;
        onExpiryModeChange();
        $('modalBg').classList.remove('hidden');
    }

    function closeModal() { $('modalBg').classList.add('hidden'); }

    async function submitModal() {
        const id = $('mId').value.trim();
        const trialId = $('mTrialId').value.trim();
        const modeVal = $('mExpiryMode').value;

        const payload = {
            action: trialId ? 'upgrade_trial' : 'save_customer',
            id: id || undefined,
            trialId: trialId || undefined,
            email: $('mEmail').value.trim(),
            name: $('mName').value.trim(),
            phone: $('mPhone').value.trim(),
            maxDevices: Number($('mMaxDevices').value) || 2,
            note: $('mNote').value.trim()
        };

        if (modeVal === 'lifetime') {
            payload.expiryMode = 'lifetime';
        } else if (modeVal.startsWith('days_')) {
            payload.expiryMode = 'days';
            payload.days = Number(modeVal.split('_')[1]);
        } else {
            payload.expiryMode = 'date';
            payload.expiresAtDate = $('mDate').value;
            if (!payload.expiresAtDate) return showToast('Vui lòng chọn ngày hết hạn!');
        }

        $('btnSaveModal').disabled = true;
        try {
            const res = await apiRequest('POST', '', payload);
            closeModal();
            showToast(res.message);
            await loadData();
        } catch (e) {
            showToast(e.message);
        } finally {
            $('btnSaveModal').disabled = false;
        }
    }

    async function extendCustomer(id, days, lifetime) {
        const label = lifetime ? 'chuyển sang VĨNH VIỄN' : `gia hạn thêm ${days} ngày`;
        if (!confirm(`Xác nhận ${label} cho khách hàng này?`)) return;
        try {
            const res = await apiRequest('POST', '', { action: 'extend', id, days, lifetime });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    async function extendTrial(id) {
        const input = prompt('Nhập số ngày muốn cộng thêm cho máy dùng thử này:', '3');
        if (input === null) return;
        const days = Math.floor(Number(input));
        if (!Number.isFinite(days) || days <= 0 || days > 365) {
            return showToast('Số ngày không hợp lệ (1–365)!');
        }
        try {
            const res = await apiRequest('POST', '', { action: 'extend_trial', id, days });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    async function removeDevice(id, hwid) {
        if (!confirm('Gỡ máy này khỏi tài khoản khách để họ kích hoạt máy mới?')) return;
        try {
            const res = await apiRequest('POST', '', { action: 'remove_device', id, hwid });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    async function toggleRevoke(id, isRevoked) {
        if (!confirm(isRevoked ? 'Tạm khóa bản quyền tài khoản này?' : 'Mở khóa lại tài khoản này?')) return;
        try {
            const res = await apiRequest('POST', '', { action: 'toggle_revoke', id, isRevoked });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    async function deleteCustomer(id) {
        if (!confirm('Xóa hẳn khách hàng này khỏi cơ sở dữ liệu?')) return;
        try {
            const res = await apiRequest('POST', '', { action: 'delete_customer', id });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    async function deleteTrial(id) {
        if (!confirm('Xóa lịch sử dùng thử của máy này (máy sẽ có thể đăng ký dùng thử lại)?')) return;
        try {
            const res = await apiRequest('POST', '', { action: 'delete_trial', id });
            showToast(res.message);
            await loadData();
        } catch (e) { showToast(e.message); }
    }

    // XUẤT FILE EXCEL (.xlsx) GỒM 2 SHEET TÁCH BIỆT
    async function exportExcel() {
        $('btnExport').disabled = true;
        try {
            const data = await apiRequest('GET', '?export=all');
            const now = Date.now();
            const customers = data.customers || [];
            const trials = data.trials || [];

            const paidRows = customers.map((c, idx) => {
                const expMs = c.expiresAt ? new Date(c.expiresAt).getTime() : null;
                let status = 'Hoạt động';
                if (c.isRevoked) status = 'Đã khóa';
                else if (expMs !== null && now > expMs) status = 'Hết hạn';
                else if (expMs === null) status = 'Vĩnh viễn';

                const devs = Array.isArray(c.devices) ? c.devices : [];
                const devSummary = devs.map((d) =>
                    `${d.machineName || 'PC'} (${String(d.hwid || '').slice(0, 12)}, mở ${d.launchCount || 0} lần, đồng bộ ${fmtVnDate(d.lastSyncAt, true)})`
                ).join(' | ');

                return {
                    'STT': idx + 1,
                    'Gmail': c.email || '',
                    'Họ tên': c.name || '',
                    'SĐT / Zalo': c.phone ? String(c.phone) : '',
                    'Trạng thái': status,
                    'Hạn sử dụng': expMs === null ? 'Vĩnh viễn' : fmtVnDate(c.expiresAt),
                    'Số máy': `${devs.length}/${c.maxDevices || 2}`,
                    'Tổng mở CAD': Number(c.launchCount) || 0,
                    'Chi tiết máy đã kích hoạt': devSummary,
                    'Ghi chú': c.note || '',
                    'Ngày tạo': fmtVnDate(c.createdAt, true)
                };
            });

            const trialRows = trials.map((t, idx) => {
                const expMs = t.expiresAt ? new Date(t.expiresAt).getTime() : 0;
                const daysLeft = Math.ceil((expMs - now) / 86400000);
                return {
                    'STT': idx + 1,
                    'Gmail': t.email || '',
                    'Tên máy': t.machineName || '',
                    'Mã máy (HWID)': t.hwid || '',
                    'Trạng thái': daysLeft > 0 ? `Còn ${daysLeft} ngày` : 'Hết hạn',
                    'Ngày bắt đầu': fmtVnDate(t.startedAt, true),
                    'Ngày hết hạn': fmtVnDate(t.expiresAt, true),
                    'Số lần mở CAD': Number(t.launchCount) || 0,
                    'Đồng bộ gần nhất': fmtVnDate(t.lastSyncAt, true)
                };
            });

            const vnNow = new Date(now + 7 * 60 * 60 * 1000);
            const stamp = `${vnNow.getUTCFullYear()}${String(vnNow.getUTCMonth() + 1).padStart(2, '0')}${String(vnNow.getUTCDate()).padStart(2, '0')}_${String(vnNow.getUTCHours()).padStart(2, '0')}${String(vnNow.getUTCMinutes()).padStart(2, '0')}`;

            if (typeof XLSX !== 'undefined') {
                const wb = XLSX.utils.book_new();
                const wsPaid = XLSX.utils.json_to_sheet(paidRows.length ? paidRows : [{ 'Thông báo': 'Chưa có khách bản quyền' }]);
                wsPaid['!cols'] = [
                    { wch: 5 }, { wch: 28 }, { wch: 20 }, { wch: 15 }, { wch: 13 },
                    { wch: 14 }, { wch: 9 }, { wch: 12 }, { wch: 46 }, { wch: 28 }, { wch: 18 }
                ];
                XLSX.utils.book_append_sheet(wb, wsPaid, 'Khach_Ban_Quyen');

                const wsTrial = XLSX.utils.json_to_sheet(trialRows.length ? trialRows : [{ 'Thông báo': 'Chưa có máy dùng thử' }]);
                wsTrial['!cols'] = [
                    { wch: 5 }, { wch: 28 }, { wch: 20 }, { wch: 34 }, { wch: 14 },
                    { wch: 18 }, { wch: 18 }, { wch: 14 }, { wch: 18 }
                ];
                XLSX.utils.book_append_sheet(wb, wsTrial, 'Khach_Dung_Thu');

                XLSX.writeFile(wb, `TTFL_BanQuyen_${stamp}.xlsx`);
                showToast(`Đã xuất file TTFL_BanQuyen_${stamp}.xlsx (${paidRows.length} khách, ${trialRows.length} dùng thử)!`);
            } else {
                // Dự phòng xuất CSV UTF-8 nếu mạng chặn CDN SheetJS
                const rows = paidRows.length ? paidRows : trialRows;
                if (!rows.length) return showToast('Chưa có dữ liệu để xuất!');
                const headers = Object.keys(rows[0]);
                const csv = '\uFEFF' + [headers.join(',')]
                    .concat(rows.map((r) => headers.map((h) => `"${String(r[h] || '').replace(/"/g, '""')}"`).join(',')))
                    .join('\r\n');
                const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = `TTFL_BanQuyen_${stamp}.csv`;
                a.click();
                showToast('Đã xuất file CSV dự phòng!');
            }
        } catch (e) {
            showToast('Lỗi xuất Excel: ' + e.message);
        } finally {
            $('btnExport').disabled = false;
        }
    }

    // Tự đăng nhập nếu còn phiên trong tab hiện tại
    $('pwdInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
    if (STATE.pwd) {
        loadData().then(() => {
            $('loginView').classList.add('hidden');
            $('appView').classList.remove('hidden');
        }).catch(() => {
            STATE.pwd = '';
            sessionStorage.removeItem('ttfl_admin_pwd');
        });
    }
</script>
</body>
</html>
