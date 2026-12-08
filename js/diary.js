/**
 * 鱼饵 · 私密日记模块
 *
 * 安全模型（纯静态站下的轻量保密）：
 *  - 内容在浏览器端用 AES-256-GCM 加密后才写入 Supabase，数据库里只有密文；
 *    即使有人拿到 anon key 直接查表，也读不到日记。
 *  - 加密密钥由密码经 PBKDF2(310k 迭代) 派生；密码错误时 AES-GCM 校验失败，记录被跳过。
 *  - 密码本身在前端源码中，属于「轻量门禁」：防普通访客与拖库直读，
 *    防不了能提取源码密码的针对性攻击 —— 请勿在日记中存放敏感凭据。
 *  - 数据库端 RLS 仅开放 SELECT/INSERT；删除走带密码校验的 RPC（见仓库 SQL 说明）。
 *
 * 云端模式：日记存入 Supabase diary_entries 表
 * 本地模式：数据库不可达时降级 localStorage（同样加密）
 * 多语言：状态徽标 / 表单提示 / toast / 日期格式走 FishRainI18n
 */

class Diary {
    constructor() {
        this.PASSWORD = '7963';                 // 解锁口令（与删除 RPC 的口令保持一致）
        this.SALT = 'fishrain-diary-v1';         // PBKDF2 固定盐（单人日记场景，保证一次派生即可解全部记录）
        this.ITERATIONS = 310000;               // PBKDF2 迭代次数
        this.MAX_ENTRIES = 500;                 // 最多加载 500 条
        this.MAX_CONTENT_LEN = 2000;            // 单条日记最长 2000 字
        this.RATE_LIMIT_MS = 10 * 1000;         // 两次保存至少间隔 10 秒
        this.SESSION_KEY = 'fishrain_diary_pass';   // 解锁状态（关浏览器即失效）
        this.LOCAL_KEY = 'fishrain_diary_local';    // 本地降级存储
        this.RATE_KEY = 'diary_last_submit';

        const cfg = SITE_CONFIG.supabase;
        this.tableUrl = cfg.url + '/rest/v1/diary_entries';
        this.rpcUrl = cfg.url + '/rest/v1/rpc/delete_diary_entry';
        this.apiKey = cfg.anonKey;

        this.aesKey = null;      // 解锁后派生出的 CryptoKey
        this.entries = [];      // [{ id, content(明文), createdAt: Date }]
        this.skipped = 0;       // 无法解密的记录数
        this.online = false;
        this.submitting = false;
        this.dbState = 'loading';

        this.init();
        this.bindLangChange();
    }

    /* ---------- 多语言辅助 ---------- */

    lang() {
        return window.FishRainI18n ? FishRainI18n.get() : 'zh-CN';
    }

    t(key, vars) {
        return window.FishRainI18n ? FishRainI18n.t(key, vars) : key;
    }

    bindLangChange() {
        window.addEventListener('fishrain:langchange', () => {
            this.renderStatus(this.dbState);
            this.renderDays();
        });
    }

    /* ---------- 初始化 ---------- */

    init() {
        this.bindLockForm();
        this.bindDiaryForm();
        this.bindRelock();

        // 已有解锁口令（同一浏览器会话内）：免再次输入，直接派生密钥进入
        const cached = sessionStorage.getItem(this.SESSION_KEY);
        if (cached) {
            this.deriveKey(cached).then(() => this.openPanel());
            return;
        }
        document.getElementById('diaryLock').hidden = false;
    }

    /* ---------- 锁屏 ---------- */

    bindLockForm() {
        const form = document.getElementById('diaryUnlockForm');
        const input = document.getElementById('diaryPassword');
        if (!form) return;

        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            const pass = input.value;
            if (!pass) return;

            if (pass !== this.PASSWORD) {
                this.lockError(this.t('diary.wrongPassword'));
                return;
            }
            this.lockError('');

            if (!this.cryptoAvailable()) {
                this.lockError(this.t('diary.noCrypto'));
                return;
            }

            sessionStorage.setItem(this.SESSION_KEY, pass);
            await this.deriveKey(pass);
            this.openPanel();
        });
    }

    lockError(msg) {
        const el = document.getElementById('diaryLockError');
        const card = document.getElementById('diaryLock');
        if (!el || !card) return;
        el.textContent = msg;
        if (msg) {
            card.classList.remove('shake');
            void card.offsetWidth; // 重置动画
            card.classList.add('shake');
        }
    }

    cryptoAvailable() {
        return !!(window.crypto && window.crypto.subtle);
    }

    bindRelock() {
        const btn = document.getElementById('diaryRelock');
        if (!btn) return;
        btn.addEventListener('click', () => {
            sessionStorage.removeItem(this.SESSION_KEY);
            location.reload();
        });
    }

    async openPanel() {
        document.getElementById('diaryLock').hidden = true;
        document.getElementById('diaryPanel').hidden = false;
        this.renderStatus('loading');
        await this.loadEntries();
    }

    /* ---------- 加密（Web Crypto：PBKDF2 派生 + AES-256-GCM） ---------- */

    async deriveKey(password) {
        const enc = new TextEncoder();
        const base = await crypto.subtle.importKey(
            'raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']
        );
        this.aesKey = await crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt: enc.encode(this.SALT), iterations: this.ITERATIONS, hash: 'SHA-256' },
            base,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    /* 明文 -> "v1.<iv Base64>.<密文 Base64>" */
    async encryptText(text) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const buf = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv },
            this.aesKey,
            new TextEncoder().encode(text)
        );
        return 'v1.' + this.b64(iv) + '.' + this.b64(new Uint8Array(buf));
    }

    /* 密文 -> 明文；密码不符或数据损坏时抛异常 */
    async decryptText(payload) {
        try {
            const parts = String(payload).split('.');
            if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('bad format');
            const iv = this.unb64(parts[1]);
            const data = this.unb64(parts[2]);
            const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, this.aesKey, data);
            return new TextDecoder().decode(buf);
        } catch (e) {
            throw new Error('decrypt failed');
        }
    }

    b64(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return btoa(s);
    }

    unb64(str) {
        const bin = atob(str);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    /* ---------- 云端读写 ---------- */

    apiHeaders(extra) {
        const headers = {
            apikey: this.apiKey,
            Authorization: 'Bearer ' + this.apiKey
        };
        return Object.assign(headers, extra || {});
    }

    async loadEntries() {
        try {
            const res = await fetch(
                this.tableUrl +
                    '?select=id,content,created_at' +
                    '&order=created_at.desc&limit=' + this.MAX_ENTRIES,
                { headers: this.apiHeaders() }
            );
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const rows = await res.json();
            this.online = true;

            this.entries = [];
            this.skipped = 0;
            for (const r of rows) {
                try {
                    const text = await this.decryptText(r.content);
                    this.entries.push({ id: r.id, content: text, createdAt: new Date(r.created_at) });
                } catch (e) {
                    this.skipped++; // 密码不符或垃圾数据，隐藏不渲染
                }
            }
            this.renderStatus('online');
        } catch (e) {
            console.warn('云端数据库不可达，降级为本地模式:', e);
            this.online = false;
            this.loadLocal();
            this.renderStatus('offline');
        }
        this.renderDays();
    }

    async saveToCloud(payload) {
        const res = await fetch(this.tableUrl, {
            method: 'POST',
            headers: this.apiHeaders({
                'Content-Type': 'application/json',
                Prefer: 'return=representation'
            }),
            body: JSON.stringify({ content: payload })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
    }

    async deleteFromCloud(id) {
        const res = await fetch(this.rpcUrl, {
            method: 'POST',
            headers: this.apiHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ p_id: id, p_pass: this.PASSWORD })
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const ok = await res.json();
        if (ok !== true) throw new Error('rpc rejected');
    }

    /* ---------- 本地缓存（降级方案，同样只存密文） ---------- */

    loadLocal() {
        this.entries = [];
        this.skipped = 0;
        let rows = [];
        try {
            const saved = localStorage.getItem(this.LOCAL_KEY);
            const parsed = saved ? JSON.parse(saved) : [];
            if (Array.isArray(parsed)) rows = parsed;
        } catch (e) { /* 数据损坏时按空处理 */ }
        rows.forEach(r => {
            // 本地记录是同步读取，逐条异步解密
            this.decryptText(r.content)
                .then(text => {
                    this.entries.push({ id: r.id, content: text, createdAt: new Date(r.created_at) });
                    this.entries.sort((a, b) => b.createdAt - a.createdAt);
                    this.renderDays();
                })
                .catch(() => { this.skipped++; });
        });
    }

    saveLocal(payload) {
        let rows = [];
        try {
            const saved = localStorage.getItem(this.LOCAL_KEY);
            const parsed = saved ? JSON.parse(saved) : [];
            if (Array.isArray(parsed)) rows = parsed;
        } catch (e) { /* 忽略 */ }
        const row = {
            id: 'local-' + Date.now(),
            content: payload,
            created_at: new Date().toISOString()
        };
        rows.unshift(row);
        try {
            localStorage.setItem(this.LOCAL_KEY, JSON.stringify(rows.slice(0, this.MAX_ENTRIES)));
        } catch (e) {
            console.error('保存本地日记失败:', e);
        }
        return row;
    }

    removeLocal(id) {
        try {
            const saved = localStorage.getItem(this.LOCAL_KEY);
            const rows = saved ? JSON.parse(saved) : [];
            if (Array.isArray(rows)) {
                localStorage.setItem(this.LOCAL_KEY, JSON.stringify(rows.filter(r => r.id !== id)));
            }
        } catch (e) { /* 忽略 */ }
    }

    /* ---------- 表单 ---------- */

    bindDiaryForm() {
        const form = document.getElementById('diaryForm');
        if (!form) return;
        form.addEventListener('submit', (e) => {
            e.preventDefault();
            this.addEntry();
        });
    }

    isRateLimited() {
        const last = parseInt(sessionStorage.getItem(this.RATE_KEY) || '0', 10);
        return Date.now() - last < this.RATE_LIMIT_MS;
    }

    async addEntry() {
        if (this.submitting || !this.aesKey) return;
        const input = document.getElementById('diaryContent');
        if (!input) return;

        const text = input.value.trim();
        if (!text) {
            UTILS.showToast(this.t('diary.tEmpty'));
            return;
        }
        if (text.length > this.MAX_CONTENT_LEN) {
            UTILS.showToast(this.t('diary.tContentMax', { n: this.MAX_CONTENT_LEN }));
            return;
        }
        if (this.isRateLimited()) {
            UTILS.showToast(this.t('diary.tRate'));
            return;
        }

        this.submitting = true;
        this.setSubmitState(true);

        try {
            const payload = await this.encryptText(text);

            if (this.online) {
                const rows = await this.saveToCloud(payload);
                const row = rows[0];
                this.entries.unshift({ id: row.id, content: text, createdAt: new Date(row.created_at) });
                UTILS.showToast(this.t('diary.tSuccess'));
            } else {
                const row = this.saveLocal(payload);
                this.entries.unshift({ id: row.id, content: text, createdAt: new Date(row.created_at) });
                UTILS.showToast(this.t('diary.tLocal'));
            }
        } catch (e) {
            console.error('云端写入失败，转为本地保存:', e);
            try {
                const payload = await this.encryptText(text);
                const row = this.saveLocal(payload);
                this.entries.unshift({ id: row.id, content: text, createdAt: new Date(row.created_at) });
                UTILS.showToast(this.t('diary.tFail'));
            } catch (e2) {
                console.error('本地保存也失败:', e2);
            }
        }

        sessionStorage.setItem(this.RATE_KEY, String(Date.now()));
        input.value = '';
        this.renderDays();
        this.submitting = false;
        this.setSubmitState(false);
    }

    setSubmitState(disabled) {
        const btn = document.querySelector('#diaryForm button[type="submit"]');
        if (!btn) return;
        btn.disabled = disabled;
        btn.textContent = this.t(disabled ? 'diary.submitting' : 'diary.submit');
    }

    /* ---------- 删除 ---------- */

    async deleteEntry(id) {
        if (!confirm(this.t('diary.delConfirm'))) return;
        try {
            if (this.online) {
                await this.deleteFromCloud(id);
            } else {
                this.removeLocal(id);
            }
            this.entries = this.entries.filter(en => en.id !== id);
            UTILS.showToast(this.t('diary.tDeleted'));
            this.renderDays();
        } catch (e) {
            console.error('删除失败:', e);
            UTILS.showToast(this.t('diary.delFail'));
        }
    }

    /* ---------- 渲染 ---------- */

    renderStatus(state) {
        const el = document.getElementById('dbStatus');
        if (!el) return;
        this.dbState = state;
        const map = {
            loading: 'diary.dbLoading',
            online: 'diary.dbOnline',
            offline: 'diary.dbOffline'
        };
        el.textContent = map[state] ? this.t(map[state]) : '';
        el.dataset.state = state;
    }

    /* 按本地日期分组：今天在最上面，同一天内新写的在上面 */
    renderDays() {
        const container = document.getElementById('diaryDays');
        if (!container) return;

        if (this.entries.length === 0) {
            container.innerHTML = `<p style="text-align:center; padding:2rem; color:var(--text-secondary);">${this.t('diary.emptyDiary')}</p>`;
            return;
        }

        const sorted = this.entries.slice().sort((a, b) => b.createdAt - a.createdAt);
        const groups = [];
        const todayKey = this.dateKey(new Date());
        const yesterdayKey = this.dateKey(new Date(Date.now() - 86400000));

        for (const en of sorted) {
            const key = this.dateKey(en.createdAt);
            let g = groups.length ? groups[groups.length - 1] : null;
            if (!g || g.key !== key) {
                g = { key: key, date: en.createdAt, items: [] };
                groups.push(g);
            }
            g.items.push(en);
        }

        let html = groups.map(g => {
            const label = g.key === todayKey
                ? this.t('diary.today')
                : (g.key === yesterdayKey ? this.t('diary.yesterday') : this.dayLabel(g.date));
            const items = g.items.map(en => `
            <div class="diary-entry slide-in">
                <button type="button" class="diary-entry-del" data-del-id="${this.escapeHtml(String(en.id))}" aria-label="${this.escapeHtml(this.t('diary.delAria'))}">✕</button>
                <div class="diary-entry-time">${this.escapeHtml(this.timeLabel(en.createdAt))}</div>
                <div class="diary-entry-content">${this.escapeHtml(en.content)}</div>
            </div>`).join('');
            return `
            <div class="diary-day">
                <div class="diary-day-header">
                    <span class="diary-day-date">${this.escapeHtml(label)}</span>
                    <span class="diary-day-count">× ${g.items.length}</span>
                </div>
                ${items}
            </div>`;
        }).join('');

        if (this.skipped > 0) {
            html += `<p class="diary-skip">${this.escapeHtml(this.t('diary.skipWarn', { n: this.skipped }))}</p>`;
        }
        container.innerHTML = html;

        container.querySelectorAll('.diary-entry-del').forEach(btn => {
            btn.addEventListener('click', () => this.deleteEntry(btn.dataset.delId));
        });
    }

    dateKey(d) {
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }

    dayLabel(d) {
        return d.toLocaleDateString(this.lang(), { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
    }

    timeLabel(d) {
        return d.toLocaleTimeString(this.lang(), { hour: '2-digit', minute: '2-digit' });
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }
}

// 页面加载完成后初始化
document.addEventListener('DOMContentLoaded', function () {
    new Diary();
});
