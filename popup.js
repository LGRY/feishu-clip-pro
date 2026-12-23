// 飞书文档复制插件（含图片）- popup
(() => {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const statusEl = $('status');
    const statusText = $('statusText');
    const feedback = $('feedback');
    const btnCopy = $('btnCopy');
    const btnHtml = $('btnHtml');
    const btnZip = $('btnZip');
    const btnPick = $('btnPick');
    const btnDiag = $('btnDiag');
    const autoScroll = $('autoScroll');

    let tabId = null;
    let tabUrl = '';
    let ready = false;
    let injecting = false;

    // 记住选项
    try {
        const saved = localStorage.getItem('fscp_autoScroll');
        if (saved === '0') autoScroll.checked = false;
    } catch (_) {}
    autoScroll.addEventListener('change', () => {
        try { localStorage.setItem('fscp_autoScroll', autoScroll.checked ? '1' : '0'); } catch (_) {}
    });

    function setReady(v) {
        ready = v;
        btnCopy.disabled = !v;
        btnHtml.disabled = !v;
        btnZip.disabled = !v;
        btnPick.disabled = !v;
        btnDiag.disabled = !v;
    }

    function say(text, isErr = false) {
        feedback.textContent = text || '';
        feedback.className = isErr ? 'err' : '';
    }

    function isDocLikeUrl(raw) {
        try {
            const u = new URL(raw);
            if (/(^|\.)(feishu\.cn|larksuite\.com|feishu\.net|larkoffice\.com)$/i.test(u.hostname)) {
                return /^\/(docx|docs|wiki|mindnotes|slides|manual)\//i.test(u.pathname);
            }
            return /^\/(docx|docs|wiki|mindnotes|slides|manual)\//i.test(u.pathname) || /^#\/(docx|docs|wiki|manual)\//i.test(u.hash);
        } catch (_) {
            return false;
        }
    }

    // 兜底：标签页如果是在扩展加载/重载之前就打开的，或站点用 SPA 内部路由切到手册页，
    // 浏览器不会自动补注入 content script；此时由弹窗按需注入。
    function injectContentScript(tab, done) {
        if (injecting || !tab || tab.id == null || !chrome.scripting) {
            done(false);
            return;
        }
        injecting = true;
        const target = { tabId: tab.id };
        const finish = (ok) => {
            injecting = false;
            done(!!ok);
        };
        try {
            chrome.scripting.insertCSS({ target, files: ['content.css'] }, () => {
                void chrome.runtime.lastError;
                try {
                    chrome.scripting.executeScript({ target, files: ['content.js'] }, (res) => {
                        void chrome.runtime.lastError;
                        if (!(Array.isArray(res) && res.length > 0)) { finish(false); return; }
                        chrome.tabs.sendMessage(tab.id, { action: 'activate' }, () => {
                            void chrome.runtime.lastError;
                            finish(true);
                        });
                    });
                } catch (_) {
                    finish(false);
                }
            });
        } catch (_) {
            finish(false);
        }
    }

    function paintNotReady(res) {
        statusEl.classList.add('inactive');
        setReady(false);
        if (res && res.ok === false) {
            statusText.textContent = '当前页面未注入扩展，请刷新页面后重试';
        } else if (res && res.ok) {
            statusText.textContent = '当前页不是文档页，打开文档后自动启用';
        } else {
            statusText.textContent = '当前页面未注入扩展，请刷新页面后重试';
        }
    }

    function pingTab(tab, triedInject) {
        chrome.tabs.sendMessage(tab.id, { action: 'ping' }, (res) => {
            const lastErr = chrome.runtime.lastError;
            if (lastErr || !res || !res.ok) {
                if (!triedInject && isDocLikeUrl(tab.url || tabUrl)) {
                    statusText.textContent = '正在把扩展注入当前页面…';
                    injectContentScript(tab, (ok) => {
                        setTimeout(() => pingTab(tab, true), ok ? 300 : 0);
                    });
                    return;
                }
                paintNotReady(null);
                return;
            }
            if (!res.active) {
                if (!triedInject && isDocLikeUrl(tab.url || tabUrl)) {
                    statusText.textContent = '正在把扩展注入当前页面…';
                    injectContentScript(tab, (ok) => {
                        setTimeout(() => pingTab(tab, true), ok ? 300 : 0);
                    });
                    return;
                }
                paintNotReady(res);
                return;
            }
            statusEl.classList.remove('inactive');
            setReady(true);
            statusText.textContent = res.manual ? '已就绪 · 已识别为手册页（/manual/）' : '已就绪 · 整篇复制与图片内联已启用';
        });
    }

    function send(action, retried = false) {
        if (tabId == null) return;
        say('');
        chrome.tabs.sendMessage(tabId, { action, autoScroll: autoScroll.checked }, () => {
            if (chrome.runtime.lastError) {
                if (!retried && isDocLikeUrl(tabUrl)) {
                    statusText.textContent = '正在把扩展注入当前页面…';
                    injectContentScript({ id: tabId }, (ok) => {
                        setTimeout(() => send(action, true), ok ? 250 : 0);
                    });
                    return;
                }
                say('扩展未注入，请刷新页面后重试', true);
                return;
            }
            if (action === 'pickArea') {
                say('已进入框选模式，在页面点击目标区域，Esc 取消');
            } else if (action === 'diag') {
                say('已复制诊断信息，请粘贴发给开发者');
            } else if (action === 'copyAll') {
                // 关闭弹窗让页面重新获得焦点，复制进度/结果见页面右下角提示
                say('已开始复制，进度见页面右下角提示');
                setTimeout(() => { try { window.close(); } catch (_) {} }, 180);
            } else {
                say('已开始，进度见页面右下角提示');
            }
        });
    }

    btnCopy.addEventListener('click', () => send('copyAll'));
    btnHtml.addEventListener('click', () => send('downloadHtml'));
    btnZip.addEventListener('click', () => send('downloadZip'));
    btnPick.addEventListener('click', () => send('pickArea'));
    btnDiag.addEventListener('click', () => send('diag'));

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab) {
            statusText.textContent = '未找到当前标签页';
            return;
        }
        tabId = tab.id;
        tabUrl = tab.url || '';
        pingTab(tab, false);
    });
})();
