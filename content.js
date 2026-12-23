// 飞书文档复制插件（含图片）
// 功能：1) 解除飞书文档的复制/选择限制；2) 自动滚动采集虚拟列表全文；
//       3) 按 block 结构还原为干净 HTML / Markdown；4) 图片转 dataURL 内联后复制或打包下载。
// 说明：仅处理当前已登录、已打开的页面 DOM，不调用任何飞书私有接口。

(() => {
    'use strict';
    if (window.__fscpLoaded) return;
    window.__fscpLoaded = true;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const ZW_RE = /[\u200B-\u200D\uFEFF]/g;

    // ============================================================
    // 1. 解除复制 / 选择限制
    // ============================================================
    const UNLOCK_CSS = `
        *, *::before, *::after {
            -webkit-user-select: text !important;
            -moz-user-select: text !important;
            -ms-user-select: text !important;
            user-select: text !important;
            -webkit-touch-callout: default !important;
        }
        ::selection { background: rgba(51, 112, 255, 0.28) !important; }
    `;
    function injectUnlockStyle() {
        if (document.getElementById('__fscp-unlock-style')) return;
        const style = document.createElement('style');
        style.id = '__fscp-unlock-style';
        style.textContent = UNLOCK_CSS;
        (document.head || document.documentElement).appendChild(style);
    }

    // 仅在文档页面激活（避免在其它网站误注入样式/按钮）
    let ACTIVE = false;
    let unlockEnabled = false;

    function enableUnlock() {
        if (unlockEnabled) return;
        unlockEnabled = true;
        injectUnlockStyle();
        // 阻止页面在捕获阶段用 stopPropagation/preventDefault 拦截选中与右键
        ['selectstart', 'contextmenu', 'dragstart'].forEach((type) => {
            window.addEventListener(type, (e) => {
                e.stopImmediatePropagation();
            }, true);
        });
    }

    // 内部复制标记：我们自己的 execCommand('copy') 不允许页面 copy 监听器改写剪贴板
    let internalCopy = false;
    document.addEventListener('copy', (e) => {
        if (internalCopy) e.stopImmediatePropagation();
    }, true);

    // ============================================================
    // 2. 基础工具
    // ============================================================
    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function escMd(s) {
        return String(s || '').replace(/([\\`*_{}\[\]])/g, '\\$1');
    }

    function sanitizeFileName(name, fallback) {
        const n = String(name || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
        return n || fallback || '飞书文档';
    }

    function dataUrlToBytes(dataUrl) {
        const idx = dataUrl.indexOf(',');
        const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8;
    }

    function mimeFromDataUrl(dataUrl) {
        const m = /^data:([^;,]+)/.exec(dataUrl || '');
        return m ? m[1].toLowerCase() : 'image/png';
    }

    function extFromMime(mime) {
        if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg';
        if (mime === 'image/svg+xml') return 'svg';
        if (mime === 'image/gif') return 'gif';
        if (mime === 'image/webp') return 'webp';
        if (mime === 'image/bmp') return 'bmp';
        if (mime === 'image/avif') return 'avif';
        return 'png';
    }

    // ---- 图片真实格式嗅探 + 规范化（飞书粘贴上传只认真实且受支持的图片格式）----
    // 飞书粘贴 HTML 时会对每张 <img> 发起上传；data URL 的 MIME 与真实字节不符
    // （如服务端返回 application/octet-stream，或 .webp 里其实是 PNG）会直接报「上传图片失败」。
    const FEISHU_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    let lastImageStats = [];

    function sniffImageMime(u8) {
        if (!u8 || u8.length < 4) return '';
        const ascii = (s) => Array.from(u8.slice(s, s + 4)).map((c) => String.fromCharCode(c)).join('');
        if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'image/png';
        if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'image/jpeg';
        if (ascii(0) === 'GIF8') return 'image/gif';
        if (ascii(0) === 'RIFF' && ascii(8) === 'WEBP') return 'image/webp';
        if (ascii(0) === 'BM') return 'image/bmp';
        if ((u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2a && u8[3] === 0x00) ||
            (u8[0] === 0x4d && u8[1] === 0x4d && u8[2] === 0x00 && u8[3] === 0x2a)) return 'image/tiff';
        if (u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0x01 && u8[3] === 0x00) return 'image/x-icon';
        if (u8.length >= 12 && ascii(4) === 'ftyp') {
            const brand = ascii(8).toLowerCase();
            if (brand === 'avif' || brand === 'avis') return 'image/avif';
            if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return 'image/heic';
        }
        try {
            const head = new TextDecoder('utf-8').decode(u8.slice(0, 160)).replace(/^\uFEFF/, '').trimStart().toLowerCase();
            if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
        } catch (_) {}
        return '';
    }

    function base64HeadBytes(payloadB64, n = 200) {
        try {
            const bin = atob(payloadB64.slice(0, n));
            const u8 = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
            return u8;
        } catch (_) {
            return new Uint8Array(0);
        }
    }

    function loadImageEl(dataUrl) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error('image decode failed'));
            img.src = dataUrl;
        });
    }

    async function drawToDataUrl(img, targetMime, maxSide = 4096, quality = 0.92) {
        let w = img.naturalWidth || img.width || 0;
        let h = img.naturalHeight || img.height || 0;
        let cw = w, ch = h;
        if (!w || !h) {
            // SVG 等无固有尺寸的图：按 512 画布缩放绘制
            cw = 512; ch = 512;
            const canvas = document.createElement('canvas');
            canvas.width = cw; canvas.height = ch;
            const ctx = canvas.getContext('2d');
            if (targetMime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch); }
            ctx.drawImage(img, 0, 0, cw, ch);
            return canvas.toDataURL(targetMime, quality);
        }
        const scale = Math.min(1, maxSide / Math.max(w, h));
        cw = Math.max(1, Math.round(w * scale));
        ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw; canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (targetMime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch); }
        ctx.drawImage(img, 0, 0, cw, ch);
        return canvas.toDataURL(targetMime, quality);
    }

    async function convertImageDataUrl(dataUrl, targetMime, maxSide = 4096) {
        const img = await loadImageEl(dataUrl);
        let out = await drawToDataUrl(img, targetMime, maxSide, 0.92);
        if (targetMime === 'image/png' && Math.floor(out.length * 3 / 4) > 10 * 1024 * 1024) {
            out = await drawToDataUrl(img, 'image/jpeg', maxSide, 0.9);
        }
        return out;
    }

    async function normalizeImageDataUrl(dataUrl) {
        if (!dataUrl || typeof dataUrl !== 'string') return dataUrl;
        const m = /^data:([^;,]*)(;base64)?,/i.exec(dataUrl);
        if (!m) return dataUrl;
        let declared = (m[1] || '').trim().toLowerCase();
        if (declared === 'image/jpg' || declared === 'image/pjpeg') declared = 'image/jpeg';
        const payload = dataUrl.slice(m[0].length);
        if (!m[2]) {
            try {
                const blob = await (await fetch(dataUrl)).blob();
                const b64 = await new Promise((res, rej) => {
                    const fr = new FileReader();
                    fr.onload = () => res(String(fr.result).split(',')[1] || '');
                    fr.onerror = () => rej(fr.error);
                    fr.readAsDataURL(blob);
                });
                return await normalizeImageDataUrl(`data:${blob.type || declared || 'image/png'};base64,${b64}`);
            } catch (_) {
                return dataUrl;
            }
        }

        const real = sniffImageMime(base64HeadBytes(payload));
        const mime = real || (declared.startsWith('image/') ? declared : '');
        const approxBytes = Math.floor(payload.length * 3 / 4);

        if (mime && FEISHU_IMAGE_MIMES.has(mime)) {
            let out = `data:${mime};base64,${payload}`;
            if (mime !== 'image/gif' && approxBytes > 4 * 1024 * 1024) {
                try {
                    const img = await loadImageEl(out);
                    const w = img.naturalWidth || img.width || 0;
                    const h = img.naturalHeight || img.height || 0;
                    const needScale = Math.max(w, h) > 4096;
                    const needSize = approxBytes > 12 * 1024 * 1024;
                    if (w && h && (needScale || needSize)) {
                        let re = await drawToDataUrl(img, mime === 'image/png' ? 'image/png' : 'image/jpeg', 4096, 0.92);
                        if (mime === 'image/png' && Math.floor(re.length * 3 / 4) > 12 * 1024 * 1024) {
                            re = await drawToDataUrl(img, 'image/jpeg', 4096, 0.9);
                        }
                        out = re;
                    }
                } catch (_) {}
            }
            return out;
        }

        // 飞书不支持的格式（avif/heic/bmp/tiff/svg/ico 或 MIME 不明）统一转 PNG/JPEG
        const srcUrl = `data:${real || 'application/octet-stream'};base64,${payload}`;
        try {
            const png = await convertImageDataUrl(srcUrl, 'image/png', 4096);
            if (png && png.length > 64) return png;
        } catch (_) {}
        if (real) return `data:${real};base64,${payload}`;
        return dataUrl;
    }

    // ============================================================
    // 3. 页面 UI：悬浮按钮 / 提示 / 框选
    // ============================================================
    let toastEl = null;
    let toastTimer = null;
    function toast(msg, duration = 2400, isError = false) {
        if (!document.body) return;
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.id = 'fscp-toast';
            document.body.appendChild(toastEl);
        }
        toastEl.textContent = msg;
        toastEl.classList.toggle('fscp-error', !!isError);
        toastEl.classList.add('fscp-show');
        if (toastTimer) clearTimeout(toastTimer);
        if (duration > 0) {
            toastTimer = setTimeout(() => {
                if (toastEl) toastEl.classList.remove('fscp-show');
            }, duration);
        }
    }

    const FAB_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="8" y="2" width="8" height="4" rx="1"/>
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>
        <path d="M8 11h8M8 15h5"/>
    </svg>`;

    let fabEl = null;
    function ensureFab() {
        if (!document.body) return;
        if (fabEl && fabEl.isConnected) return;
        if (fabEl && !fabEl.isConnected) fabEl = null;
        fabEl = document.createElement('button');
        fabEl.id = 'fscp-fab';
        fabEl.type = 'button';
        fabEl.title = '复制整篇文档（含图片）';
        fabEl.innerHTML = FAB_SVG;
        fabEl.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            copyAll(true);
        });
        document.body.appendChild(fabEl);
    }

    function isFeishuHost() {
        return /(^|\.)(feishu\.cn|larksuite\.com|feishu\.net|larkoffice\.com)$/i.test(location.hostname);
    }

    // 飞书官方域名沿用原规则；自定义域名（专属单位 / 私有化）按 docx/docs/wiki 等文档路由或飞书文档特征 DOM 激活
    function isDocPage() {
        // /manual/：飞书手册阅读器（如 aipoju.com/manual/<uuid>?kind=formal），DOM 不是 docx 块结构
        const route = /^\/(docx|docs|wiki|mindnotes|slides|manual)\//i;
        if (isFeishuHost()) return route.test(location.pathname);
        return route.test(location.pathname) || /^#\/(docx|docs|wiki|manual)\//i.test(location.hash);
    }

    function hasFeishuDomSignature() {
        try {
            return !!document.querySelector('[data-block-id],[data-block-type],.lark-editor,.docx-content,.ace-line,.handbook-reader-content,.handbook-reader-main,.manual-article,.handbook-manual-article');
        } catch (_) {
            return false;
        }
    }

    function activate() {
        if (!ACTIVE) {
            ACTIVE = true;
            enableUnlock();
        }
        if (document.body) ensureFab();
    }

    function whenBody(fn) {
        if (document.body) fn();
        else document.addEventListener('DOMContentLoaded', fn, { once: true });
    }

    if (isDocPage()) activate();
    whenBody(() => {
        if (!ACTIVE && hasFeishuDomSignature()) activate();
        if (ACTIVE) ensureFab();
    });
    // 兼容 SPA 路由切换（先打开首页再进入文档；手册页之间切换正文会整体替换）
    let lastHref = location.href;
    setInterval(() => {
        if (location.href === lastHref) return;
        lastHref = location.href;
        if (pickedEl && !pickedEl.isConnected) pickedEl = null;
        if (toastEl && !toastEl.isConnected) { toastEl = null; toastTimer = null; }
        if (fabEl && !fabEl.isConnected) fabEl = null;
        if (isDocPage() || hasFeishuDomSignature()) activate();
        if (ACTIVE) ensureFab();
    }, 800);

    // 框选区域
    let pickedEl = null;
    let pickerOn = false;
    function startPicker() {
        if (pickerOn) return;
        pickerOn = true;
        let hoverEl = null;
        const onMove = (e) => {
            const t = e.target;
            if (!t || t.nodeType !== 1) return;
            if (t === hoverEl) return;
            if (hoverEl) hoverEl.classList.remove('fscp-pick-hover');
            hoverEl = t;
            hoverEl.classList.add('fscp-pick-hover');
        };
        const onClick = (e) => {
            e.preventDefault();
            e.stopImmediatePropagation();
            let t = e.target;
            if (t && t.nodeType === 1) {
                const block = t.closest('[data-block-id]');
                if (block) t = block;
            }
            pickedEl = t;
            cleanup();
            toast('已选定区域，重新点击复制/下载即可', 2600);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') {
                cleanup();
                toast('已取消框选', 1600);
            }
        };
        const cleanup = () => {
            pickerOn = false;
            if (hoverEl) hoverEl.classList.remove('fscp-pick-hover');
            document.removeEventListener('mousemove', onMove, true);
            document.removeEventListener('click', onClick, true);
            document.removeEventListener('keydown', onKey, true);
        };
        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('click', onClick, true);
        document.addEventListener('keydown', onKey, true);
        toast('请点击要复制的文档区域（Esc 取消）', 0);
    }

    // ============================================================
    // 4. 定位文档根节点
    // ============================================================
    const ROOT_SELECTORS = [
        '.handbook-reader-content',
        '.handbook-reader-pane',
        '.handbook-reader-main',
        '.manual-article',
        '.docx-content',
        '.editor-container',
        '.bear-web-x-container',
        '.doc-content',
        '[class*="docx-content"]',
        '[class*="editor-container"]',
        '[class*="docx-container"]',
        '.lark-editor',
        'main',
        'article'
    ];

    function topBlocks(container) {
        if (!container) return [];
        const all = container.querySelectorAll('[data-block-id]');
        const out = [];
        for (const b of all) {
            if (!b.getAttribute('data-block-id')) continue;
            let p = b.parentElement;
            let nested = false;
            while (p && p !== container) {
                if (p.hasAttribute && p.hasAttribute('data-block-id')) {
                    nested = true;
                    break;
                }
                p = p.parentElement;
            }
            if (!nested) out.push(b);
        }
        return out;
    }

    function findDocRoot() {
        if (pickedEl && pickedEl.isConnected) return pickedEl;

        const blocks = topBlocks(document.body);
        if (blocks.length >= 2) {
            const need = Math.ceil(blocks.length * 0.85);
            let cur = blocks[0].parentElement;
            while (cur && cur !== document.body) {
                if (topBlocks(cur).length >= need) return cur;
                cur = cur.parentElement;
            }
            return blocks[0].parentElement || document.body;
        }

        let best = null;
        let bestScore = 0;
        for (const sel of ROOT_SELECTORS) {
            let el;
            try { el = document.querySelector(sel); } catch (_) { continue; }
            if (!el || !el.isConnected) continue;
            const textLen = (el.innerText || '').length;
            if (textLen < 20) continue;
            const score = textLen + el.querySelectorAll('img').length * 60;
            if (score > bestScore) {
                bestScore = score;
                best = el;
            }
        }
        return best || document.body;
    }

    function findScroller(root) {
        let el = root;
        while (el && el !== document.body && el !== document.documentElement) {
            try {
                const cs = getComputedStyle(el);
                const oy = cs.overflowY;
                if (/(auto|scroll|overlay)/.test(oy) && el.scrollHeight > el.clientHeight + 20) return el;
            } catch (_) {}
            el = el.parentElement;
        }
        return document.scrollingElement || document.documentElement;
    }

    // ============================================================
    // 4.5 手册（manual / handbook）适配
    // 飞书手册阅读器不是 [data-block-id] 结构：正文在 article.manual-article > section 中，
    // 图片是 figure.manual-figure 里的懒加载 blob: 图片，部分区块带 data-manual-copy="blocked"。
    // ============================================================
    // 只把「真正的 <article> 正文」认作手册根节点。
    // 关键：不能返回 .handbook-reader-content 之类的包裹容器——页面骨架/加载阶段它已存在
    // （只有标题和站点 logo/头像），若被当成正文会把整页 chrome 的十几张头像图一起抓走。
    function manualArticleEl(root) {
        if (!root) return null;
        try {
            if (root.tagName === 'ARTICLE') return root;
            return root.querySelector('article.handbook-manual-article, article.manual-article, article') || null;
        } catch (_) { return null; }
    }

    function manualHasContent(root) {
        const art = manualArticleEl(root);
        if (!art || !art.isConnected) return false;
        try {
            const secs = art.querySelectorAll('section');
            if (secs.length) {
                // 骨架阶段可能有空 section，要求里面真有文字
                let textLen = 0;
                for (const sec of secs) textLen += (sec.innerText || sec.textContent || '').replace(/\s+/g, '').length;
                return textLen > 20;
            }
            return ((art.innerText || art.textContent || '').replace(/\s+/g, '').length > 20);
        } catch (_) { return false; }
    }

    function manualRootEl() {
        try {
            // 同页可能出现旧/隐藏的文章节点（SPA 切换、桌面/移动双布局），选可见且正文最长的那一篇
            let best = null;
            let bestScore = -Infinity;
            const seen = new Set();
            document.querySelectorAll('article.manual-article, article.handbook-manual-article, .handbook-reader-content article, .handbook-reader-main article').forEach((art) => {
                if (seen.has(art)) return;
                seen.add(art);
                if (!art.isConnected) return;
                if (!manualHasContent(art)) return;
                const textLen = ((art.innerText || art.textContent || '').replace(/\s+/g, '')).length;
                let visible = true;
                try {
                    const rect = art.getBoundingClientRect();
                    const cs = getComputedStyle(art);
                    visible = cs.display !== 'none' && cs.visibility !== 'hidden' && (rect.width > 0 || rect.height > 0);
                } catch (_) {}
                const score = textLen + (visible ? 1000000 : 0) + art.querySelectorAll('section').length * 1000;
                if (score > bestScore) { bestScore = score; best = art; }
            });
            return best;
        } catch (_) { return null; }
    }

    // 记录上次成功提取的手册正文指纹，SPA 切篇时用来识别「URL 已变但页面还是旧文章」
    let lastManualSig = { href: '', sig: '' };
    function manualContentSig(art) {
        if (!art) return '';
        try {
            const t = (art.innerText || art.textContent || '').replace(/\s+/g, '');
            return t.length + ':' + t.slice(0, 80);
        } catch (_) { return ''; }
    }

    // 手册页是 SPA 渲染：刚切到新章节时可能还是骨架屏或旧正文，等真正的 article 正文出现并稳定后再提取
    async function waitManualRoot(onProgress) {
        const hrefNow = location.href;
        const prev = lastManualSig;
        const switched = !!prev.sig && prev.href !== hrefNow;
        let root = null;
        let prevSig = '';
        for (let i = 0; i < 60; i++) { // 最多约 15 秒
            root = manualRootEl();
            if (root) {
                const sig = manualContentSig(root);
                const staleOld = switched && sig === prev.sig; // URL 变了但正文还是上一篇
                if (!staleOld) {
                    if (sig === prevSig) {
                        // 连续两次读到相同正文，认为渲染稳定
                        lastManualSig = { href: hrefNow, sig };
                        return root;
                    }
                    prevSig = sig;
                }
            }
            if (onProgress && i % 4 === 0) onProgress(root ? '等待手册正文更新…' : '等待手册正文加载…');
            await sleep(250);
        }
        root = manualRootEl();
        if (root) {
            lastManualSig = { href: hrefNow, sig: manualContentSig(root) };
            return root;
        }
        throw new Error('手册正文尚未加载完成或页面结构变化，请稍等正文出现后重试');
    }

    // ---------- 手册附件卡片（zip / pdf 等）：解析下载链接 ----------
    // 附件卡片 DOM 里没有 href，点下载按钮时页面先调接口拿地址，再动态建 <a href> 并 click()。
    // 复制前用主世界钩子截获这个地址，阻止真正开新标签；快照里再把卡片换成可点击的下载链接。
    let dlHookState = 0; // 0 未安装 / 1 已安装 / -1 安装失败
    let lastManualFileStats = { total: 0, resolved: 0 };

    async function ensureDlHook() {
        if (dlHookState === 1) return true;
        if (dlHookState === -1) return false;
        try {
            const res = await chrome.runtime.sendMessage({ type: 'FSCP_ENSURE_DL_HOOK' });
            if (res && res.ok) { dlHookState = 1; return true; }
        } catch (_) {}
        dlHookState = -1;
        return false;
    }

    async function captureManualDlUrl(btn) {
        const root = document.documentElement;
        let got = '';
        const onMsg = (ev) => {
            const d = ev && ev.data;
            if (d && typeof d === 'object' && typeof d.__fscpDlHref === 'string') got = d.__fscpDlHref;
        };
        window.addEventListener('message', onMsg);
        try { root.setAttribute('data-fscp-dl-arm', '1'); root.removeAttribute('data-fscp-dl'); } catch (_) {}
        try { btn.click(); } catch (_) {}
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline && !got) {
            try {
                const attr = root.getAttribute('data-fscp-dl');
                if (attr) got = attr;
            } catch (_) {}
            if (!got) await sleep(120);
        }
        try { root.removeAttribute('data-fscp-dl-arm'); root.removeAttribute('data-fscp-dl'); } catch (_) {}
        window.removeEventListener('message', onMsg);
        return got;
    }

    async function resolveManualFileLinks(art, onProgress) {
        lastManualFileStats = { total: 0, resolved: 0 };
        if (!art || !art.querySelectorAll) return lastManualFileStats;
        let cards = [];
        try {
            const seen = new Set();
            art.querySelectorAll('.handbook-file-wrap, .handbook-file-card').forEach((node) => {
                const card = node.matches('.handbook-file-wrap') ? node : (node.closest('.handbook-file-wrap') || node);
                if (seen.has(card)) return;
                if (!card.querySelector('.handbook-file-card, .handbook-card-title')) return;
                seen.add(card);
                cards.push(card);
            });
        } catch (_) { cards = []; }
        lastManualFileStats.total = cards.length;
        if (!cards.length) return lastManualFileStats;
        if (!(await ensureDlHook())) return lastManualFileStats;
        for (let i = 0; i < cards.length; i++) {
            const card = cards[i];
            if (!card.isConnected) continue;
            const btn = card.querySelector('button.handbook-block-icon-button:not([disabled])');
            if (!btn) continue;
            if (onProgress) onProgress(`解析附件下载链接 ${i + 1}/${cards.length}`);
            const href = await captureManualDlUrl(btn);
            if (/^https?:\/\//i.test(href)) {
                const nameEl = card.querySelector('.handbook-card-title');
                const name = ((nameEl && (nameEl.getAttribute('title') || nameEl.textContent)) || '').trim();
                card.setAttribute('data-fscp-file-url', href);
                if (name) card.setAttribute('data-fscp-file-name', name);
                lastManualFileStats.resolved++;
            }
            await sleep(80);
        }
        return lastManualFileStats;
    }

    // 把手册用 CSS class 表达的行内样式（加粗/斜体/代码/表头/提示块等）转成内联样式，
    // 否则 cleanInline 去掉 class 后会丢失格式；同时移除工具栏、行号等非正文元素。
    function manualEnhance(el) {
        if (!el || !el.querySelectorAll) return;
        const addStyle = (node, css) => {
            const old = node.getAttribute('style') || '';
            node.setAttribute('style', (old ? old.replace(/;\s*$/, '') + ';' : '') + css);
        };
        try {
            // 附件卡片：已捕获下载地址的，替换为可点击的下载链接卡片（粘到飞书后仍可点开下载）
            el.querySelectorAll('[data-fscp-file-url]').forEach((card) => {
                const url = card.getAttribute('data-fscp-file-url') || '';
                if (!/^https?:\/\//i.test(url)) return;
                const titleEl = card.querySelector('.handbook-card-title');
                const name = ((card.getAttribute('data-fscp-file-name') || '') || (titleEl && (titleEl.getAttribute('title') || titleEl.textContent)) || '附件').trim();
                let meta = '';
                try {
                    const tmp = card.cloneNode(true);
                    tmp.querySelectorAll('.handbook-card-title,.handbook-file-icon,button,.handbook-download-track,.handbook-download-status,.handbook-block-icon-button').forEach((n) => n.remove());
                    meta = (tmp.textContent || '').replace(/\s+/g, ' ').trim();
                } catch (_) {}
                const box = document.createElement('div');
                box.setAttribute('style', 'margin:10px 0;padding:8px 12px;border:1px solid #dee0e3;border-radius:6px;background:#f7f8fa;line-height:1.6');
                const a = document.createElement('a');
                a.setAttribute('href', url);
                a.setAttribute('style', 'color:#3370ff;font-weight:600;text-decoration:underline');
                a.textContent = '📎 ' + name;
                box.appendChild(a);
                if (meta) {
                    const sp = document.createElement('span');
                    sp.setAttribute('style', 'color:#8f959e;font-size:12px');
                    sp.textContent = ' · ' + meta;
                    box.appendChild(sp);
                }
                card.replaceWith(box);
            });
            el.querySelectorAll('.handbook-code-toolbar,.handbook-code-gutter,.handbook-block-icon-button,.handbook-copy-button,.handbook-download-track,.handbook-download-status,.handbook-block-error,picture source').forEach((n) => n.remove());
            el.querySelectorAll('.handbook-run-bold').forEach((n) => addStyle(n, 'font-weight:700;'));
            el.querySelectorAll('.handbook-run-italic').forEach((n) => addStyle(n, 'font-style:italic;'));
            el.querySelectorAll('.handbook-run-code').forEach((n) => addStyle(n, 'font-family:SFMono-Regular,Consolas,Menlo,monospace;background:#f5f6f7;padding:1px 4px;border-radius:3px;font-size:0.92em;'));
            el.querySelectorAll('.handbook-table-header').forEach((n) => { addStyle(n, 'font-weight:700;background:#f5f7fa;'); if (n.tagName === 'TD') { try { const th = document.createElement('th'); th.innerHTML = n.innerHTML; th.setAttribute('style', n.getAttribute('style') || ''); if (n.colSpan > 1) th.colSpan = n.colSpan; if (n.rowSpan > 1) th.rowSpan = n.rowSpan; n.replaceWith(th); } catch (_) {} } });
            el.querySelectorAll('.handbook-callout').forEach((n) => addStyle(n, 'background:#f0f4ff;border-left:3px solid #3370ff;border-radius:6px;padding:10px 14px;margin:10px 0;'));
            el.querySelectorAll('.handbook-quote').forEach((n) => addStyle(n, 'border-left:3px solid #d0d7de;margin:10px 0;padding:4px 14px;color:#57606a;'));
            el.querySelectorAll('.handbook-image-caption,.handbook-card-caption').forEach((n) => addStyle(n, 'color:#646a73;font-size:12px;text-align:center;margin-top:6px;'));
            el.querySelectorAll('figure.manual-figure, figure.handbook-manual-figure').forEach((fig) => {
                const img = fig.querySelector('img');
                if (!img || !(img.getAttribute('src') || '')) {
                    const ph = document.createElement('p');
                    ph.textContent = '[图片未加载成功]';
                    try { fig.replaceWith(ph); } catch (_) {}
                    return;
                }
                addStyle(fig, 'margin:14px 0;text-align:center;');
            });
            el.querySelectorAll('table').forEach((n) => { n.setAttribute('border', '1'); n.setAttribute('cellspacing', '0'); n.setAttribute('cellpadding', '6'); addStyle(n, 'border-collapse:collapse;width:100%;font-size:14px;'); });
            el.querySelectorAll('th,td').forEach((n) => addStyle(n, 'border:1px solid #d0d7de;padding:6px 10px;vertical-align:top;'));
            el.querySelectorAll('pre').forEach((n) => addStyle(n, 'background:#f6f8fa;border:1px solid #e5e7eb;border-radius:6px;padding:10px 12px;overflow:auto;font-size:13px;line-height:1.55;font-family:SFMono-Regular,Consolas,Menlo,monospace;white-space:pre-wrap;word-break:break-word;'));
            el.querySelectorAll('.handbook-code-block').forEach((n) => addStyle(n, 'margin:12px 0;'));
            el.querySelectorAll('[data-manual-copy],[data-manual-download]').forEach((n) => { n.removeAttribute('data-manual-copy'); n.removeAttribute('data-manual-download'); });
            el.querySelectorAll('a[href^="#"]').forEach((n) => { if (n.closest && n.closest('.manual-article')) n.removeAttribute('href'); });
        } catch (_) {}
    }

    // 懒加载图片加载完成后，把 currentSrc（可能是 <source> 的地址）写回 src 属性，保证快照里带 src
    function normalizeManualImgs(root) {
        const art = manualArticleEl(root) || root;
        if (!art || !art.querySelectorAll) return 0;
        let fixed = 0;
        try {
            art.querySelectorAll('figure.manual-figure img, figure.handbook-manual-figure img, img.handbook-block-image').forEach((img) => {
                const cur = img.currentSrc || '';
                const src = img.getAttribute('src') || '';
                if (cur && (!src || /^data:image\/(svg|gif)/i.test(src))) {
                    try { img.setAttribute('src', cur); fixed++; } catch (_) {}
                }
            });
        } catch (_) {}
        return fixed;
    }

    async function harvestManual(root, onProgress) {
        const art = manualArticleEl(root) || root;
        const scroller = findScroller(art);
        const docEl = document.scrollingElement || document.documentElement;
        const isWin = scroller === docEl || scroller === document.documentElement || scroller === document.body;
        const getTop = () => (isWin ? window.scrollY : scroller.scrollTop);
        const setTop = (v) => { try { if (isWin) window.scrollTo(0, v); else scroller.scrollTop = v; } catch (_) {} };
        const origTop = getTop();
        const figs = Array.from(art.querySelectorAll('figure.manual-figure, figure.handbook-manual-figure'));
        let loaded = 0;
        for (let i = 0; i < figs.length; i++) {
            const fig = figs[i];
            if (!fig.isConnected) continue;
            try { fig.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (_) {}
            const deadline = Date.now() + 5000;
            const ok = () => {
                const img = fig.querySelector('img');
                if (!img) return false;
                const src = img.getAttribute('src') || img.currentSrc || '';
                return !!src && img.complete && img.naturalWidth > 0;
            };
            while (Date.now() < deadline && !ok()) await sleep(120);
            if (ok()) loaded++;
            if (onProgress) onProgress(`加载手册图片 ${i + 1}/${figs.length}`);
            await sleep(50);
        }
        if (!figs.length) {
            // 没有 figure 时也轻量滚一遍，触发懒加载内容
            const vh = isWin ? innerHeight : scroller.clientHeight;
            const step = Math.max(240, Math.floor((vh || 700) * 0.8));
            const max = Math.max(art.scrollHeight || 0, docEl.scrollHeight || 0);
            for (let y = 0; y <= max; y += step) {
                setTop(y);
                await sleep(120);
            }
        }
        setTop(origTop);
        normalizeManualImgs(art);
        return { figures: figs.length, loaded };
    }

    function manualSnapshots(root) {
        const art = manualArticleEl(root) || root;
        const out = [];
        let title = '';
        try {
            const reader = art.closest && art.closest('.handbook-reader-content, .handbook-reader-main');
            const tEl = (reader && reader.querySelector('.handbook-page-title, .handbook-page-heading h1'))
                || document.querySelector('.handbook-page-title, .handbook-page-heading h1');
            if (tEl) title = (tEl.innerText || tEl.textContent || '').trim();
        } catch (_) {}
        if (!title) {
            const h1 = art.querySelector('h1');
            if (h1) title = (h1.innerText || '').trim();
        }
        if (!title) title = sanitizeFileName((document.title || '').replace(/\s*[-–|]\s*.*$/, ''), '').trim();
        if (title) out.push({ id: 'manual-title', type: 'page', manual: true, html: '<h1>' + escapeHtml(title) + '</h1>' });

        let secs = [];
        try { secs = Array.from(art.querySelectorAll(':scope > section')); } catch (_) { secs = []; }
        if (!secs.length) {
            secs = Array.from(art.querySelectorAll('section')).filter((sec) => {
                let p = sec.parentElement;
                while (p && p !== art) {
                    if (p.tagName === 'SECTION') return false;
                    p = p.parentElement;
                }
                return true;
            });
        }
        const seen = new Set();
        secs.forEach((sec, i) => {
            const key = sec.id || ('sec-' + i);
            if (seen.has(key)) return;
            seen.add(key);
            out.push({ id: 'manual-' + key, type: 'generic', manual: true, html: sec.outerHTML });
        });
        if (!secs.length) out.push({ id: 'manual-article', type: 'generic', manual: true, html: art.outerHTML });
        return out;
    }

    function inferBlockType(el) {
        const t = el.getAttribute('data-block-type');
        if (t) return t;
        const inner = el.querySelector('[data-block-type]');
        if (inner) return inner.getAttribute('data-block-type');
        const tag = (el.querySelector('h1,h2,h3,h4,h5,h6') || {}).tagName;
        if (tag) return tag.toLowerCase();
        return 'text';
    }

    function snapshotBlock(b) {
        return {
            id: b.getAttribute('data-block-id') || '',
            type: inferBlockType(b),
            html: b.outerHTML
        };
    }

    // ============================================================
    // 5. 自动滚动采集虚拟列表全文
    // ============================================================
    function mergeOrder(order, visibleIds) {
        let lastKnown = -1;
        for (let i = 0; i < visibleIds.length; i++) {
            const id = visibleIds[i];
            const known = order.indexOf(id);
            if (known !== -1) {
                lastKnown = known;
                continue;
            }
            let nextKnown = order.length;
            for (let j = i + 1; j < visibleIds.length; j++) {
                const k = order.indexOf(visibleIds[j]);
                if (k !== -1) {
                    nextKnown = k;
                    break;
                }
            }
            const insertAt = Math.min(lastKnown + 1, nextKnown);
            order.splice(insertAt, 0, id);
            lastKnown = insertAt;
        }
    }

    async function harvestAll(root, onProgress) {
        const scroller = findScroller(root);
        const isWin = scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body;
        const getTop = () => (isWin ? window.scrollY : scroller.scrollTop);
        const setTop = (v) => {
            if (isWin) window.scrollTo(0, v);
            else scroller.scrollTop = v;
        };
        const viewH = () => (isWin ? window.innerHeight : scroller.clientHeight);
        const docH = () => (isWin ? document.documentElement.scrollHeight : scroller.scrollHeight);

        const store = new Map();
        const order = [];
        const origTop = getTop();

        // 等可见块里的图片真正加载出来（懒加载常先给 svg 占位图）
        const settleImages = async (blocks, maxWait = 900) => {
            const pending = () => {
                for (const b of blocks) {
                    for (const img of b.querySelectorAll('img')) {
                        const src = img.getAttribute('src') || '';
                        if (!src) continue;
                        if (img.complete && img.naturalWidth > 0) continue;
                        return true;
                    }
                }
                return false;
            };
            const deadline = Date.now() + maxWait;
            while (Date.now() < deadline && pending()) {
                await sleep(120);
            }
        };

        setTop(0);
        await sleep(320);

        let idle = 0;
        for (let step = 0; step < 260; step++) {
            let blocks = [];
            try {
                blocks = topBlocks(findDocRoot());
            } catch (_) {}

            await settleImages(blocks, 600);

            const visIds = [];
            for (const b of blocks) {
                const snap = snapshotBlock(b);
                if (!snap.id) continue;
                visIds.push(snap.id);
                // 每次都覆盖：同一块后续可能从占位图变为真实图片 / 懒加载文本
                store.set(snap.id, snap);
            }
            if (visIds.length) mergeOrder(order, visIds);
            if (onProgress) onProgress(`正在滚动采集全文… 已收集 ${store.size} 块`);

            const top = getTop();
            const h = docH();
            const vh = viewH();
            const atBottom = top + vh >= h - 4;

            if (atBottom) {
                await sleep(380);
                let fresh = 0;
                try {
                    for (const b of topBlocks(findDocRoot())) {
                        const id = b.getAttribute('data-block-id');
                        if (id && !store.has(id)) fresh++;
                    }
                } catch (_) {}
                if (fresh === 0) {
                    idle++;
                    if (idle >= 3) break;
                } else {
                    idle = 0;
                }
            }

            const next = Math.min(top + Math.max(120, Math.floor(vh * 0.7)), h);
            if (next <= top + 2 && atBottom) break;
            setTop(next);
            await sleep(260);
        }

        setTop(origTop);
        return order.map((id) => store.get(id)).filter(Boolean);
    }

    function extractVisible(root) {
        let blocks = [];
        try { blocks = topBlocks(root); } catch (_) {}
        if (blocks.length) return blocks.map(snapshotBlock);

        // 没有 data-block-id 结构（例如被框选了一个普通容器）：整块 generic
        return [{ id: '__root__', type: 'generic', html: root.outerHTML }];
    }

    // ============================================================
    // 6. 图片处理
    // ============================================================
    async function blobUrlToDataUrl(url) {
        const res = await fetch(url);
        if (!res.ok) throw new Error('blob HTTP ' + res.status);
        const blob = await res.blob();
        return await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result);
            fr.onerror = () => reject(fr.error || new Error('read blob failed'));
            fr.readAsDataURL(blob);
        });
    }

    async function pageFetchDataUrl(url) {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        return await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onload = () => resolve(fr.result);
            fr.onerror = () => reject(fr.error || new Error('read failed'));
            fr.readAsDataURL(blob);
        });
    }

    async function fetchOneImage(url, pageUrl) {
        if (!url) throw new Error('empty');
        let dataUrl = '';
        if (url.startsWith('data:')) dataUrl = url;
        else if (url.startsWith('blob:')) dataUrl = await blobUrlToDataUrl(url);
        else {
            // 优先用页面上下文抓取（同源 / 允许 CORS 的图片最稳，自带页面 Referer 与 Cookie）
            try {
                dataUrl = await pageFetchDataUrl(url);
            } catch (e) {
                // 跨域被 CORS 拦时走后台扩展上下文（带 host 权限，可绕过 CORS）
                const res = await chrome.runtime.sendMessage({ type: 'FSCP_FETCH_IMAGE', url, pageUrl });
                if (res && res.ok && res.dataUrl) dataUrl = res.dataUrl;
                else throw new Error((res && res.error) || String(e));
            }
        }
        const declared = (mimeFromDataUrl(dataUrl) || '').toLowerCase();
        let normalized = dataUrl;
        try {
            normalized = await normalizeImageDataUrl(dataUrl);
        } catch (e) {
            console.warn('[FSCP] normalize image failed', e);
        }
        const finalMime = mimeFromDataUrl(normalized);
        if (lastImageStats.length < 80) {
            lastImageStats.push({
                src: url.startsWith('data:') ? '(data-url)' : String(url).slice(0, 110),
                declared,
                finalMime,
                converted: normalized !== dataUrl || (finalMime !== declared),
                bytes: Math.floor(normalized.length * 3 / 4)
            });
        }
        return normalized;
    }

    async function resolveImages(images, pageUrl, onProgress) {
        const cache = new Map();
        const failed = [];
        let cursor = 0;
        let done = 0;
        const total = images.length;

        const worker = async () => {
            while (cursor < total) {
                const rec = images[cursor++];
                try {
                    if (cache.has(rec.src)) {
                        rec.dataUrl = cache.get(rec.src);
                    } else {
                        rec.dataUrl = await fetchOneImage(rec.src, pageUrl);
                        cache.set(rec.src, rec.dataUrl);
                    }
                } catch (e) {
                    rec.dataUrl = '';
                    rec.failed = true;
                    failed.push(rec.src);
                }
                if (rec.dataUrl) {
                    rec.mime = mimeFromDataUrl(rec.dataUrl);
                    rec.ext = extFromMime(rec.mime);
                } else {
                    rec.mime = 'image/png';
                    rec.ext = 'png';
                }
                rec.filename = `img-${String(rec.n).padStart(2, '0')}.${rec.ext}`;
                if (rec.el) {
                    if (rec.dataUrl) {
                        rec.el.setAttribute('src', rec.dataUrl);
                        rec.el.removeAttribute('data-fscp-failed');
                    } else {
                        rec.el.setAttribute('data-fscp-failed', '1');
                    }
                }
                done++;
                if (onProgress) onProgress(`下载图片 ${done}/${total}`);
            }
        };

        const n = Math.min(4, total);
        const workers = [];
        for (let i = 0; i < n; i++) workers.push(worker());
        await Promise.all(workers);
        return failed;
    }

    // ============================================================
    // 7. 快照 -> 干净 DOM
    // ============================================================
    const DROP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'CANVAS', 'SVG']);

    function cleanInline(root) {
        const all = root.querySelectorAll('*');
        for (const node of all) {
            if (DROP_TAGS.has(node.tagName)) {
                node.remove();
                continue;
            }
            if (node.hasAttribute('data-fscp-skip')) {
                node.remove();
                continue;
            }
            for (const attr of Array.from(node.attributes)) {
                const name = attr.name.toLowerCase();
                if (name === 'src' || name === 'alt' || name === 'href' || name === 'colspan' || name === 'rowspan') continue;
                if (name === 'style') continue;
                if (name === 'data-fscp-img') continue;
                node.removeAttribute(attr.name);
            }
            if (node.tagName === 'IMG') {
                const style = node.getAttribute('style') || '';
                if (!/max-width/i.test(style)) {
                    node.setAttribute('style', (style ? style.replace(/;\s*$/, '') + ';' : '') + 'max-width:100%;height:auto;');
                }
            }
            if (node.tagName === 'A') {
                const href = node.getAttribute('href');
                if (href && /^javascript:/i.test(href)) node.removeAttribute('href');
            }
        }
    }

    function prepareBlock(snap, images) {
        let tpl;
        try {
            tpl = document.createElement('template');
            tpl.innerHTML = snap.html;
        } catch (_) {
            return null;
        }
        const el = tpl.content.firstElementChild;
        if (!el) return null;

        if (snap.manual) manualEnhance(el);

        let type = (snap.type || '').toLowerCase();
        if (!type) type = inferBlockType(el);

        // 清理内联
        cleanInline(el);

        // 处理图片
        const imgs = Array.from(el.querySelectorAll('img'));
        for (const img of imgs) {
            if (img.closest && img.closest('[data-fscp-skip]')) continue;
            let src = img.getAttribute('src') || '';
            const dataSrc = img.getAttribute('data-src') || '';
            // 懒加载占位图（svg / 短 data URL）优先用 data-src 替换
            if (dataSrc && (!src || /^data:image\/(svg|gif)/i.test(src) || src.length < 200 && src.startsWith('data:'))) {
                src = dataSrc;
            }
            const cls = (img.getAttribute('class') || '') + ' ' + (img.parentElement ? img.parentElement.getAttribute('class') || '' : '');
            if (!src) {
                img.remove();
                continue;
            }
            if (/^data:image\/svg/i.test(src)) {
                // 占位图 / 矢量图标
                img.remove();
                continue;
            }
            if (type !== 'image' && /(emoji|icon|avatar|badge)/i.test(cls) && !/^https?:/i.test(src)) {
                img.remove();
                continue;
            }
            const n = images.length + 1;
            const rec = {
                n,
                src,
                alt: img.getAttribute('alt') || '',
                el: img,
                dataUrl: '',
                failed: false
            };
            images.push(rec);
            img.setAttribute('data-fscp-img', String(n));
            img.removeAttribute('srcset');
            img.removeAttribute('loading');
        }

        return { type, el };
    }

    // ============================================================
    // 8. HTML / Markdown 渲染
    // ============================================================
    function styleSpec(el) {
        const s = (el.getAttribute && el.getAttribute('style')) || '';
        return {
            bold: /font-weight\s*:\s*(bold|[6-9]00)/i.test(s),
            italic: /font-style\s*:\s*italic/i.test(s),
            underline: /text-decoration[^;]*underline/i.test(s)
        };
    }

    const BLOCK_TAGS = /^(DIV|P|LI|UL|OL|BLOCKQUOTE|PRE|TR|TABLE|H[1-6]|FIGURE|SECTION|ARTICLE|HR)$/;

    function mdInline(node, ctx, depth = 0) {
        if (depth > 60) return '';
        let out = '';
        for (const child of node.childNodes) {
            if (child.nodeType === 3) {
                out += escMd(child.nodeValue.replace(ZW_RE, ''));
                continue;
            }
            if (child.nodeType !== 1) continue;
            const tag = child.tagName;
            if (tag === 'BR') {
                out += '\n';
                continue;
            }
            if (tag === 'IMG') {
                const n = Number(child.getAttribute('data-fscp-img') || 0);
                const rec = n ? ctx.imgByN.get(n) : null;
                if (rec) {
                    out += rec.dataUrl ? `![${rec.alt || ''}](images/${rec.filename})` : `![${rec.alt || ''}](${rec.src})`;
                }
                continue;
            }
            if (DROP_TAGS.has(tag)) continue;
            if (child.hasAttribute && child.hasAttribute('data-fscp-skip')) continue;
            if (tag === 'CODE' && !/^(DIV|P)$/.test(tag)) {
                out += '`' + child.textContent.replace(/`/g, '\\`') + '`';
                continue;
            }
            if (/^H[1-6]$/.test(tag)) {
                const innerH = mdInline(child, ctx, depth + 1).replace(/\n+/g, ' ').trim();
                if (innerH) out += '\n' + '#'.repeat(Number(tag[1])) + ' ' + innerH + '\n';
                continue;
            }
            if (tag === 'TABLE') {
                const tbl = tableToMd(child, ctx);
                if (tbl) out += '\n' + tbl + '\n';
                continue;
            }
            if (tag === 'PRE') {
                const raw = (child.innerText || child.textContent || '').replace(/\u00a0/g, ' ').replace(/\n+$/, '');
                if (raw.trim()) out += '\n```\n' + raw + '\n```\n';
                continue;
            }
            let inner = mdInline(child, ctx, depth + 1);
            const spec = styleSpec(child);
            const href = tag === 'A' ? (child.getAttribute('href') || '') : '';
            if (href) inner = `[${inner.trim()}](${href})`;
            if (spec.bold && inner.trim()) inner = `**${inner.trim()}**`;
            if (spec.italic && inner.trim()) inner = `*${inner.trim()}*`;
            if (BLOCK_TAGS.test(tag)) {
                const t = inner.replace(/\n{2,}/g, '\n').trim();
                if (t) out += '\n' + t + '\n';
            } else {
                out += inner;
            }
        }
        return out;
    }

    function mdBlockText(el, ctx) {
        return mdInline(el, ctx).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function prefixLines(text, prefix) {
        return text.split('\n').map((l) => (l ? prefix + l : prefix.trimEnd())).join('\n');
    }

    function tableToMd(el, ctx) {
        let rows = [];
        const trs = el.querySelectorAll('tr');
        if (trs.length) {
            for (const tr of trs) {
                const cells = Array.from(tr.children).filter((c) => /^(TD|TH)$/.test(c.tagName));
                if (cells.length) rows.push(cells.map((c) => mdBlockText(c, ctx).replace(/\n+/g, ' ').replace(/\|/g, '\\|')));
            }
        }
        if (!rows.length) {
            // 没有 table 标签：按行块文本尝试
            const cellBlocks = el.querySelectorAll('[data-block-type="table_cell"]');
            if (cellBlocks.length) {
                const cols = Math.max(1, getComputedStyle ? 1 : 1);
                const vals = Array.from(cellBlocks).map((c) => mdBlockText(c, ctx).replace(/\n+/g, ' '));
                for (let i = 0; i < vals.length; i += cols) rows.push(vals.slice(i, i + cols));
            }
        }
        if (!rows.length) return null;
        const width = Math.max(...rows.map((r) => r.length));
        const pad = (r) => r.concat(Array(width - r.length).fill(''));
        const lines = [];
        lines.push('| ' + pad(rows[0]).join(' | ') + ' |');
        lines.push('| ' + Array(width).fill('---').join(' | ') + ' |');
        for (let i = 1; i < rows.length; i++) lines.push('| ' + pad(rows[i]).join(' | ') + ' |');
        return lines.join('\n');
    }

    // 标题块可能自身就包着 <h1>，避免输出嵌套标题
    function headingInner(el) {
        let inner = el.innerHTML.trim();
        const m = /^<(h[1-6])[^>]*>([\s\S]*)<\/\1>$/i.exec(inner);
        if (m) inner = m[2].trim();
        return inner;
    }

    function getTitle(prepared, ctx) {
        for (const item of prepared) {
            if (item.type === 'page') {
                const t = (item.el.textContent || '').trim();
                if (t) return sanitizeFileName(t);
            }
        }
        const h1 = document.querySelector('h1');
        if (h1 && (h1.innerText || '').trim()) return sanitizeFileName(h1.innerText.trim());
        return sanitizeFileName((document.title || '').replace(/\s*[-–|]\s*飞书.*$/i, ''), '飞书文档');
    }

    function renderDocument(prepared, ctx) {
        const title = getTitle(prepared, ctx);
        const htmlParts = [];
        const mdParts = [];
        let list = null;

        const flushList = () => {
            if (!list) return;
            htmlParts.push(`<${list.tag}>` + list.items.map((h) => `<li>${h}</li>`).join('') + `</${list.tag}>`);
            mdParts.push(list.items.map((_, i) => (list.tag === 'ol' ? `${i + 1}. ` : '- ') + list.mdItems[i]).join('\n'));
            list = null;
        };

        for (const item of prepared) {
            const t = item.type;
            const el = item.el;

            // 列表类：连续合并
            if (t === 'bullet' || t === 'ordered' || t === 'todo' || t === 'check') {
                const tag = t === 'ordered' ? 'ol' : 'ul';
                if (list && list.tag !== tag) flushList();
                if (!list) list = { tag, items: [], mdItems: [] };
                const mark = (t === 'todo' || t === 'check') ? '☐ ' : '';
                list.items.push(mark + el.innerHTML.trim());
                list.mdItems.push(mark + mdBlockText(el, ctx).replace(/\n+/g, ' '));
                continue;
            }
            flushList();

            let hm = /^h([1-6])$/.exec(t) || /^heading[_-]?([1-6])$/.exec(t);
            let level = hm ? Number(hm[1]) : 0;

            if (t === 'page') {
                const text = headingInner(el);
                htmlParts.push(`<h1 style="font-size:26px;font-weight:700;line-height:1.35;margin:0 0 16px">${text}</h1>`);
                mdParts.push('# ' + mdBlockText(el, ctx).replace(/\n+/g, ' '));
                continue;
            }
            if (level) {
                const sizes = { 1: 26, 2: 21, 3: 18, 4: 16, 5: 15, 6: 14 };
                htmlParts.push(`<h${level} style="font-size:${sizes[level]}px;font-weight:600;line-height:1.4;margin:20px 0 8px">${headingInner(el)}</h${level}>`);
                mdParts.push('#'.repeat(level) + ' ' + mdBlockText(el, ctx).replace(/\n+/g, ' '));
                continue;
            }
            if (t === 'image' || t === 'img') {
                const img = el.matches && el.matches('img') ? el : el.querySelector('img');
                if (!img) {
                    const txt = mdBlockText(el, ctx);
                    if (txt) mdParts.push(txt);
                    continue;
                }
                const n = Number(img.getAttribute('data-fscp-img') || 0);
                const rec = n ? ctx.imgByN.get(n) : null;
                const src = rec && rec.dataUrl ? rec.dataUrl : (img.getAttribute('src') || '');
                const alt = escapeHtml((rec && rec.alt) || img.getAttribute('alt') || '');
                htmlParts.push(`<figure style="margin:12px 0;text-align:center"><img src="${src}" alt="${alt}" style="max-width:100%;height:auto;border-radius:4px"></figure>`);
                if (rec) {
                    mdParts.push(rec.dataUrl ? `![${rec.alt || ''}](images/${rec.filename})` : `![${rec.alt || ''}](${rec.src})`);
                } else if (src) {
                    mdParts.push(`![](${src})`);
                }
                continue;
            }
            if (t === 'code') {
                const raw = evictText(el);
                htmlParts.push(`<pre style="background:#f6f8fa;border:1px solid #e5e7eb;border-radius:6px;padding:12px 14px;overflow:auto;font-size:13px;line-height:1.55"><code>${escapeHtml(raw)}</code></pre>`);
                mdParts.push('```' + '\n' + raw + '\n' + '```');
                continue;
            }
            if (t === 'quote') {
                htmlParts.push(`<blockquote style="border-left:3px solid #d0d7de;margin:10px 0;padding:4px 14px;color:#57606a">${el.innerHTML.trim()}</blockquote>`);
                mdParts.push(prefixLines(mdBlockText(el, ctx), '> '));
                continue;
            }
            if (t === 'callout') {
                htmlParts.push(`<div style="background:#f0f4ff;border-left:3px solid #3370ff;border-radius:4px;padding:10px 14px;margin:10px 0">${el.innerHTML.trim()}</div>`);
                mdParts.push(prefixLines(mdBlockText(el, ctx), '> '));
                continue;
            }
            if (t === 'divider' || t === 'line') {
                htmlParts.push('<hr style="border:none;border-top:1px solid #d0d7de;margin:16px 0">');
                mdParts.push('---');
                continue;
            }
            if (t === 'table' || t === 'sheet' || el.querySelector('table')) {
                const mdTbl = tableToMd(el, ctx);
                htmlParts.push(`<div style="overflow:auto;margin:12px 0">${el.innerHTML.trim()}</div>`);
                if (mdTbl) mdParts.push(mdTbl);
                else {
                    const txt = mdBlockText(el, ctx);
                    if (txt) mdParts.push(txt);
                }
                continue;
            }
            if (t === 'text' || t === 'generic') {
                const inner = el.innerHTML.trim();
                if (!inner) continue;
                const styles = (el.getAttribute('style') || '').replace(/position\s*:[^;]+;?/gi, '').replace(/height\s*:[^;]+;?/gi, '');
                htmlParts.push(`<div style="margin:8px 0;line-height:1.75">${inner}</div>`);
                if (styles && t === 'generic') {
                    // 保留原容器级样式（如对齐、缩进）
                }
                const md = mdBlockText(el, ctx);
                if (md) mdParts.push(md);
                continue;
            }
            // 兜底
            const txt = mdBlockText(el, ctx);
            if (txt) {
                htmlParts.push(`<div style="margin:8px 0;line-height:1.75">${el.innerHTML.trim()}</div>`);
                mdParts.push(txt);
            }
        }
        flushList();

        const bodyHtml = htmlParts.join('\n');
        const md = (mdParts.filter((p) => p != null && String(p).trim() !== '').join('\n\n') + '\n').replace(/\n{3,}/g, '\n\n');
        const fullHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { max-width: 820px; margin: 40px auto; padding: 0 24px; color: #1f2328; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif; font-size: 15px; line-height: 1.75; }
  img { max-width: 100%; height: auto; }
  table { border-collapse: collapse; }
  td, th { border: 1px solid #d0d7de; padding: 6px 10px; }
  ul, ol { padding-left: 1.6em; }
  a { color: #3370ff; }
</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;

        return { title, html: fullHtml, bodyHtml, md };
    }

    // 代码块取文本时避免混入行号等装饰
    function evictText(el) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('[data-fscp-skip], .line-number, .ace-line-number').forEach((n) => n.remove());
        return (clone.innerText || clone.textContent || '').replace(/\u00a0/g, ' ').replace(/^\n+|\n+$/g, '');
    }

    // ============================================================
    // 9. 完整构建流程
    // ============================================================
    let busy = false;

    async function buildFromSnaps(root, snaps, onProgress) {
        if (!snaps.length) snaps = [{ id: '__root__', type: 'generic', html: root.outerHTML }];
        const images = [];
        lastImageStats = [];
        const prepared = [];
        for (const s of snaps) {
            const p = prepareBlock(s, images);
            if (p) prepared.push(p);
        }
        const failed = images.length ? await resolveImages(images, location.href, onProgress) : [];
        const ctx = { images, imgByN: new Map(images.map((r) => [r.n, r])) };
        const doc = renderDocument(prepared, ctx);
        console.log('[FSCP] buildDoc', { blocks: prepared.length, images: images.length, failed: failed.length, root: root.tagName + '.' + String(root.className || '').slice(0, 60) });
        return { ...doc, images, failed, blockCount: prepared.length };
    }

    async function buildDoc({ autoScroll, onProgress }) {
        // 手册类型（/manual/，如 aipoju.com/manual/<uuid>?kind=formal）：
        // 非 [data-block-id] 结构，走专用 section 快照 + 懒加载图片采集
        let mRoot = manualRootEl();
        const manualRoute = /^\/manual\//i.test(location.pathname);
        if (manualRoute) {
            mRoot = await waitManualRoot(onProgress);
        }
        if (mRoot) {
            const art = manualArticleEl(mRoot);
            if (!art) throw new Error('未找到手册正文（article），请等正文出现后重试');
            const pickedInManual = pickedEl && pickedEl.isConnected && (pickedEl === mRoot || mRoot.contains(pickedEl) || pickedEl.contains(mRoot));
            const pickedWhole = pickedEl && pickedEl.matches && pickedEl.matches('article.manual-article, article.handbook-manual-article');
            if (pickedInManual && pickedEl !== mRoot && !pickedWhole) {
                try { await resolveManualFileLinks(pickedEl, onProgress); } catch (_) {}
                return buildFromSnaps(pickedEl, [{ id: '__picked__', type: 'generic', manual: true, html: pickedEl.outerHTML }], onProgress);
            }
            onProgress && onProgress('准备加载手册全文与图片…');
            if (autoScroll) await harvestManual(mRoot, onProgress);
            else normalizeManualImgs(mRoot);
            try { await resolveManualFileLinks(art, onProgress); } catch (_) {}
            const snaps = manualSnapshots(mRoot);
            return buildFromSnaps(art || mRoot, snaps, onProgress);
        }

        const root = findDocRoot();
        let snaps;
        if (root === pickedEl && !pickedEl.querySelector('[data-block-id]')) {
            snaps = [{ id: '__picked__', type: 'generic', html: root.outerHTML }];
        } else if (autoScroll) {
            onProgress && onProgress('准备滚动采集全文…');
            snaps = await harvestAll(root, onProgress);
        } else {
            snaps = extractVisible(root);
        }
        return buildFromSnaps(root, snaps, onProgress);
    }

    // ============================================================
    // 10. 剪贴板 / 下载 / ZIP
    // ============================================================
    let lastCopyMethod = '';
    let lastCopyErrors = [];
    let lastExtractInfo = null;

    function tryIframeCopy(html) {
        // 方案 A：隐藏 iframe + execCommand，隔离宿主页样式，兼容 Word / WPS / 飞书 / 微信编辑器
        let iframe;
        try {
            iframe = document.createElement('iframe');
            iframe.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px;height:600px;border:0;opacity:0;pointer-events:none;';
            document.body.appendChild(iframe);
            const doc = iframe.contentDocument;
            if (!doc) return false;
            doc.open();
            doc.write('<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{margin:0;background:#ffffff;color:#1f2329;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.75}</style></head><body></body></html>');
            doc.close();
            const holder = doc.createElement('div');
            holder.setAttribute('contenteditable', 'true');
            holder.innerHTML = html;
            doc.body.appendChild(holder);
            const range = doc.createRange();
            range.selectNodeContents(holder);
            try { iframe.contentWindow.focus(); } catch (_) {}
            const sel = iframe.contentWindow.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            let ok = false;
            try {
                ok = doc.execCommand('copy');
            } catch (_) {
                ok = false;
            }
            return !!ok;
        } catch (_) {
            return false;
        } finally {
            if (iframe) iframe.remove();
        }
    }

    function tryMainDocCopy(html) {
        // 方案 A2：主文档 contenteditable + execCommand（兜底，用内部标记放行绕过页面 copy 拦截）
        const holder = document.createElement('div');
        holder.contentEditable = 'true';
        holder.setAttribute('style', 'position:fixed;left:-99999px;top:0;width:800px;opacity:0;pointer-events:none;background:#fff;');
        holder.innerHTML = html;
        document.body.appendChild(holder);

        const sel = window.getSelection();
        const saved = [];
        if (sel) {
            for (let i = 0; i < sel.rangeCount; i++) saved.push(sel.getRangeAt(i).cloneRange());
            const range = document.createRange();
            range.selectNodeContents(holder);
            sel.removeAllRanges();
            sel.addRange(range);
        }

        let ok = false;
        internalCopy = true;
        try {
            ok = document.execCommand('copy');
        } catch (_) {
            ok = false;
        } finally {
            internalCopy = false;
            holder.remove();
            if (sel) {
                sel.removeAllRanges();
                for (const r of saved) sel.addRange(r);
            }
        }
        return !!ok;
    }

    async function copyViaOffscreen(html, plainText) {
        try {
            const res = await Promise.race([
                chrome.runtime.sendMessage({
                    type: 'FSCP_WRITE_CLIPBOARD',
                    html,
                    plain: plainText || ''
                }),
                new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'offscreen 写入超时' }), 7000))
            ]);
            if (res && res.ok) return res.method || 'offscreen';
            lastCopyErrors.push('offscreen: ' + ((res && res.error) || '写入失败'));
        } catch (e) {
            lastCopyErrors.push('offscreen: ' + String((e && e.message) || e));
        }
        return '';
    }

    function waitForFocus(timeoutMs) {
        return new Promise((resolve) => {
            const end = Date.now() + timeoutMs;
            const tick = () => {
                let f = false;
                try { f = document.hasFocus(); } catch (_) {}
                if (f || Date.now() >= end) return resolve(f);
                setTimeout(tick, 50);
            };
            tick();
        });
    }

    // 写剪贴板：优先扩展 offscreen 文档（带 clipboardWrite，不依赖页面焦点/手势/页面 copy 拦截），
    // 失败后再退回页面内 iframe → 主文档 → Clipboard API。
    // 说明：页面失焦（如从弹窗按钮触发）时 execCommand('copy') 在部分版本会「返回 true 但没写入」，
    // 所以不再把页面内 execCommand 放在第一位。
    async function copyRichHtml(html, plainText, preferOffscreen = false) {
        lastCopyMethod = '';
        lastCopyErrors = [];

        // 1) offscreen 扩展文档
        const offscreenMethod = await copyViaOffscreen(html, plainText);
        if (offscreenMethod) { lastCopyMethod = offscreenMethod; return true; }

        // 2) 页面内写入：若刚从弹窗切回页面，稍等焦点恢复
        let focused = false;
        try { focused = document.hasFocus(); } catch (_) {}
        if (!focused) focused = await waitForFocus(700);

        const tryPageLocal = async () => {
            for (let attempt = 0; attempt < 2; attempt++) {
                if (tryIframeCopy(html)) return 'iframe-execCommand';
                await sleep(60);
            }
            for (let attempt = 0; attempt < 2; attempt++) {
                if (tryMainDocCopy(html)) return 'page-execCommand';
                await sleep(60);
            }
            return '';
        };
        if (focused) {
            const local = await tryPageLocal();
            if (local) { lastCopyMethod = local; return true; }
        }

        // 3) 最后兜底：页面 Clipboard API
        if (navigator.clipboard && window.ClipboardItem) {
            try {
                const item = new ClipboardItem({
                    'text/html': new Blob([html], { type: 'text/html' }),
                    'text/plain': new Blob([plainText || ''], { type: 'text/plain' })
                });
                const ok = await Promise.race([
                    navigator.clipboard.write([item]).then(() => true).catch((e) => {
                        lastCopyErrors.push('clipboard.write: ' + String((e && e.message) || e));
                        return false;
                    }),
                    new Promise((resolve) => setTimeout(() => resolve(false), 2500))
                ]);
                if (ok) { lastCopyMethod = 'page-clipboard-api'; return true; }
            } catch (e) {
                lastCopyErrors.push('ClipboardItem: ' + String((e && e.message) || e));
            }
        }

        // 4) 页面失焦时仍尝试一次页面内写入（总比没有强）
        if (!focused) {
            const local = await tryPageLocal();
            if (local) { lastCopyMethod = local; return true; }
        }
        return false;
    }

    // ---- 简易 ZIP（store 不压缩）----
    const CRC_TABLE = (() => {
        const t = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })();

    function crc32(u8) {
        let c = 0xffffffff;
        for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
    }

    function utf8(str) {
        return new TextEncoder().encode(str);
    }

    function makeZip(files) {
        const parts = [];
        const central = [];
        let offset = 0;
        const now = new Date();
        const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
        const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

        for (const f of files) {
            const name = utf8(f.name);
            const data = f.data;
            const crc = crc32(data);
            const local = new Uint8Array(30 + name.length);
            const lv = new DataView(local.buffer);
            lv.setUint32(0, 0x04034b50, true);
            lv.setUint16(4, 20, true);
            lv.setUint16(6, 0x0800, true); // UTF-8 文件名
            lv.setUint16(8, 0, true); // store
            lv.setUint16(10, dosTime, true);
            lv.setUint16(12, dosDate, true);
            lv.setUint32(14, crc, true);
            lv.setUint32(18, data.length, true);
            lv.setUint32(22, data.length, true);
            lv.setUint16(26, name.length, true);
            lv.setUint16(28, 0, true);
            local.set(name, 30);

            const cen = new Uint8Array(46 + name.length);
            const cv = new DataView(cen.buffer);
            cv.setUint32(0, 0x02014b50, true);
            cv.setUint16(4, 20, true);
            cv.setUint16(6, 20, true);
            cv.setUint16(8, 0x0800, true);
            cv.setUint16(10, 0, true);
            cv.setUint16(12, dosTime, true);
            cv.setUint16(14, dosDate, true);
            cv.setUint32(16, crc, true);
            cv.setUint32(20, data.length, true);
            cv.setUint32(24, data.length, true);
            cv.setUint16(28, name.length, true);
            cv.setUint32(42, offset, true);
            cen.set(name, 46);

            parts.push(local, data);
            central.push(cen);
            offset += local.length + data.length;
        }

        const centralSize = central.reduce((s, c) => s + c.length, 0);
        const end = new Uint8Array(22);
        const ev = new DataView(end.buffer);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(8, files.length, true);
        ev.setUint16(10, files.length, true);
        ev.setUint32(12, centralSize, true);
        ev.setUint32(16, offset, true);

        return new Blob([...parts, ...central, end], { type: 'application/zip' });
    }

    function downloadBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    // ============================================================
    // 11. 对外动作
    // ============================================================
    function setFabBusy(v) {
        if (!fabEl) return;
        fabEl.classList.toggle('fscp-busy', !!v);
    }

    function guardBusy() {
        if (busy) {
            toast('正在处理中，请稍候…', 1600);
            return true;
        }
        return false;
    }

    async function withBusy(fn) {
        if (guardBusy()) return;
        busy = true;
        setFabBusy(true);
        try {
            await fn();
        } catch (e) {
            console.error('[FSCP]', e);
            toast('处理失败：' + ((e && e.message) || e), 3600, true);
        } finally {
            busy = false;
            setFabBusy(false);
        }
    }

    function copyAll(autoScroll = true, preferOffscreen = false) {
        return withBusy(async () => {
            lastExtractInfo = { at: new Date().toISOString(), url: location.href, phase: 'extract' };
            toast('开始提取文档…', 0);
            let doc;
            try {
                doc = await buildDoc({ autoScroll: !!autoScroll, onProgress: (m) => toast(m, 0) });
            } catch (e) {
                lastExtractInfo = { ...(lastExtractInfo || {}), phase: 'extract-error', error: String((e && e.message) || e) };
                throw e;
            }
            lastExtractInfo = {
                at: new Date().toISOString(),
                url: location.href,
                phase: 'ready',
                title: String(doc.title || '').slice(0, 80),
                blocks: doc.blockCount,
                images: doc.images.length,
                failed: doc.failed.length,
                files: { ...lastManualFileStats },
                htmlLen: (doc.html || '').length,
                mdLen: (doc.md || '').length,
                textHead: String(doc.md || '').replace(/\s+/g, ' ').slice(0, 120)
            };
            toast('正在写入剪贴板…', 0);
            const ok = await copyRichHtml(doc.html, doc.md, !!preferOffscreen);
            if (!ok) {
                lastExtractInfo.phase = 'clipboard-error';
                lastExtractInfo.copyErrors = lastCopyErrors.slice(0, 4);
                const detail = lastCopyErrors.slice(-2).join(' / ') || '未知原因';
                throw new Error('剪贴板写入被拒绝（' + detail + '），请重试或改用下载 HTML');
            }
            lastExtractInfo.copyMethod = lastCopyMethod;
            let msg = `已复制 ${doc.blockCount} 块内容 · ${doc.images.length} 张图片`;
            if (lastManualFileStats.total) msg += ` · 附件链接 ${lastManualFileStats.resolved}/${lastManualFileStats.total}`;
            if (doc.failed.length) msg += `（${doc.failed.length} 张图片抓取失败，已保留原链接）`;
            toast(msg + '\n可直接粘贴到飞书文档 / Word', 3200);
        });
    }

    function downloadHtml(autoScroll = true) {
        return withBusy(async () => {
            toast('开始提取文档…', 0);
            const doc = await buildDoc({ autoScroll: !!autoScroll, onProgress: (m) => toast(m, 0) });
            downloadBlob(new Blob([doc.html], { type: 'text/html;charset=utf-8' }), `${doc.title}.html`);
            let msg = `已下载 HTML（${doc.images.length} 张图片，${doc.failed.length ? doc.failed.length + ' 张失败' : '全部内联'}）`;
            toast(msg, 3000);
        });
    }

    function downloadZip(autoScroll = true) {
        return withBusy(async () => {
            toast('开始提取文档…', 0);
            const doc = await buildDoc({ autoScroll: !!autoScroll, onProgress: (m) => toast(m, 0) });
            toast('正在打包 ZIP…', 0);
            const files = [{ name: `${doc.title}.md`, data: utf8(doc.md) }];
            const seen = new Set();
            for (const rec of doc.images) {
                if (!rec.dataUrl || seen.has(rec.filename)) continue;
                seen.add(rec.filename);
                files.push({ name: `images/${rec.filename}`, data: dataUrlToBytes(rec.dataUrl) });
            }
            downloadBlob(makeZip(files), `${doc.title}.zip`);
            toast(`已下载 ZIP：Markdown + ${files.length - 1} 张图片`, 3000);
        });
    }

    // ============================================================
    // 12. 快捷键 Ctrl/Cmd+C：整篇选中走富文本，局部选区走纯文本（绕过飞书「复制成链接」）
    // ============================================================
    function copyPlainText(text) {
        const prev = document.activeElement;
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('style', 'position:fixed;left:-99999px;top:-99999px;opacity:0;');
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        let ok = false;
        internalCopy = true;
        try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
        internalCopy = false;
        ta.remove();
        try { if (prev && typeof prev.focus === 'function') prev.focus({ preventScroll: true }); } catch (_) {}
        return ok;
    }

    document.addEventListener('keydown', (e) => {
        if (!ACTIVE) return;
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
        if ((e.key || '').toLowerCase() !== 'c') return;
        const ae = document.activeElement;
        if (ae && /^(INPUT|TEXTAREA)$/.test(ae.tagName)) return;

        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.toString().trim()) return;

        let root;
        try { root = findDocRoot(); } catch (_) { return; }
        const blocks = topBlocks(root);

        let hit = 0;
        if (blocks.length) {
            try {
                const range = sel.getRangeAt(0);
                for (const b of blocks) {
                    try { if (range.intersectsNode(b)) hit++; } catch (_) {}
                }
            } catch (_) {}
        }
        const ratio = blocks.length ? hit / blocks.length : 0;

        // 整篇选中（Ctrl+A）：走我们的富文本 + 图片管线
        if (blocks.length && hit >= 2 && ratio >= 0.6) {
            e.preventDefault();
            e.stopImmediatePropagation();
            copyAll(true);
            return;
        }

        // 手册页：整篇选中（Ctrl+A）也走富文本 + 图片管线
        try {
            const mr = manualRootEl();
            if (mr) {
                const art = manualArticleEl(mr);
                const fullText = ((art && art.innerText) || '').replace(ZW_RE, '').trim();
                const selText = sel.toString().replace(ZW_RE, '').trim();
                if (fullText && selText.length >= Math.max(40, Math.floor(fullText.length * 0.5))) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    copyAll(true);
                    return;
                }
            }
        } catch (_) {}

        // 局部选区：输出纯文本，避免飞书把剪贴板替换成原文档链接
        e.preventDefault();
        e.stopImmediatePropagation();
        const txt = sel.toString().replace(ZW_RE, '');
        if (copyPlainText(txt)) toast('已复制选中文本（纯文本）', 1800);
        else toast('复制失败，请点右下角按钮复制整篇', 2600, true);
    }, true);

    // ============================================================
    // 13. 诊断信息（给开发者看页面结构）
    // ============================================================
    function buildDiag() {
        const hist = {};
        const blockEls = document.querySelectorAll('[data-block-id],[data-record-id],[data-block-type]');
        blockEls.forEach((b) => {
            const t = b.getAttribute('data-block-type') || '(none)';
            hist[t] = (hist[t] || 0) + 1;
        });

        const imgsAll = Array.from(document.querySelectorAll('img'));
        const imgSamples = imgsAll.map((img) => {
            const blk = img.closest('[data-block-id],[data-record-id]');
            return {
                src: (img.getAttribute('src') || '').slice(0, 90),
                dataSrc: (img.getAttribute('data-src') || '').slice(0, 60),
                cls: String(img.className || '').slice(0, 50),
                complete: img.complete,
                nw: img.naturalWidth,
                blockType: blk ? (blk.getAttribute('data-block-type') || '?') : '(no block)'
            };
        });

        let rootInfo = null;
        try {
            const r = findDocRoot();
            rootInfo = {
                desc: r.tagName + '#' + (r.id || '') + '.' + String(r.className || '').slice(0, 80),
                textLen: (r.innerText || '').length,
                topBlocks: topBlocks(r).length,
                imgs: r.querySelectorAll('img').length
            };
        } catch (_) {}

        const containers = ROOT_SELECTORS.map((sel) => {
            let el = null;
            try { el = document.querySelector(sel); } catch (_) {}
            if (!el) return null;
            return {
                sel,
                textLen: (el.innerText || '').length,
                blocks: el.querySelectorAll('[data-block-id]').length,
                imgs: el.querySelectorAll('img').length
            };
        }).filter(Boolean);

        const scrollers = Array.from(document.querySelectorAll('div,main,section')).filter((el) => {
            try {
                const cs = getComputedStyle(el);
                return /(auto|scroll|overlay)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 50 && el.clientHeight > 150;
            } catch (_) { return false; }
        }).slice(0, 8).map((el) => ({
            cls: String(el.className || '').slice(0, 70),
            sh: el.scrollHeight,
            ch: el.clientHeight
        }));

        const iframes = Array.from(document.querySelectorAll('iframe')).map((f) => ({
            src: (f.getAttribute('src') || '').slice(0, 80),
            cls: String(f.className || '').slice(0, 40)
        }));

        let manualInfo = null;
        try {
            const mr = manualRootEl();
            if (mr) {
                const art = manualArticleEl(mr);
                const sections = art ? Array.from(art.querySelectorAll('section')) : [];
                const figures = art ? Array.from(art.querySelectorAll('figure.manual-figure, figure.handbook-manual-figure')) : [];
                manualInfo = {
                    root: mr.tagName + '.' + String(mr.className || '').slice(0, 80),
                    articleFound: document.querySelectorAll('article.manual-article, article.handbook-manual-article').length,
                    title: ((document.querySelector('.handbook-page-title') || {}).innerText || '').slice(0, 80),
                    sections: sections.length,
                    copyBlockedSections: sections.filter((x) => x.getAttribute('data-manual-copy') === 'blocked').length,
                    figures: figures.length,
                    figuresLoaded: figures.filter((f) => { const i = f.querySelector('img'); return !!(i && (i.getAttribute('src') || i.currentSrc) && i.complete && i.naturalWidth > 0); }).length,
                    fileCards: art ? art.querySelectorAll('.handbook-file-card').length : 0,
                    filesResolved: art ? art.querySelectorAll('[data-fscp-file-url]').length : 0,
                    articleTextLen: art ? (art.innerText || '').length : 0
                };
            }
        } catch (_) {}

        const diag = {
            url: location.href,
            manual: manualInfo,
            title: document.title,
            viewport: { w: innerWidth, h: innerHeight },
            active: ACTIVE,
            isDocPage: isDocPage(),
            isFeishuHost: isFeishuHost(),
            hasSignature: hasFeishuDomSignature(),
            blockCount: document.querySelectorAll('[data-block-id]').length,
            blockTypeHist: hist,
            aceLines: document.querySelectorAll('.ace-line').length,
            totalImgs: imgsAll.length,
            imgsInBlocks: imgsAll.filter((i) => i.closest('[data-block-id],[data-record-id]')).length,
            imgSamples: imgSamples.slice(0, 25),
            lastCopyImages: lastImageStats.slice(0, 40),
            lastCopyMethod,
            lastCopyErrors: lastCopyErrors.slice(0, 6),
            lastExtract: lastExtractInfo,
            busy,
            root: rootInfo,
            containers,
            scrollers,
            iframes
        };
        return JSON.stringify(diag, null, 2);
    }

    // ============================================================
    // 14. 消息入口（popup 调用）
    // ============================================================
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || !msg.action) return;
        switch (msg.action) {
            case 'ping':
                sendResponse({ ok: true, busy, active: ACTIVE, isDoc: isDocPage(), manual: !!manualRootEl() });
                break;
            case 'activate':
                if (isDocPage() || hasFeishuDomSignature()) activate();
                sendResponse({ ok: true, active: ACTIVE });
                break;
            case 'copyAll':
                copyAll(msg.autoScroll !== false, !!msg.preferOffscreen);
                sendResponse({ ok: true });
                break;
            case 'downloadHtml':
                downloadHtml(msg.autoScroll !== false);
                sendResponse({ ok: true });
                break;
            case 'downloadZip':
                downloadZip(msg.autoScroll !== false);
                sendResponse({ ok: true });
                break;
            case 'pickArea':
                startPicker();
                sendResponse({ ok: true });
                break;
            case 'diag': {
                const text = buildDiag();
                const ok = copyPlainText(text);
                sendResponse({ ok, text });
                break;
            }
            default:
                break;
        }
    });
})();
