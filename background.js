// 飞书文档复制插件（含图片）- 后台 Service Worker
// 职责：1) 绕过页面 CORS 抓取飞书 CDN 图片并转成 dataURL；2) 用 DNR 给图片请求补上 Referer，规避防盗链

const IMAGE_RULE_IDS = [1001, 1002, 1003];

async function ensureImageRules() {
    try {
        const mk = (id, filter) => ({
            id,
            priority: 1,
            action: {
                type: 'modifyHeaders',
                requestHeaders: [
                    { header: 'Referer', operation: 'set', value: 'https://feishu.cn/' },
                    { header: 'Origin', operation: 'set', value: 'https://feishu.cn' }
                ]
            },
            condition: {
                urlFilter: filter,
                resourceTypes: ['xmlhttprequest', 'other']
            }
        });
        await chrome.declarativeNetRequest.updateSessionRules({
            removeRuleIds: IMAGE_RULE_IDS,
            addRules: [
                mk(1001, '||feishucdn.com^'),
                mk(1002, '||larksuitecdn.com^'),
                mk(1003, '||byteimg.com^')
            ]
        });
    } catch (e) {
        // DNR 不可用时不影响主流程，fetch 仍会带 cookie 尝试
        console.warn('[FSCP] ensureImageRules failed:', e);
    }
}

chrome.runtime.onInstalled.addListener(ensureImageRules);
chrome.runtime.onStartup.addListener(ensureImageRules);
ensureImageRules();

function bufToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function guessMime(url) {
    const m = /\.(png|jpe?g|gif|webp|svg|bmp|avif)(\?|#|$)/i.exec(url || '');
    if (!m) return 'image/png';
    const ext = m[1].toLowerCase();
    return ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
}

async function fetchImageAsDataUrl(url, pageUrl) {
    if (!url) return { ok: false, error: 'empty url' };
    if (url.startsWith('data:')) return { ok: true, dataUrl: url };

    let referer;
    try {
        referer = pageUrl ? new URL(pageUrl).origin + '/' : 'https://feishu.cn/';
    } catch (_) {
        referer = 'https://feishu.cn/';
    }

    const attempts = [
        { credentials: 'include', referrer: referer, cache: 'force-cache' },
        { credentials: 'include', cache: 'force-cache' },
        { credentials: 'omit', cache: 'force-cache' }
    ];

    let lastErr = 'unknown error';
    for (const opts of attempts) {
        try {
            const res = await fetch(url, opts);
            if (!res.ok) {
                lastErr = 'HTTP ' + res.status;
                continue;
            }
            const buf = await res.arrayBuffer();
            if (!buf.byteLength) {
                lastErr = 'empty body';
                continue;
            }
            const mime = (res.headers.get('content-type') || guessMime(url)).split(';')[0].trim();
            return { ok: true, dataUrl: `data:${mime};base64,${bufToBase64(buf)}` };
        } catch (e) {
            lastErr = String((e && e.message) || e);
        }
    }
    return { ok: false, error: lastErr };
}

// ---------- 剪贴板写入（offscreen 文档）----------
// 页面内 execCommand / Clipboard API 依赖焦点和用户手势；手册页图片懒加载耗时容易超过手势窗口，
// 从弹窗点击时页面又处于失焦状态，都会导致写入被拒。offscreen 文档是扩展页面，带 clipboardWrite
// 权限，可以稳定地把 text/html + text/plain 写入剪贴板。
const OFFSCREEN_URL = 'offscreen.html';
let offscreenPending = null;

async function ensureOffscreenDoc() {
    if (!chrome.offscreen) throw new Error('当前浏览器不支持 offscreen API');
    try {
        if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return;
    } catch (_) {}
    try {
        if (chrome.runtime.getContexts) {
            const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
            if (contexts && contexts.length) return;
        }
    } catch (_) {}
    if (offscreenPending) { try { await offscreenPending; } catch (_) {} return; }
    offscreenPending = (async () => {
        try {
            await chrome.offscreen.createDocument({
                url: OFFSCREEN_URL,
                reasons: ['CLIPBOARD'],
                justification: '把提取出的富文本正文与图片写入系统剪贴板'
            });
        } catch (e) {
            if (!/single|exist/i.test(String((e && e.message) || e))) throw e;
        }
    })();
    try { await offscreenPending; } finally { offscreenPending = null; }
}

async function writeClipboardViaOffscreen(html, plain) {
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            await ensureOffscreenDoc();
            const res = await Promise.race([
                chrome.runtime.sendMessage({
                    target: 'fscp-offscreen',
                    type: 'FSCP_OFFSCREEN_WRITE',
                    html: String(html || ''),
                    plain: String(plain || '')
                }),
                new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'offscreen 写入超时' }), 6000))
            ]);
            if (res && res.ok) return { ok: true, method: res.method || 'offscreen' };
            lastErr = (res && res.error) || 'offscreen 写入失败';
        } catch (e) {
            lastErr = String((e && e.message) || e);
        }
        await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, error: lastErr };
}

globalThis.__fscpWriteClipboard = writeClipboardViaOffscreen;

// ---------- 页面主世界：拦截下载链接锚点 ----------
// 手册附件卡片的下载按钮是 JS 事件：页面拿到下载地址后动态创建 <a href> 并 click()。
// 注入一段主世界监听（隔离世界改不到页面原型），当 content 把 data-fscp-dl-arm 置 1 时，
// 记录被点击锚点的 href 并阻止真正跳转/开新标签，供复制时把附件卡换成可点击下载链接。
function fscpDlHookMain() {
    if (window.__fscpDlHook) return;
    window.__fscpDlHook = true;
    document.addEventListener('click', function (e) {
        try {
            var root = document.documentElement;
            if (!root || root.getAttribute('data-fscp-dl-arm') !== '1') return;
            var t = e.target;
            var a = t && t.closest ? t.closest('a[href]') : null;
            if (!a) return;
            var href = a.href || a.getAttribute('href') || '';
            if (!href) return;
            root.setAttribute('data-fscp-dl', href);
            try { window.postMessage({ __fscpDlHref: href }, '*'); } catch (_) {}
            e.preventDefault();
            e.stopImmediatePropagation();
        } catch (_) {}
    }, true);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'FSCP_ENSURE_DL_HOOK') {
        const tabId = sender && sender.tab && sender.tab.id;
        if (!tabId || !chrome.scripting) {
            sendResponse({ ok: false, error: 'no tab' });
            return;
        }
        try {
            chrome.scripting.executeScript({
                target: { tabId, frameIds: [typeof sender.frameId === 'number' ? sender.frameId : 0] },
                world: 'MAIN',
                func: fscpDlHookMain
            }).then(() => sendResponse({ ok: true }))
              .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        } catch (e) {
            sendResponse({ ok: false, error: String((e && e.message) || e) });
        }
        return true;
    }
    if (msg.type === 'FSCP_FETCH_IMAGE') {
        fetchImageAsDataUrl(msg.url, msg.pageUrl)
            .then((r) => sendResponse(r))
            .catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true;
    }
    if (msg.type === 'FSCP_WRITE_CLIPBOARD') {
        writeClipboardViaOffscreen(msg.html, msg.plain)
            .then((r) => sendResponse(r))
            .catch((e) => sendResponse({ ok: false, error: String(e) }));
        return true;
    }
});
