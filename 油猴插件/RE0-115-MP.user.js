// ==UserScript==
// @name         RE0 手动推送至 115 与 MoviePilot 整理
// @namespace    local.re0.moviepilot
// @version      1.0.0
// @description  在已解锁的资源卡片手动推送，电影支持特效字幕标记，可联动一次手动整理。
// @match        https://re0.me/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_getTab
// @grant        GM_saveTab
// @connect      115.com
// @connect      my.115.com
// @connect      webapi.115.com
// @connect      *
// ==/UserScript==

(() => {
    'use strict';
    // MP 主机由用户在设置中指定，115 请求只发送给固定服务。脚本不读取或保存浏览器凭据。
    const KEY = 're0-settings-v1';
    const defaults = {
        folder: '', labels: ['特效字幕', '多特效字幕', 'kkyy特效字幕', 'BHYS特效字幕'],
        link: false, delay: 60, base: '', key: '', active: 'cd',
        cd: { storage: '', path: '' }, direct: { storage: '', path: '' }
    };
    const settings = () => ({ ...defaults, ...GM_getValue(KEY, {}) });
    const delaySeconds = value => [30, 60, 120].includes(Number(value)) ? Number(value) : defaults.delay;
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const fail = message => { throw new Error(message); };
    const validTag = value => /^[^\[\]<>:"/\\|?*\x00-\x1f]{1,64}$/u.test(value);
    const normalizeLabels = text => {
        const labels = [...new Set(text.split(/\r?\n/).map(x => x.trim()).filter(Boolean))];
        if (!labels.includes('特效字幕')) labels.unshift('特效字幕');
        if (labels.some(x => !validTag(x) || x === '无特效')) {
            fail('标签最多 64 个字符，不能含方括号或文件名禁用字符。“无特效”为固定选项。');
        }
        return labels;
    };
    const normalizePath = text => {
        const path = text.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
        if (!path.startsWith('/') || path.split('/').some(x => x === '..' || x === '.')) {
            fail('请填写以 / 开头的完整子目录路径，不能使用根目录或相对路径。');
        }
        return path;
    };
    function mpBase(value) {
        let url;
        try { url = new URL(value.trim()); } catch { fail('请填写 MP 服务地址，包含 http:// 或 https://。'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            fail('MP 地址不能带用户名、密码或查询参数。');
        }
        return url.href.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
    }
    function validate(cfg) {
        if (!/^[1-9]\d*$/.test(cfg.folder)) normalizePath(cfg.folder);
        if (!cfg.link) return;
        mpBase(cfg.base);
        if (!cfg.key) fail('请填写 MP 的 API 密钥。');
        if (!cfg[cfg.active].storage) fail('请读取并选择 MP 存储实例，或填写该存储的实例 ID。');
        normalizePath(cfg[cfg.active].path);
    }

    // 页面只依据当前卡片。解锁人数、分享预览文件以及文字中的链接类型均不代表已解锁。
    function detectLabel(movie, note) {
        if (!movie || !note.includes('特效')) return null;
        return /特效[ \u3000\u00a0]*字幕/.test(note) ? '特效字幕' : '';
    }
    function textNode(root, value) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.nodeValue.trim() === value && !node.parentElement.closest('script,style,noscript,template,[hidden]')) {
                return node.parentElement;
            }
        }
        return null;
    }
    function readNote(label, card) {
        for (let el = label; el && el !== card; el = el.parentElement) {
            const text = el.textContent.trim().replace(/^分享者备注\s*/, '');
            if (text) return text;
            if (el.nextElementSibling) return el.nextElementSibling.textContent.trim();
        }
        return '';
    }
    function parseEd2k(text) {
        const map = new Map();
        for (const match of text.matchAll(/ed2k:\/\/\|file\|([^|\r\n]+)\|(\d+)\|([0-9a-f]{32})\|(?:[^|\r\n]*\|)*?\//gi)) {
            let name = match[1];
            try { name = decodeURIComponent(name); } catch { /* 保留未编码的文件名 */ }
            map.set(match[3].toLowerCase(), { url: match[0], name, size: Number(match[2]) });
        }
        return [...map.values()];
    }
    function parseShare(card) {
        for (const a of card.querySelectorAll('a[href]')) {
            let u;
            try { u = new URL(a.href); } catch { continue; }
            if (!/^(?:www\.)?(?:115|115cdn|anxia)\.com$/i.test(u.hostname)) continue;
            const code = u.pathname.match(/^\/s\/([a-z0-9]+)\/?$/i)?.[1];
            if (!code) continue;
            const password = u.searchParams.get('password') || u.searchParams.get('receive_code') ||
                card.textContent.match(/(?:访问码|提取码|接收码)[\s:：]*([a-z0-9]{4})/i)?.[1] || '';
            return { share_code: code, receive_code: password };
        }
        return null;
    }
    function readCard() {
        const id = location.pathname.match(/^\/resource\/([^/]+)\/?$/)?.[1];
        if (!id) return null;
        const detail = [...document.links].find(a => a.origin === location.origin &&
            /^\/(movie|tv)\//.test(a.pathname) && a.textContent.includes('返回影视详情'));
        const type = detail?.pathname.split('/')[1] ||
            new URLSearchParams(location.search).get('from')?.match(/^\/(movie|tv)\//)?.[1];
        const unlocked = textNode(document.body, '资源访问');
        const title = unlocked || textNode(document.body, '确认后访问资源');
        const note = textNode(document.body, '分享者备注');
        if (!title) return null;
        let card = title.parentElement;
        if (note) {
            while (card && !card.contains(note)) card = card.parentElement;
        }
        if (!card || card === document.body) return null;
        // 有些资源没有备注，或链接在备注面板外层。只向上找到包含操作区的最近容器。
        let panel = card;
        while (panel && panel !== document.body && !(detail && panel.contains(detail))) {
            if (unlocked ? (parseShare(panel) || /ed2k:\/\/\|file\|/i.test(panel.textContent)) :
                textNode(panel, '确认解锁')) {
                card = panel;
                break;
            }
            panel = panel.parentElement;
        }
        if (!note && card === title.parentElement) {
            card = title.closest('article,section,[data-slot="base"]') || card;
        }
        // 避免从资源区、文件预览或网页其他位置识别字幕。
        const label = detectLabel(type === 'movie', note ? readNote(note, card) : '');
        const locked = !unlocked ||
            [...card.querySelectorAll('button')].some(el => el.textContent.trim() === '确认解锁');
        const share = locked ? null : parseShare(card);
        const links = locked || share ? [] : parseEd2k(card.textContent);
        const count = Number(card.textContent.match(/复制全部\s*[（(]\s*(\d+)\s*条/)?.[1] || 0);
        const ready = !locked && !!type && (!!share || (links.length > 0 && (!count || links.length === count)));
        return { id, card, type, label, locked, ready, share, links };
    }

    // 数字形式的网盘文件 ID 可能超过 JS 安全整数上限，必须保留原值。
    function parseResponse(body) {
        return JSON.parse(body, (_, value, ctx) => {
            if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
                if (!ctx?.source) fail('当前浏览器无法安全读取长文件 ID，请更新浏览器。');
                return ctx.source;
            }
            return value;
        });
    }
    function request(url, title, { method = 'GET', body, key, timeout = 25000 } = {}) {
        const headers = { Accept: 'application/json' };
        if (key) headers['X-API-KEY'] = key;
        if (body) headers['Content-Type'] = key ? 'application/json' : 'application/x-www-form-urlencoded; charset=UTF-8';
        return new Promise((resolve, reject) => {
            const error = message => reject(new Error(title + '：' + message));
            GM_xmlhttpRequest({
                method, url, headers, timeout, redirect: 'error', anonymous: !!key,
                data: body ? (key ? JSON.stringify(body) : new URLSearchParams(body).toString()) : undefined,
                ontimeout: () => error('请求超时，请先核实服务端状态。'),
                onabort: () => error('请求已取消。'),
                onerror: () => error('请求失败，请检查地址、网络及油猴连接权限。'),
                onload(r) {
                    if (r.status < 200 || r.status >= 300) return error('HTTP ' + r.status);
                    let result;
                    try { result = parseResponse(r.responseText); }
                    catch (e) { return error(e instanceof SyntaxError ? (key ? '请检查 MP 地址。' : '请确认浏览器已登录 115。') : e.message); }
                    if (!result || typeof result !== 'object') return error('返回数据无效。');
                    if (result.success === false || [false, 0, '0', 'false'].includes(result.state)) {
                        return error(String(result.error_msg || result.error || result.message || result.msg ||
                            ('操作未成功，错误码 ' + (result.errno ?? result.code ?? '未知'))).slice(0, 160));
                    }
                    resolve(result);
                }
            });
        });
    }
    const disk = (route, params, title, post = false) => {
        const url = 'https://webapi.115.com/' + route;
        return post ? request(url, title, { method: 'POST', body: params }) :
            request(url + '?' + new URLSearchParams(params), title);
    };
    const mp = (cfg, route, body, timeout) => request(mpBase(cfg.base) + '/api/v1/' + route, 'MP ' + route.split('?')[0],
        { method: body ? 'POST' : 'GET', key: cfg.key, body, timeout });
    async function mpList(cfg, route, title) {
        const result = await mp(cfg, route);
        const rows = Array.isArray(result) ? result : result.data;
        if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
            fail('MP 返回的' + title + '格式异常，请核对服务地址和接口版本。');
        }
        return rows;
    }
    const goodId = value => /^[1-9]\d*$/.test(String(value ?? ''));
    async function folderId(folder) {
        if (goodId(folder)) return folder;
        const r = await disk('files/getid', { path: normalizePath(folder) }, '查找 115 保存目录');
        const cid = r.id ?? r.cid ?? r.data?.id;
        if (!goodId(cid)) fail('找不到 115 保存目录，请核对路径或填写目录 ID。');
        return String(cid);
    }
    function entry(row) {
        const dir = !goodId(row.fid) && (goodId(row.cid) || row.is_dir === 1 || row.fc === '0');
        const id = String(dir ? (row.cid ?? row.file_id) : (row.fid ?? row.file_id));
        const name = row.n ?? row.fn ?? row.file_name;
        if (!goodId(id) || !name || /[\\/]/.test(name)) fail('115 文件信息不完整，已停止处理。');
        return { id, name, dir, size: Number(row.s ?? row.fs ?? row.file_size ?? 0), sha: row.sha ?? row.sha1 };
    }
    async function list(cid, share) {
        const items = [];
        for (let offset = 0; ; ) {
            const args = { cid, offset, limit: 1000 };
            const r = share ? await disk('share/snap', { ...args, ...share }, '读取分享列表') :
                await disk('files', { ...args, show_dir: 1, format: 'json', record_open_time: 0 }, '检查 115 目录');
            const rows = share ? r.data?.list : r.data;
            if (!Array.isArray(rows)) fail('115 未返回有效文件列表，请检查登录状态或分享有效性。');
            if (rows.length && offset && entry(rows[0]).id === items[0].id) fail('115 分页异常，已停止。');
            items.push(...rows.map(entry));
            offset += rows.length;
            const count = Number(share ? r.data.count : r.count);
            if (!rows.length || (Number.isFinite(count) ? offset >= count : rows.length < args.limit)) break;
        }
        return items;
    }

    // 只提交一次。整批以页面实际链接为准，决不从备注推算集数。
    const offline = 'https://115.com/web/lixian/?ct=lixian&ac=';
    async function submitEd(links, cid, tag) {
        const auth = await request('https://115.com/?ct=offline&ac=space', '检查 115 云下载');
        if (!auth.sign || !auth.time) fail('请先在当前浏览器登录 115，再检查云下载权限。');
        for (let i = 0; i < links.length; i += 20) {
            const part = links.slice(i, i + 20);
            const body = { wp_path_id: cid, sign: auth.sign, time: auth.time };
            const single = part.length === 1;
            part.forEach((link, n) => {
                // 只替换提交副本的文件名，沿用原链接的编码方式，保留大小、哈希及附加字段。
                let url = link.url;
                if (tag && video.test(link.name)) {
                    const name = taggedName(link.name, tag);
                    url = url.replace(/^(ed2k:\/\/\|file\|)([^|]+)/i, (_, prefix, raw) =>
                        prefix + (raw === link.name ? name : encodeURIComponent(name)));
                }
                body[single ? 'url' : 'url[' + n + ']'] = url;
            });
            const result = await request(offline + (single ? 'add_task_url' : 'add_task_urls'),
                '提交云下载（已提交 ' + i + ' 条）', { method: 'POST', body });
            const rows = single ? [result] : (result.result ?? result.data?.result ?? result.data);
            if (!Array.isArray(rows) || rows.length !== part.length) {
                fail('云下载返回的条数不符，可能已部分提交，请到 115 核实。');
            }
            const failed = rows.filter(r => !r || ![true, 1, '1'].includes(r.state));
            if (failed.length) fail('云下载本批 ' + failed.length + ' 条未成功，已停止后续操作，请在 115 核实。');
        }
    }
    async function untilReady(fn, message) {
        for (const ms of [0, 2000, 3000, 5000, 10000]) {
            if (ms) await wait(ms);
            const value = await fn();
            if (value) return value;
        }
        fail(message);
    }
    async function newItems(cid, before, expected) {
        return untilReady(async () => {
            const fresh = (await list(cid)).filter(x => !before.has(x.id));
            const matches = expected.map(item => {
                const options = fresh.filter(f => f.dir === !!item.dir &&
                    item.name === f.name &&
                    (f.dir || ((!item.size || f.size === item.size) && (!item.sha || !f.sha || f.sha === item.sha))));
                if (options.length > 1) fail('发现多个同名候选，已停止标记和整理。');
                return options[0];
            });
            if (matches.some(x => !x)) return;
            if (new Set(matches.map(x => x.id)).size !== matches.length) fail('无法唯一定位本批资源。');
            return matches;
        }, '转存已提交，暂未找到对应的新文件。未改名、未整理，请在 115 核实。');
    }
    const video = /\.(?:mkv|mp4|avi|mov|m4v|ts|m2ts|wmv|flv|webm|mpg|mpeg|iso|rmvb)$/i;
    async function movieFile(items) {
        const queue = items.map(item => ({ item, parents: [] }));
        let found;
        let visited = 0;
        while (queue.length) {
            const { item, parents } = queue.shift();
            if (item.dir) {
                if (++visited > 30) fail('本次转存的子目录过多，无法安全确定电影主文件。');
                const children = await list(item.id);
                if (!children.length) return null;
                for (const child of children) queue.push({ item: { ...child, parent: item.id }, parents: [...parents, item.name] });
            } else if (video.test(item.name)) {
                if (found) fail('本次资源包含多个视频，未猜测版本，未标记或整理。');
                found = { item, parents };
            }
        }
        return found;
    }
    function taggedName(name, tag) {
        if (!validTag(tag) || tag === '无特效') fail('无效的字幕标签。');
        const dot = name.lastIndexOf('.');
        if (dot <= 0) fail('无法确定文件扩展名。');
        return name.slice(0, dot).replace(/\[ZM=[^\[\]]+\]$/, '') + '[ZM=' + tag + ']' + name.slice(dot);
    }
    async function markMovie(cid, roots, tag) {
        // 分享目录可能先于其中的视频出现，找到电影文件后才执行改名。
        const found = await untilReady(() => movieFile(roots), '转存后未找到可标记的电影文件，未改名、未整理。');
        const { item } = found;
        const name = taggedName(item.name, tag);
        if (name === item.name) return found;
        const parent = item.parent || cid;
        const siblings = await list(parent);
        if (!siblings.some(x => x.id === item.id && x.name === item.name) || siblings.some(x => x.name === name)) {
            fail('源文件已变化或存在同名文件，未改名、未整理。');
        }
        await disk('files/batch_rename', { ['files_new_name[' + item.id + ']']: name }, '添加电影标记', true);
        await untilReady(async () => (await list(parent)).some(x => x.id === item.id && x.name === name),
            '未能核实改名结果，未触发整理。');
        item.name = name;
        return found;
    }

    // 只指定来源目录，同一路径下的多条整理规则由 MP 自动匹配。
    function mpDir(storage, path) {
        return { storage, path: path + '/', name: path.split('/').at(-1), type: 'dir' };
    }
    async function organize(cfg, report) {
        const selected = cfg[cfg.active];
        const source = mpDir(selected.storage, normalizePath(selected.path));
        // 按截止时间显示倒计时，避免后台标签页的计时器节流逐秒累积误差。
        const end = performance.now() + delaySeconds(cfg.delay) * 1000;
        for (let left = end - performance.now(); left > 0; left = end - performance.now()) {
            report(Math.ceil(left / 1000) + ' 秒后提交 MP 手动整理…');
            await wait(Math.min(1000, Math.ceil(left)));
        }
        report('已请求 MP 立即整理，正在等待结果…');
        // 前台整理会等待 MP 执行，单独为这次请求预留 10 分钟。
        const r = await mp(cfg, 'transfer/manual?background=false', { fileitem: source }, 600000);
        if (r.success !== true) fail('未取得 MP 整理回执，请在 MP 核实整理结果。');
    }
    async function push(resource, tag, cfg, report) {
        validate(cfg);
        report('核对 115 保存目录…');
        const cid = await folderId(cfg.folder);
        const share = resource.share;
        const label = resource.type === 'movie' && resource.label !== null ? tag : '';
        if (share) {
            report('读取分享…');
            const expected = await list('0', share);
            if (!expected.length) fail('分享目录为空。');
            const before = label ? new Set((await list(cid)).map(x => x.id)) : null;
            report('正在转存…');
            const receipt = await disk('share/receive', { ...share, file_id: expected.map(x => x.id).join(','), cid }, '115 转存', true);
            if (![true, 1, '1'].includes(receipt.state)) fail('未取得 115 转存成功回执，请在网盘核实。');
            if (label) {
                report('查找本次转存的电影…');
                const roots = await newItems(cid, before, expected);
                report('添加并核实字幕标记…');
                await markMovie(cid, roots, label);
            }
        } else {
            report('提交 ' + resource.links.length + ' 条…');
            await submitEd(resource.links, cid, label);
        }
        if (cfg.link) {
            await organize(cfg, report);
            return '已提交一次 MP 整理，请在 MP 查看结果';
        }
        if (!share) return '115 已接受 ' + resource.links.length + ' 条云下载任务';
        return label ? '已保存并标记为「' + label + '」' : '115 已接受转存请求';
    }

    // 登录状态接口用 state=false 表示未登录。请求失败时保留未知状态，避免误报。
    function check115Login(button) {
        if (button.disabled) return;
        button.disabled = true;
        button.dataset.state = 'checking';
        button.textContent = '115 检测中…';
        function show(state, text) {
            button.dataset.state = state;
            button.textContent = text;
            button.disabled = false;
        }
        const unknown = () => show('unknown', '115 状态未知');
        try {
            GM_xmlhttpRequest({
                method: 'GET', url: 'https://my.115.com/?ct=guide&ac=status',
                headers: { Accept: 'application/json' }, timeout: 8000, nocache: true,
                anonymous: false, redirect: 'error',
                ontimeout: unknown, onabort: unknown, onerror: unknown,
                onload(r) {
                    if (r.status !== 200) return unknown();
                    let state;
                    try { state = JSON.parse(r.responseText)?.state; } catch { return unknown(); }
                    if ([true, 1, '1', 'true'].includes(state)) show('online', '115 已登录');
                    else if ([false, 0, '0', 'false'].includes(state)) show('offline', '115 未登录');
                    else unknown();
                }
            });
        } catch { unknown(); }
    }

    // 仅把固定的界面模板写进隔离区域，网页内容和用户设置都按纯文本处理。
    const css = `
        :host{all:initial;font:14px/1.5 "Microsoft YaHei",sans-serif;color:#29283d;color-scheme:light}
        *{box-sizing:border-box}
        button,input,select,textarea{font:inherit;color:inherit;border:1px solid #d6d6e5;border-radius:10px;background:white;padding:8px 12px}
        button,select{cursor:pointer}button{font-weight:600}button.primary{background:#6255d9;color:white;border-color:transparent}
        button:disabled{opacity:.5;cursor:not-allowed}button:not(:disabled):hover{filter:brightness(.95)}
        :focus-visible{outline:2px solid #8375e7;outline-offset:2px}
        .row{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
        small,output{display:block;font-size:12px;color:#64647d;overflow-wrap:anywhere}
        output{max-width:320px;text-align:right;background:#fafafe;border-radius:8px;margin-left:auto}
        output:not(:empty){padding:6px 9px;margin-top:5px}
        .error{color:#aa2738}
        dialog{font:inherit;color:inherit;background:white;border:0;border-radius:18px;width:min(530px,95vw);max-height:90vh;padding:22px;box-shadow:0 14px 60px #19133430}
        dialog::backdrop{background:#18163355}
        h2,h3{margin:0 0 10px}h3{font-size:15px;margin-top:17px;color:#594bbb}
        .login-row{justify-content:space-between;margin-bottom:10px}
        .login-row h2{margin:0}
        #login115{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:#64647d;background:transparent;border:0;padding:5px 8px}
        #login115::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
        #login115[data-state=online]{color:#08784e}
        #login115[data-state=offline]{color:#c02c3a}
        @keyframes breathe{0%,100%{opacity:.65;box-shadow:0 0 0 0 currentColor}50%{opacity:1;box-shadow:0 0 0 4px color-mix(in srgb,currentColor 16%,transparent)}}
        @media (prefers-reduced-motion:no-preference){
            #login115:is([data-state=online],[data-state=offline])::before{animation:breathe 2.4s ease-in-out infinite}
        }
        label{display:block;margin:8px 0}input:not([type=checkbox]),textarea{display:block;width:100%;margin-top:4px}
        textarea{resize:vertical}input[type=checkbox]{accent-color:#6255d9}
        .pair{display:grid;grid-template-columns:2fr 3fr;gap:10px}
        footer{position:sticky;bottom:-22px;background:white;padding:12px 0 4px}
    `;
    function container(html) {
        const host = document.createElement('div');
        const root = host.attachShadow({ mode: 'closed' });
        root.innerHTML = '<style>' + css + '</style>' + html;
        return { host, root };
    }
    function openSettings() {
        if (document.getElementById('re0-mp-settings')) return;
        const cfg = settings();
        const { host, root } = container(`
            <dialog aria-label="推送设置"><form>
                <div class="row login-row">
                    <h2>115 推送设置</h2>
                    <button type="button" id="login115" title="点击重新检测 115 登录状态" aria-live="polite">115 检测中…</button>
                </div>
                <label>115 保存目录或目录 ID<input name="folder" placeholder="/视频/离线/01_MOVIEPILOT整理/" required></label>
                <small>使用 115 中已存在的目录。请先在同一浏览器登录 115。</small>
                <h3>MoviePilot 联动</h3>
                <label><input type="checkbox" name="link"> 延迟触发一次手动整理</label>
                <label>整理延迟 <select name="delay">
                    <option value="30">30 秒</option><option value="60">1 分钟</option><option value="120">2 分钟</option>
                </select></label>
                <small>云下载全部提交成功或分享转存成功后开始计时。需要改名的分享在确认改名成功后开始计时。</small>
                <small>会整理所填来源目录中的全部待处理文件。请只填专用中转目录，等待期间保留当前页面。</small>
                <label>MP 服务地址<input name="base" placeholder="https://你的服务器" autocomplete="off"></label>
                <label>MP API 密钥<input type="password" name="key" autocomplete="off"></label>
                <small>仅保存在油猴设置中。请使用可信的 MP 服务地址，优先使用 HTTPS。</small>
                <div class="row"><label>当前存储 <select name="active"><option value="cd">CloudDrive</option><option value="direct">115 网盘</option></select></label>
                    <button type="button" id="load">读取 MP 存储</button></div>
                <datalist id="instances"></datalist>
                <div class="pair">
                    <label>CD2 存储 ID<input name="cdId" list="instances"></label>
                    <label>CD2 整理来源路径<input name="cdPath" placeholder="/115open/视频/离线/…"></label>
                    <label>115 存储 ID<input name="directId" list="instances"></label>
                    <label>115 整理来源路径<input name="directPath" placeholder="/视频/离线/…"></label>
                </div>
                <small>可读取后从输入框下拉选择存储。路径从 MP 的目录设置复制，需和上面的 115 保存目录指向同一位置。</small>
                <h3>电影字幕标签</h3>
                <label>每行一个，按顺序显示<textarea name="labels" rows="5"></textarea></label>
                <small>无需方括号。“无特效”为固定选项，“特效字幕”为明确匹配时的默认值。仅处理电影。</small>
                <footer><small role="status"></small><div class="row">
                    <button type="button" id="cancel">取消</button><button class="primary">保存设置</button>
                </div></footer>
            </form></dialog>
        `);
        host.id = 're0-mp-settings';
        const dialog = root.querySelector('dialog');
        const form = root.querySelector('form');
        const f = form.elements;
        const status = root.querySelector('[role=status]');
        f.folder.value = cfg.folder;
        f.link.checked = cfg.link;
        f.delay.value = String(delaySeconds(cfg.delay));
        f.active.value = cfg.active;
        f.base.value = cfg.base;
        f.key.value = cfg.key;
        f.labels.value = cfg.labels.join('\n');
        for (const group of ['cd', 'direct']) {
            f[group + 'Id'].value = cfg[group].storage;
            f[group + 'Path'].value = cfg[group].path;
        }
        const auth = () => ({ base: f.base.value.trim(), key: f.key.value.trim() });
        function feedback(msg, error = false) {
            status.textContent = msg;
            status.className = error ? 'error' : '';
        }
        root.querySelector('#load').onclick = async e => {
            if (!e.isTrusted) return;
            const btn = e.currentTarget;
            btn.disabled = true;
            feedback('正在读取存储…');
            try {
                const info = auth();
                mpBase(info.base);
                if (!info.key) fail('请先填写 MP API 密钥。');
                const options = await mpList(info, 'storage/options', '存储列表');
                if (options.some(item => !item.name || !(item.id || item.type))) {
                    fail('MP 返回的存储信息不完整，请核对存储配置。');
                }
                const data = root.querySelector('#instances');
                data.replaceChildren(...options.map(item => new Option(item.name + '（' + item.type + '）', item.id || item.type)));
                feedback('已读取 ' + options.length + ' 个存储，可在存储 ID 框内选择。');
            } catch (err) { feedback(err.message, true); }
            finally { btn.disabled = false; }
        };
        form.onsubmit = e => {
            e.preventDefault();
            if (!e.isTrusted) return;
            try {
                const next = { ...auth(), folder: f.folder.value.trim(), link: f.link.checked, active: f.active.value,
                    delay: delaySeconds(f.delay.value), labels: normalizeLabels(f.labels.value) };
                for (const group of ['cd', 'direct']) {
                    next[group] = { storage: f[group + 'Id'].value.trim(), path: f[group + 'Path'].value.trim() };
                }
                validate(next);
                GM_setValue(KEY, next);
                dialog.close();
                refresh();
            } catch (err) { feedback(err.message, true); }
        };
        root.querySelector('#cancel').onclick = () => dialog.close();
        dialog.onclose = () => host.remove();
        document.body.append(host);
        dialog.showModal();
        const login = root.querySelector('#login115');
        login.onclick = e => { if (e.isTrusted) check115Login(login); };
        check115Login(login);
    }

    // 只在本标签页保存各资源的手动选择。回退、局部重绘均不重复推送。
    let ui, busy = false;
    const selected = new Map();
    const finished = new Map();
    function unmount() {
        if (!ui) return;
        ui.host.remove();
        if (ui.positioned && ui.card.style.position === 'relative') ui.card.style.position = ui.oldPosition;
        ui = null;
    }
    function mount(card, id) {
        const { host, root } = container('<div class="row"><select aria-label="电影字幕标签"></select>' +
            '<button class="primary">推送至115</button><button title="推送设置" aria-label="推送设置">⚙</button></div>' +
            '<output role="status" aria-live="polite"></output>');
        const oldPosition = card.style.position;
        const positioned = ['static', ''].includes(getComputedStyle(card).position);
        if (positioned) card.style.position = 'relative';
        host.style.cssText = 'position:absolute;top:14px;right:16px;z-index:20;max-width:calc(100% - 32px)';
        const select = root.querySelector('select');
        const [send, config] = root.querySelectorAll('button');
        const status = root.querySelector('output');
        config.onclick = e => { if (e.isTrusted) openSettings(); };
        select.onchange = () => {
            selected.set(id, select.value);
            GM_getTab(tab => {
                tab.re0Labels = { ...tab.re0Labels, [id]: select.value };
                GM_saveTab(tab);
            });
        };
        send.onclick = async e => {
            if (!e.isTrusted || busy || finished.has(id)) return;
            const current = readCard();
            if (!current?.ready || current.id !== id || current.card !== card) return refresh();
            const cfg = settings();
            try { validate(cfg); }
            catch (err) { status.textContent = err.message; openSettings(); return; }
            const label = current.label === null ? '' : select.value;
            if (label && !cfg.labels.includes(label)) return refresh();
            busy = true;
            status.className = '';
            refresh();
            try {
                const result = await push(current, label, cfg, msg => { status.textContent = msg; });
                finished.set(id, result);
            } catch (err) {
                status.className = 'error';
                status.textContent = err.message + ' 请核对后再重试。';
            } finally { busy = false; refresh(); }
        };
        card.append(host);
        return { host, card, id, select, send, status, positioned, oldPosition };
    }
    function refresh() {
        const res = readCard();
        if (ui && (!ui.host.isConnected || res?.card !== ui.card || res?.id !== ui.id)) unmount();
        if (!res) return;
        if (!ui) ui = mount(res.card, res.id);
        const { select, send, status } = ui;
        const labels = settings().labels;
        const signature = JSON.stringify(labels);
        if (signature !== ui.signature) {
            select.replaceChildren(new Option('无特效', ''), ...labels.map(v => new Option(v, v)));
            ui.signature = signature;
        }
        select.hidden = res.label === null;
        const previous = selected.get(res.id);
        select.value = previous === '' || labels.includes(previous) ? previous : res.label || '';
        const done = finished.get(res.id);
        send.disabled = !res.ready || busy || !!done;
        select.disabled = busy || !!done;
        send.textContent = done ? '已推送' : busy ? '处理中…' : '推送至115';
        send.title = res.locked ? '请先手动解锁' : !res.ready ? '资源或链接尚未加载完整' : '';
        if (done) status.textContent = done;
    }
    let timer;
    function schedule() {
        if (!timer) timer = setTimeout(() => { timer = null; refresh(); }, 160);
    }
    GM_registerMenuCommand('RE0 推送设置', openSettings);
    GM_getTab(tab => {
        for (const [id, label] of Object.entries(tab.re0Labels || {})) {
            if (!selected.has(id)) selected.set(id, label);
        }
        refresh();
    });
    window.addEventListener('pageshow', schedule);
    window.addEventListener('popstate', schedule);
    new MutationObserver(schedule).observe(document.body, {
        childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href']
    });
})();

