// 飞书文档复制插件（含图片）- offscreen 剪贴板写入
// 扩展页面拥有 clipboardWrite 权限，不受宿主页面失焦 / 用户手势过期 / 页面 copy 拦截影响。
(() => {
    'use strict';

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function writeViaClipboardApi(html, plain) {
        if (!navigator.clipboard || !window.ClipboardItem) {
            return Promise.reject(new Error('Clipboard API 不可用'));
        }
        const item = new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([plain || ''], { type: 'text/plain' })
        });
        return navigator.clipboard.write([item]);
    }

    function writeViaExecCommand(html) {
        const holder = document.createElement('div');
        holder.contentEditable = 'true';
        holder.setAttribute('style', 'position:fixed;left:0;top:0;width:800px;height:600px;opacity:0;pointer-events:none;overflow:hidden;background:#fff;color:#1f2329;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:15px;line-height:1.75;');
        holder.innerHTML = html;
        document.body.appendChild(holder);
        try {
            const range = document.createRange();
            range.selectNodeContents(holder);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            return document.execCommand('copy');
        } finally {
            try { window.getSelection().removeAllRanges(); } catch (_) {}
            holder.remove();
        }
    }

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || msg.target !== 'fscp-offscreen' || msg.type !== 'FSCP_OFFSCREEN_WRITE') return;
        (async () => {
            const html = String(msg.html || '');
            const plain = String(msg.plain || '');
            const errors = [];
            let ok = false;
            let method = '';
            for (let attempt = 0; attempt < 3 && !ok; attempt++) {
                try {
                    if (writeViaExecCommand(html)) {
                        ok = true;
                        method = 'offscreen-execCommand';
                    } else {
                        errors.push('execCommand: returned false');
                    }
                } catch (e) {
                    errors.push('execCommand: ' + String((e && e.message) || e));
                }
                if (!ok) {
                    try {
                        await writeViaClipboardApi(html, plain);
                        ok = true;
                        method = 'offscreen-clipboard-api';
                    } catch (e) {
                        errors.push('clipboard-api: ' + String((e && e.message) || e));
                    }
                }
                if (!ok) await sleep(120);
            }
            sendResponse(ok ? { ok: true, method } : { ok: false, error: errors.join('; ').slice(0, 600) });
        })();
        return true;
    });
})();
