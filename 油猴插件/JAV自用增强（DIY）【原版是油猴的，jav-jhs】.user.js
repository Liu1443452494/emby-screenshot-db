// ==UserScript==
// @name         JAV自用增强（DIY）
// @namespace    emby-screenshot-db/jav-diy
// @version      1.0.2
// @description  独立的TXT入库标记、迅雷字幕搜索与增强、评论ED2K链接复制，支持JavDB和JavBus。
// @author       自用扩展
// @license      MIT
// @match        https://javdb.com/*
// @match        https://www.javbus.com/*
// @include      https://javdb*.com/*
// @include      https://*javbus*/*
// @include      https://*javsee*/*
// @include      https://*seejav*/*
// @exclude      https://*javbus*/forum/*
// @exclude      https://*javbus*/*actresses
// @exclude      https://*javsee*/forum/*
// @exclude      https://*javsee*/*actresses
// @exclude      https://*seejav*/forum/*
// @exclude      https://*seejav*/*actresses
// @connect      xunlei.com
// @connect      geilijiasu.com
// @connect      *
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @run-at       document-idle
// @updateURL    none
// @downloadURL  none
// ==/UserScript==

/*
 * 本脚本独立运行，设置、入库清单和界面均与原脚本分开。
 * 安装后，通过油猴菜单“DIY 设置”重新导入项目导出的 TXT 链接列表。
 * 迅雷字幕基础功能参考 JAV-JHS，保留其作者 JAV-JHS 与 MIT 许可说明。
 * 原脚本来源：https://sleazyfork.org/zh-CN/scripts/558525-jav-jhs
 * TXT 解析和字幕增强逻辑迁移自本项目对该脚本的扩展。
 */

(function () {
    "use strict";

    const PREFIX = "jav-diy";
    const SETTINGS_KEY = "jav-diy-settings-v1";
    const LIBRARY_KEY = "jav-diy-library-v1";
    const CACHE_TIME = 30 * 60 * 1000;
    const MAX_LINKS = 100000;
    const MAX_FILE_SIZE = 32 * 1024 * 1024;
    const CARD_SELECTOR = ".movie-list .item, #waterfall .item, .masonry .item";
    const REVIEW_SELECTOR = ".review-content, .review-item .content, .comment-content, .comment-body, #reviewsContainer";
    const isJavDb = /^javdb[^.]*\.com$/i.test(location.hostname);
    const isJavBus = /javbus|javsee|seejav/i.test(location.hostname);

    function normalizeCarNum(value) {
        return String(value || "").trim().toUpperCase().replace(/(?:-(?:LTX|UC|C|U))+$/, "");
    }

    function parseLibraryTxt(text) {
        const codes = new Set();
        const lines = text.split(/\r\n|\n|\r/);
        let linkCount = 0;
        for (let index = 0; index < lines.length; index++) {
            const line = lines[index].trim();
            if (!line) continue;
            if (++linkCount > MAX_LINKS) throw new Error("一次最多导入100000条链接，原清单未更改。");
            try {
                if (line.length > 16000) throw new Error("链接过长");
                const parts = line.split("|");
                if (parts.length < 6 || parts[0].toLowerCase() !== "ed2k://" ||
                    parts[1].toLowerCase() !== "file" || !parts.slice(5).includes("/")) {
                    throw new Error("不是完整的ED2K文件链接");
                }
                const size = parts[3].replace(/^0+/, "");
                if (!/^[0-9]+$/.test(parts[3]) || !size || size.length > 19 ||
                    (size.length === 19 && size > "9223372036854775807")) {
                    throw new Error("文件大小无效");
                }
                if (!/^[0-9a-f]{32}$/i.test(parts[4])) throw new Error("文件哈希格式无效");
                let filename;
                try {
                    filename = decodeURIComponent(parts[2].replace(/%(?![0-9a-f]{2})/gi, "%25")).trim();
                } catch {
                    throw new Error("文件名编码无效");
                }
                const dot = filename.lastIndexOf(".");
                if (dot <= 0 || !/^\.[a-z0-9]{1,12}$/i.test(filename.slice(dot)) ||
                    /[<>:"/\\|?*\x00-\x1f\x7f]/.test(filename)) {
                    throw new Error("文件名或格式后缀无效");
                }
                const code = normalizeCarNum(filename.slice(0, dot));
                if (!code) throw new Error("移除修饰后缀后没有有效番号");
                codes.add(code);
            } catch (error) {
                throw new Error(`第${index + 1}行：${error.message}。请重新导出完整的TXT，原清单未更改。`);
            }
        }
        return { linkCount, codes: Array.from(codes) };
    }

    function validateSnapshot(snapshot) {
        if (snapshot === null) return null;
        if (!snapshot || snapshot.version !== 1 || typeof snapshot.revision !== "string" || !snapshot.revision ||
            typeof snapshot.importedAt !== "string" || !Number.isFinite(Date.parse(snapshot.importedAt)) ||
            !Number.isInteger(snapshot.linkCount) || snapshot.linkCount < 0 || snapshot.linkCount > MAX_LINKS ||
            !Array.isArray(snapshot.codes) || snapshot.codes.length > snapshot.linkCount ||
            snapshot.codes.some(code => typeof code !== "string" || !code || normalizeCarNum(code) !== code) ||
            new Set(snapshot.codes).size !== snapshot.codes.length) {
            throw new Error("本地入库清单格式不正确，请重新导入工具导出的TXT。");
        }
        return snapshot;
    }

    class LibraryStore {
        constructor(onChange = () => {}) {
            this.enabled = true;
            this.snapshot = null;
            this.codes = new Set();
            this.importing = false;
            this.error = "";
            this.generation = 0;
            this.onChange = onChange;
        }

        async load() {
            const generation = ++this.generation;
            try {
                const [settings, saved] = await Promise.all([
                    GM_getValue(SETTINGS_KEY, { enabled: true }),
                    GM_getValue(LIBRARY_KEY, null)
                ]);
                if (generation !== this.generation) return;
                this.enabled = !settings || settings.enabled !== false;
                this.snapshot = validateSnapshot(saved);
                this.codes = new Set(this.snapshot ? this.snapshot.codes : []);
                this.error = "";
            } catch (error) {
                if (generation !== this.generation) return;
                this.snapshot = null;
                this.codes.clear();
                this.error = `读取入库清单失败：${error.message}`;
            }
            this.onChange();
        }

        async setEnabled(enabled) {
            await GM_setValue(SETTINGS_KEY, { enabled: !!enabled });
            this.generation++;
            this.enabled = !!enabled;
            this.onChange();
        }

        async importFile(file, confirmEmpty) {
            if (!file || this.importing) return false;
            this.importing = true;
            this.onChange();
            try {
                if (!/\.txt$/i.test(file.name)) throw new Error("请选择工具导出的TXT文件，原清单未更改。");
                if (file.size > MAX_FILE_SIZE) throw new Error("TXT文件不能超过32MB，原清单未更改。");
                const buffer = await file.arrayBuffer();
                let text;
                try {
                    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
                } catch {
                    throw new Error("TXT不是有效的UTF-8编码，请使用工具重新导出，原清单未更改。");
                }
                const parsed = parseLibraryTxt(text);
                if (!parsed.linkCount && !await confirmEmpty()) return false;
                const snapshot = {
                    version: 1,
                    revision: crypto.randomUUID(),
                    importedAt: new Date().toISOString(),
                    linkCount: parsed.linkCount,
                    codes: parsed.codes
                };
                // 完整解析成功后才覆盖存储，失败时不动原清单；不保存原始链接。
                await GM_setValue(LIBRARY_KEY, snapshot);
                this.generation++;
                this.snapshot = snapshot;
                this.codes = new Set(snapshot.codes);
                this.error = "";
                return true;
            } finally {
                this.importing = false;
                this.onChange();
            }
        }
    }

    function analyzeSubtitle(text, fileExt) {
        const lines = text.split(/\r\n|\n|\r/);
        let dialogue;
        if (fileExt === "ass") {
            // 只检查对白，避免样式、时间轴等内容掩盖乱码。
            let inEvents = false;
            let textIndex = 9;
            let fieldCount = 10;
            const dialogueLines = [];
            for (const line of lines) {
                const section = line.match(/^\s*\[([^\]]+)\]/);
                if (section) inEvents = section[1].toLowerCase() === "events";
                if (inEvents && /^\s*Format\s*:/i.test(line)) {
                    const fields = line.slice(line.indexOf(":") + 1).split(",").map(field => field.trim().toLowerCase());
                    textIndex = fields.indexOf("text");
                    fieldCount = fields.length;
                }
                if (/^\s*Dialogue\s*:/i.test(line) && textIndex >= 0) {
                    const fields = line.slice(line.indexOf(":") + 1).split(",");
                    dialogueLines.push(fields.slice(textIndex, fields.length - (fieldCount - textIndex - 1)).join(","));
                }
            }
            dialogue = dialogueLines.join("\n").replace(/\{[^}]*\}/g, "").replace(/\\[Nnh]/g, " ");
        } else {
            dialogue = lines.filter(line => !/^\s*\d+\s*$/.test(line) &&
                !/^\s*\d+:\d+:\d+[,.]\d+\s*-->/.test(line)).join("\n");
        }
        dialogue = dialogue.replace(/<[^>]*>/g, "").replace(/\s/g, "");
        const length = Math.max(dialogue.length, 1);
        const badCount = (dialogue.match(/[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uE000-\uF8FF]/g) || []).length;
        const commonCount = (dialogue.match(/[的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习便响约支般史感劳团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严龙飞這個來時為說對會與國學們後裡還發麼點開樣進過種從無頭應實體見讓當經長動兩愛聲話問變關別將萬東書車門馬風電業產義廣聽歡覺讀買賣難邊請謝\u3041-\u3096\u30A1-\u30FA]/g) || []).length;
        const badRatio = badCount / length;
        return {
            suspected: (badCount >= 3 && badRatio >= 0.08) || (badCount >= 2 && badRatio >= 0.3),
            score: badRatio * 20 - commonCount / length
        };
    }

    function decodeSubtitle(buffer, fileExt, responseHeaders = "") {
        const bytes = new Uint8Array(buffer);
        const decode = (encoding, fatal = false) => new TextDecoder(encoding, { fatal }).decode(bytes);
        if (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) return decode("utf-8");
        if (bytes[0] === 255 && bytes[1] === 254) return decode("utf-16le");
        if (bytes[0] === 254 && bytes[1] === 255) return decode("utf-16be");
        const pairs = Math.min(Math.floor(bytes.length / 2), 512);
        let evenZeros = 0;
        let oddZeros = 0;
        for (let index = 0; index < pairs; index++) {
            if (bytes[2 * index] === 0) evenZeros++;
            if (bytes[2 * index + 1] === 0) oddZeros++;
        }
        if (pairs >= 4 && oddZeros > pairs / 4 && evenZeros < pairs / 10) return decode("utf-16le");
        if (pairs >= 4 && evenZeros > pairs / 4 && oddZeros < pairs / 10) return decode("utf-16be");
        // 合法的 UTF-8 不再换编码，已经写入文件的替换字符仍需标记。
        try {
            return decode("utf-8", true);
        } catch {
            // 非 UTF-8 文件继续比较常见中文、日文编码。
        }
        let bestText = decode("utf-8");
        let bestScore = analyzeSubtitle(bestText, fileExt).score;
        const charset = responseHeaders.match(/^content-type:[^\r\n]*?charset\s*=\s*["']?([^\s;"']+)/im);
        const encodings = new Set([charset && charset[1], "gb18030", "big5", "shift_jis"].filter(Boolean));
        for (const encoding of encodings) {
            try {
                const text = decode(encoding);
                const score = analyzeSubtitle(text, fileExt).score;
                if (score < bestScore) {
                    bestText = text;
                    bestScore = score;
                }
            } catch {
                // 浏览器不支持的编码不参与比较。
            }
        }
        return bestText;
    }

    function countSubtitles(text, fileExt) {
        if (fileExt === "ass") return (text.match(/^[ \t]*Dialogue[ \t]*:/gim) || []).length;
        if (fileExt !== "srt") return null;
        const timeline = /^[ \t]*\d+:\d{2}:\d{2}[,.]\d{1,3}[ \t]*-->[ \t]*\d+:\d{2}:\d{2}[,.]\d{1,3}(?:[ \t].*)?$/;
        return text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/).filter(block => {
            const lines = block.trim().split("\n");
            const index = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
            return timeline.test(lines[index] || "");
        }).length;
    }

    function isInvalidSubtitle(text) {
        const content = text.trim();
        // 只过滤明确的错误文档，乱码和零对白字幕仍然保留。
        if (/^(?:<\?xml\b[\s\S]*?\?>\s*)?<Error\b[^>]*>[\s\S]*<\/Error>\s*$/i.test(content)) {
            return /<Code\b[^>]*>\s*[^<]+\s*<\/Code>/i.test(content);
        }
        return /^(?:<!doctype\s+html\b[^>]*>\s*)?<html\b[^>]*>[\s\S]*<\/html>\s*$/i.test(content) &&
            /<(title|h1)\b[^>]*>[^<]*(?:\b(?:403|404|410)\b|not\s+found|no\s*such\s*key|access\s+denied|forbidden|文件不存在|资源不存在)[^<]*<\/\1>/i.test(content);
    }

    async function request(url, responseType = "text", allowMissing = false) {
        if (!/^https?:\/\//i.test(url)) throw new Error("字幕链接无效");
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await new Promise((resolve, reject) => {
                    GM_xmlhttpRequest({
                        method: "GET",
                        url,
                        responseType,
                        timeout: 5000,
                        onload: response => {
                            if ((response.status >= 200 && response.status < 300) ||
                                (allowMissing && (response.status === 404 || response.status === 410))) {
                                resolve(response);
                            } else {
                                reject(Object.assign(new Error(`请求失败，状态码：${response.status}`), {
                                    retryable: response.status === 0 || response.status === 408 ||
                                        response.status === 429 || response.status >= 500
                                }));
                            }
                        },
                        onerror: () => reject(new Error("读取字幕时发生网络错误")),
                        ontimeout: () => reject(new Error("读取字幕超时")),
                        onabort: () => reject(Object.assign(new Error("读取字幕已取消"), { retryable: false }))
                    });
                });
            } catch (error) {
                if (attempt === 2 || error.retryable === false) throw error;
            }
        }
    }

    class SubtitleService {
        constructor() {
            this.cache = new Map();
            this.viewed = new Map();
            this.listeners = new Set();
        }

        async search(code) {
            const response = await request(`https://api-shoulei-ssl.xunlei.com/oracle/subtitle?gcid=&cid=&name=${encodeURIComponent(code)}`);
            const data = JSON.parse(response.responseText || response.response || "{}");
            if (!Array.isArray(data.data)) throw new Error("迅雷返回的字幕列表格式不正确，请稍后重试。");
            return data.data.filter(item => item && typeof item.url === "string" && /^https?:\/\//i.test(item.url));
        }

        getSubtitle(url, fileExt) {
            const cached = this.cache.get(url);
            if (cached && cached.expiresAt > Date.now()) return cached.promise;
            if (cached) clearTimeout(cached.timer);
            const entry = { expiresAt: Infinity };
            entry.promise = (async () => {
                const response = await request(url, "arraybuffer", true);
                if (response.status === 404 || response.status === 410) {
                    throw Object.assign(new Error("字幕文件不存在"), { invalidSubtitle: true });
                }
                if (Object.prototype.toString.call(response.response) !== "[object ArrayBuffer]") {
                    throw new Error("字幕响应不是有效的文件内容");
                }
                const text = decodeSubtitle(response.response, fileExt, response.responseHeaders || "");
                if (isInvalidSubtitle(text)) {
                    throw Object.assign(new Error("字幕链接返回了无效内容"), { invalidSubtitle: true });
                }
                return { text, byteLength: response.response.byteLength };
            })().then(result => {
                entry.expiresAt = Date.now() + CACHE_TIME;
                entry.timer = setTimeout(() => {
                    if (this.cache.get(url) === entry) this.cache.delete(url);
                }, CACHE_TIME);
                return result;
            }, error => {
                if (this.cache.get(url) === entry) this.cache.delete(url);
                throw error;
            });
            this.cache.set(url, entry);
            return entry.promise;
        }

        async prepare(items, onProgress, isClosed) {
            const data = items.map(item => ({
                ...item,
                ext: String(item.ext || "").replace(/^\./, "").toLowerCase(),
                suspected: false,
                invalid: false,
                size: null,
                count: null
            }));
            let nextIndex = 0;
            let completed = 0;
            const worker = async () => {
                while (nextIndex < data.length && !isClosed()) {
                    const item = data[nextIndex++];
                    try {
                        const result = await this.getSubtitle(item.url, item.ext);
                        item.size = result.byteLength;
                        item.count = countSubtitles(result.text, item.ext);
                        if (item.ext === "ass" || item.ext === "srt") {
                            item.suspected = analyzeSubtitle(result.text, item.ext).suspected;
                        }
                    } catch (error) {
                        if (error.invalidSubtitle) item.invalid = true;
                        else console.warn("字幕暂时无法检查，保留原条目：", item.name, error);
                    }
                    onProgress(++completed, data.length);
                }
            };
            await Promise.all(Array.from({ length: Math.min(3, data.length) }, worker));
            const groups = Array.from({ length: 6 }, () => []);
            for (const item of data) {
                if (item.invalid) continue;
                const typeIndex = item.ext === "ass" ? 0 : item.ext === "srt" ? 1 : 2;
                groups[(item.suspected ? 3 : 0) + typeIndex].push(item);
            }
            return groups.flat();
        }

        wasViewed(key) {
            const entry = this.viewed.get(key);
            return !!entry && entry.expiresAt > Date.now();
        }

        markViewed(key) {
            const previous = this.viewed.get(key);
            if (previous) clearTimeout(previous.timer);
            const entry = { expiresAt: Date.now() + CACHE_TIME };
            entry.timer = setTimeout(() => {
                if (this.viewed.get(key) !== entry) return;
                this.viewed.delete(key);
                this.listeners.forEach(listener => listener());
            }, CACHE_TIME);
            this.viewed.set(key, entry);
            this.listeners.forEach(listener => listener());
        }
    }

    function sortSubtitles(items, field, direction) {
        if (!field) return items.slice();
        return items.map((item, index) => ({ item, index })).sort((left, right) => {
            const a = left.item[field];
            const b = right.item[field];
            if (!Number.isFinite(a)) return Number.isFinite(b) ? 1 : left.index - right.index;
            if (!Number.isFinite(b)) return -1;
            return (a - b) * direction || left.index - right.index;
        }).map(entry => entry.item);
    }

    const subtitles = new SubtitleService();
    const library = new LibraryStore(() => {
        scheduleScan();
        refreshSettings();
    });

    let uiRoot = null;
    let settingsUi = null;
    const dialogs = [];

    function element(tag, className = "", text = null) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== null) node.textContent = text;
        if (tag === "button") node.type = "button";
        return node;
    }

    function ensureUi() {
        if (uiRoot && uiRoot.host.isConnected) return uiRoot;
        const host = element("div");
        host.dataset.javDiy = "界面";
        host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483646;pointer-events:none;";
        uiRoot = host.attachShadow({ mode: "open" });
        const style = element("style");
        style.textContent = `
            :host { color-scheme: light; }
            * { box-sizing: border-box; }
            .overlay { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
                padding: 20px; background: rgba(0,0,0,.45); pointer-events: auto; font: 14px/1.6 Arial,"Microsoft YaHei",sans-serif; color: #253247; }
            .modal { display: flex; flex-direction: column; width: min(960px,96vw); max-height: 88vh;
                background: #fff; border-radius: 10px; box-shadow: 0 12px 48px #0005; overflow: hidden; }
            .modal.small { width: min(560px,96vw); }
            .modal.preview { width: min(1150px,96vw); height: 84vh; }
            .header { display: flex; align-items: center; gap: 12px; padding: 12px 18px; background: #f3f6fa; border-bottom: 1px solid #dce3eb; }
            .title { flex: 1; margin: 0; font-size: 17px; font-weight: 700; overflow-wrap: anywhere; }
            .close { padding: 2px 10px; font-size: 22px; }
            .body { padding: 18px; overflow: auto; min-height: 0; }
            .footer { display: flex; justify-content: flex-end; gap: 10px; padding: 10px 18px; border-top: 1px solid #dce3eb; }
            button { appearance: none; font: inherit; cursor: pointer; border: 1px solid #bac8d7; border-radius: 5px; padding: 5px 12px; background: #fff; color: #253247; }
            button:hover { background: #edf3fb; }
            button:focus-visible, input:focus-visible { outline: 2px solid #2780d9; outline-offset: 2px; }
            button:disabled { cursor: wait; opacity: .6; }
            .primary { background: #2674bb; color: #fff; border-color: #2674bb; }
            .primary:hover { background: #1d629f; }
            .download { color: #208345; }
            .viewed { background: #eee4ff; color: #6941a5; border-color: #c4a5ef; }
            .row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 15px; }
            .hint { margin: 12px 0 0; color: #66748a; white-space: pre-wrap; }
            .status { margin: 12px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
            .error { color: #b52f2f; }
            input[type="checkbox"] { width: 17px; height: 17px; accent-color: #2674bb; }
            table { border-collapse: collapse; width: 100%; font-size: 13px; }
            th, td { padding: 9px 10px; border-bottom: 1px solid #e1e6ed; text-align: center; vertical-align: middle; }
            th { background: #f5f7fa; white-space: nowrap; }
            td.name { text-align: left; overflow-wrap: anywhere; min-width: 160px; }
            .operations { display: flex; justify-content: center; gap: 6px; white-space: nowrap; }
            .operations button { padding: 3px 9px; }
            .tag { display: inline-block; margin-left: 8px; padding: 1px 5px; border: 1px solid #f5c27a;
                border-radius: 4px; background: #fff3df; color: #995700; font-size: 12px; white-space: nowrap; }
            .sort { padding: 0; border: 0; background: transparent; font-weight: bold; }
            .preview .body { flex: 1; background: #1e1e1e; color: #fff; padding: 15px; }
            pre { margin: 0; font: 14px/1.7 Consolas,Monaco,monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
            .toast { position: fixed; left: 50%; top: 24px; transform: translateX(-50%); max-width: 85vw;
                padding: 10px 18px; border-radius: 7px; background: #24476a; color: #fff;
                font: 14px/1.6 Arial,"Microsoft YaHei",sans-serif; white-space: pre-wrap; box-shadow: 0 4px 20px #0003; }
            .toast.error { background: #a32f35; color: #fff; }
            @media (max-width: 600px) { .overlay { padding: 8px; } .body { padding: 12px; } th,td { padding: 7px; } }
        `;
        uiRoot.appendChild(style);
        document.body.appendChild(host);
        return uiRoot;
    }

    function notify(message, isError = false) {
        const root = ensureUi();
        const previous = root.querySelector(".toast");
        if (previous) previous.remove();
        const toast = element("div", `toast${isError ? " error" : ""}`, message);
        toast.setAttribute("role", isError ? "alert" : "status");
        root.appendChild(toast);
        setTimeout(() => toast.remove(), 5000);
    }

    function createDialog(title, size = "") {
        const root = ensureUi();
        const previousFocus = root.activeElement || document.activeElement;
        const overlay = element("div", "overlay");
        const panel = element("section", `modal ${size}`);
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
        panel.setAttribute("aria-label", title);
        const header = element("div", "header");
        const heading = element("h2", "title", title);
        const closeButton = element("button", "close", "×");
        closeButton.setAttribute("aria-label", "关闭");
        const body = element("div", "body");
        const footer = element("div", "footer");
        header.append(heading, closeButton);
        panel.append(header, body);
        overlay.appendChild(panel);
        const dialog = {
            panel, body, footer, heading, closed: false,
            onClose: new Set(),
            close() {
                if (this.closed) return;
                this.closed = true;
                this.onClose.forEach(callback => callback());
                const index = dialogs.indexOf(this);
                if (index >= 0) dialogs.splice(index, 1);
                overlay.remove();
                if (previousFocus && previousFocus.isConnected) previousFocus.focus();
            },
            setTitle(value) {
                heading.textContent = value;
                panel.setAttribute("aria-label", value);
            },
            addFooter(...nodes) {
                if (!footer.isConnected) panel.appendChild(footer);
                footer.append(...nodes);
            }
        };
        closeButton.addEventListener("click", () => dialog.close());
        dialogs.push(dialog);
        root.appendChild(overlay);
        closeButton.focus();
        return dialog;
    }

    function handleDialogKey(event) {
        const dialog = dialogs[dialogs.length - 1];
        if (!dialog) return;
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopImmediatePropagation();
            dialog.close();
        } else if (event.key === "Tab") {
            const controls = Array.from(dialog.panel.querySelectorAll("button, input, a[href], textarea, select"))
                .filter(node => !node.disabled && !node.hidden && node.type !== "file");
            if (!controls.length) return;
            const current = uiRoot.activeElement;
            const index = controls.indexOf(current);
            if (index < 0 || (!event.shiftKey && index === controls.length - 1) || (event.shiftKey && index === 0)) {
                event.preventDefault();
                (event.shiftKey ? controls[controls.length - 1] : controls[0]).focus();
            }
        }
    }

    function refreshSettings() {
        if (!settingsUi || settingsUi.dialog.closed) return;
        const { checkbox, importButton, status } = settingsUi;
        checkbox.checked = library.enabled;
        checkbox.disabled = library.importing;
        importButton.disabled = library.importing;
        importButton.textContent = library.importing ? "正在导入…" : "导入入库 TXT";
        status.className = `status${library.error ? " error" : ""}`;
        if (library.importing) status.textContent = "正在读取和核对TXT，完成后才会替换旧清单…";
        else if (library.error) status.textContent = library.error;
        else if (library.snapshot) {
            const snapshot = library.snapshot;
            status.textContent = `上次导入 ${snapshot.linkCount} 条链接，去重后 ${snapshot.codes.length} 个番号。\n导入时间：${new Date(snapshot.importedAt).toLocaleString("zh-CN", { hour12: false })}`;
        } else status.textContent = "尚未导入入库清单，请先选择工具导出的TXT文件。";
    }

    function openSettings() {
        if (settingsUi && !settingsUi.dialog.closed) return;
        const dialog = createDialog("DIY 设置", "small");
        const label = element("label", "row");
        const checkbox = element("input");
        checkbox.type = "checkbox";
        label.append(checkbox, document.createTextNode("启用本地入库标记"));
        const importButton = element("button", "primary", "导入入库 TXT");
        const input = element("input");
        input.type = "file";
        input.accept = ".txt,text/plain";
        input.hidden = true;
        const status = element("div", "status");
        status.setAttribute("role", "status");
        const hint = element("p", "hint", "请在项目工具中选择“导出全部 → TXT 链接列表”。\n新清单完整覆盖旧清单，本浏览器各支持网站共用。\n文件需要使用UTF-8编码，最大32MB，最多100000条链接。");
        dialog.body.append(label, importButton, input, status, hint);
        settingsUi = { dialog, checkbox, importButton, status };
        dialog.onClose.add(() => { settingsUi = null; });
        checkbox.addEventListener("change", async () => {
            checkbox.disabled = true;
            try {
                await library.setEnabled(checkbox.checked);
            } catch (error) {
                notify(`保存开关失败：${error.message}`, true);
            } finally {
                refreshSettings();
            }
        });
        importButton.addEventListener("click", () => input.click());
        input.addEventListener("change", async () => {
            const file = input.files[0];
            input.value = "";
            if (!file) return;
            try {
                const imported = await library.importFile(file, () => window.confirm(
                    "这个TXT没有任何ED2K链接。继续导入将清空本地入库清单，并移除入库标记，是否继续？"));
                if (imported) notify(`入库清单已覆盖：${library.snapshot.linkCount}条链接，${library.codes.size}个不同番号。`);
            } catch (error) {
                notify(`入库清单导入失败：${error.message}`, true);
            }
        });
        refreshSettings();
    }

    function formatSize(size) {
        if (!Number.isFinite(size)) return "—";
        if (size < 1024) return `${size} B`;
        if (size < 1048576) return `${(size / 1024).toFixed(1)} KB`;
        return `${(size / 1048576).toFixed(1)} MB`;
    }

    function subtitleFilename(code, ext) {
        return `${code.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")}.${ext.replace(/[^a-z0-9]/gi, "") || "txt"}`;
    }

    function downloadText(text, filename) {
        const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = element("a");
        link.href = url;
        link.download = filename;
        ensureUi().appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    async function previewSubtitle(code, item, isClosed) {
        if (item.ext !== "ass" && item.ext !== "srt") throw new Error("仅支持预览ASS和SRT字幕文件");
        const { text } = await subtitles.getSubtitle(item.url, item.ext);
        if (isClosed()) return;
        const filename = subtitleFilename(code, item.ext);
        const dialog = createDialog(`${item.ext.toUpperCase()}字幕预览 - ${filename}`, "preview");
        const lines = text.split(/\r\n|\n|\r/);
        const width = String(lines.length).length;
        // 字幕按纯文本展示，保留标签和特殊字符的原始内容。
        const content = element("pre", "", lines.map((line, index) => `${String(index + 1).padStart(width, " ")}. ${line}`).join("\n"));
        dialog.body.appendChild(content);
        const download = element("button", "primary", "下载");
        const close = element("button", "", "关闭");
        download.addEventListener("click", () => downloadText(text, filename));
        close.addEventListener("click", () => dialog.close());
        dialog.addFooter(download, close);
        subtitles.markViewed(`${code}\n${item.url}`);
    }

    async function openSubtitles(code) {
        if (!code) return;
        const dialog = createDialog(`迅雷字幕（DIY）- ${code}`);
        const status = element("div", "status", "正在查询迅雷字幕…");
        dialog.body.appendChild(status);
        let previewButtons = [];
        const refreshViewed = () => {
            for (const { button, key } of previewButtons) {
                const viewed = subtitles.wasViewed(key);
                button.classList.toggle("viewed", viewed);
                button.textContent = viewed ? "已预览" : "预览";
            }
        };
        dialog.onClose.add(() => {
            subtitles.listeners.delete(refreshViewed);
            previewButtons = [];
        });
        try {
            const items = await subtitles.search(code);
            if (dialog.closed) return;
            if (!items.length) {
                status.textContent = "迅雷中找不到相关字幕！";
                return;
            }
            status.textContent = `正在检查字幕，已完成0/${items.length}`;
            const data = await subtitles.prepare(items, (completed, total) => {
                if (!dialog.closed) status.textContent = `正在检查字幕，已完成${completed}/${total}`;
            }, () => dialog.closed);
            if (dialog.closed) return;
            const suspectedCount = data.filter(item => item.suspected).length;
            dialog.setTitle(`迅雷字幕（DIY）- ${code}（共${data.length}条，疑似乱码${suspectedCount}条）`);
            if (!data.length) {
                status.textContent = "未找到有效字幕";
                return;
            }
            status.remove();
            const table = element("table");
            const head = element("thead");
            const headings = element("tr");
            const body = element("tbody");
            const sortButtons = new Map();
            let sortField = "";
            let sortDirection = 1;
            const render = () => {
                body.replaceChildren();
                previewButtons = [];
                for (const item of sortSubtitles(data, sortField, sortDirection)) {
                    const row = element("tr");
                    const name = element("td", "name", String(item.name || subtitleFilename(code, item.ext)));
                    if (item.suspected) name.appendChild(element("span", "tag", "疑似乱码"));
                    const type = element("td", "", item.ext.toUpperCase() || "未知");
                    const size = element("td", "", formatSize(item.size));
                    const count = element("td", "", item.count === null ? "—" : String(item.count));
                    const actions = element("td");
                    const operations = element("div", "operations");
                    const preview = element("button", "", "预览");
                    const download = element("button", "download", "下载");
                    previewButtons.push({ button: preview, key: `${code}\n${item.url}` });
                    preview.addEventListener("click", async () => {
                        preview.disabled = true;
                        try {
                            await previewSubtitle(code, item, () => dialog.closed);
                        } catch (error) {
                            if (!dialog.closed) notify(`预览失败：${error.message}`, true);
                        } finally {
                            preview.disabled = false;
                        }
                    });
                    download.addEventListener("click", async () => {
                        download.disabled = true;
                        try {
                            const result = await subtitles.getSubtitle(item.url, item.ext);
                            if (!dialog.closed) downloadText(result.text, subtitleFilename(code, item.ext));
                        } catch (error) {
                            if (!dialog.closed) notify(`下载字幕失败：${error.message}`, true);
                        } finally {
                            download.disabled = false;
                        }
                    });
                    operations.append(preview, download);
                    actions.appendChild(operations);
                    row.append(name, type, size, count, actions);
                    body.appendChild(row);
                }
                refreshViewed();
            };
            for (const [label, field] of [["文件名", ""], ["类型", ""], ["大小", "size"], ["字幕条数", "count"], ["操作", ""]]) {
                const cell = element("th");
                if (field) {
                    const button = element("button", "sort", label);
                    button.title = `按${label}排序`;
                    sortButtons.set(field, { button, label });
                    button.addEventListener("click", () => {
                        sortDirection = sortField === field ? -sortDirection : 1;
                        sortField = field;
                        for (const [key, entry] of sortButtons) {
                            entry.button.textContent = entry.label + (key === sortField ? (sortDirection === 1 ? " ↑" : " ↓") : "");
                        }
                        render();
                    });
                    cell.appendChild(button);
                } else cell.textContent = label;
                headings.appendChild(cell);
            }
            head.appendChild(headings);
            table.append(head, body);
            dialog.body.appendChild(table);
            subtitles.listeners.add(refreshViewed);
            render();
        } catch (error) {
            if (!dialog.closed) {
                status.classList.add("error");
                status.textContent = `字幕列表加载失败：${error.message}。请关闭后重新获取。`;
            }
        }
    }

    function isDetailPage() {
        if (isJavDb) return /^\/v\/[^/]+/.test(location.pathname);
        return isJavBus && !!document.querySelector(".movie .info, #mag-submit-show");
    }

    function looksLikeCode(value) {
        return /^(?=.*\d)[a-z0-9]+(?:[-_.][a-z0-9]+)*$/i.test(value);
    }

    function getDetailCode() {
        if (!isDetailPage()) return "";
        if (isJavDb) {
            const copy = document.querySelector('a[title="複製番號"], a[title="复制番号"], .video-detail [data-clipboard-text]');
            return copy ? String(copy.getAttribute("data-clipboard-text") || "").trim() : "";
        }
        const info = document.querySelector(".movie .info");
        if (info) {
            for (const row of info.querySelectorAll("p")) {
                const label = row.querySelector(".header");
                if (label && /識別碼|识别码|番號|番号/.test(label.textContent)) {
                    const value = row.textContent.replace(label.textContent, "").trim();
                    if (looksLikeCode(value)) return value;
                }
            }
        }
        const code = location.pathname.split("/").filter(Boolean).pop() || "";
        const value = code.replace(/_\d{4}-\d{2}-\d{2}$/, "");
        return looksLikeCode(value) ? value : "";
    }

    function getCardCode(card) {
        if (card.querySelector(".avatar-box")) return "";
        const title = card.querySelector(".video-title strong");
        if (title) {
            let code = title.textContent.trim();
            const meta = card.querySelector(".meta");
            const date = meta && meta.textContent.match(/\d{2}(\d{2})-(\d{2})-(\d{2})/);
            if (/^[a-zA-Z\s]+$/.test(code) && date) {
                code = `${code.replace(/\s+/g, "")}.${date[1]}.${date[2]}.${date[3]}`;
            }
            return normalizeCarNum(code);
        }
        const dates = Array.from(card.querySelectorAll("date"), node => node.textContent.trim());
        const code = dates.find(value => value && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(value));
        if (code) return normalizeCarNum(code);
        const movieLink = card.querySelector("a.movie-box[href]");
        if (movieLink) {
            try {
                const value = new URL(movieLink.getAttribute("href"), location.href).pathname.split("/").filter(Boolean).pop() || "";
                if (looksLikeCode(value)) return normalizeCarNum(value);
            } catch {
                // 无法识别的卡片跳过，避免给演员等非影片卡片加标记。
            }
        }
        return "";
    }

    function setClass(node, name, enabled) {
        if (node.classList.contains(name) !== enabled) node.classList.toggle(name, enabled);
    }

    function renderLibraryMarks() {
        const enabled = library.enabled && !library.error && !isDetailPage();
        for (const card of document.querySelectorAll(`${CARD_SELECTOR}, .${PREFIX}-in-library`)) {
            let tag = Array.from(card.children).find(node => node.getAttribute("data-jav-diy") === "入库角标");
            const code = enabled && card.matches(CARD_SELECTOR) ? getCardCode(card) : "";
            const found = !!code && library.codes.has(code);
            setClass(card, `${PREFIX}-in-library`, found);
            if (!found) {
                if (tag) tag.remove();
                setClass(card, `${PREFIX}-position`, false);
                continue;
            }
            // 原页面已使用绝对定位时保持其布局，仅给静态卡片补定位参照。
            if (getComputedStyle(card).position === "static") setClass(card, `${PREFIX}-position`, true);
            if (!tag) {
                tag = element("span", `${PREFIX}-badge`, "已入库");
                tag.dataset.javDiy = "入库角标";
                card.appendChild(tag);
            }
            if (tag.dataset.code !== code) tag.dataset.code = code;
            const hidden = card.getAttribute("data-hide") === "yes" || card.hidden;
            if (tag.hidden !== hidden) tag.hidden = hidden;
            const status = card.querySelector(".status-tag");
            const top = status && status.offsetLeft < 80 ? Math.max(5, status.offsetTop) + (status.offsetHeight || 24) + 4 : 5;
            if (tag.style.top !== `${top}px`) tag.style.top = `${top}px`;
        }
    }

    function pageButton(text) {
        const button = element("button", `${PREFIX}-button`, text);
        button.dataset.javDiy = "按钮";
        return button;
    }

    function installDetailButtons() {
        const code = getDetailCode();
        let toolbar = document.querySelector(`[data-jav-diy="详情入口"]`);
        if (!code) {
            if (toolbar) toolbar.remove();
            return;
        }
        // 原按钮后加载时也重新定位，排除弹窗和隐藏区域中的同名按钮。
        const originalButton = Array.from(document.querySelectorAll('[id="xunLeiSubtitleBtn"]')).find(button => {
            if (button.closest(".layui-layer, .movie-detail-layer")) return false;
            for (let parent = button; parent; parent = parent.parentElement) {
                const style = getComputedStyle(parent);
                if (parent.hidden || style.display === "none" || style.visibility === "hidden") return false;
            }
            return true;
        });
        // 分别查询才能表达优先级，避免先选中包含整页内容的详情大容器。
        const anchor = originalButton || (isJavDb ?
            document.querySelector(".video-detail .panel") ||
            document.querySelector(".video-detail .movie-panel-info") ||
            document.querySelector(".video-detail .tabs") ||
            document.querySelector(".video-detail") :
            document.querySelector("#mag-submit-show") || document.querySelector(".movie .info"));
        if (!anchor) return;
        if (!toolbar) {
            toolbar = element("div", `${PREFIX}-toolbar`);
            toolbar.dataset.javDiy = "详情入口";
            const subtitleButton = pageButton("字幕（迅雷）（DIY）");
            subtitleButton.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                openSubtitles(toolbar.dataset.code);
            });
            toolbar.append(subtitleButton);
        }
        if (toolbar.dataset.code !== code) toolbar.dataset.code = code;
        setClass(toolbar, `${PREFIX}-toolbar-inline`, !!originalButton);
        if (!originalButton && anchor.matches(".video-detail")) {
            if (anchor.firstElementChild !== toolbar) anchor.prepend(toolbar);
        } else if (!originalButton && anchor.id === "mag-submit-show") {
            if (anchor.previousElementSibling !== toolbar) anchor.before(toolbar);
        } else if (anchor.nextElementSibling !== toolbar) {
            anchor.after(toolbar);
        }
    }

    function installOptionalDialogButtons() {
        // 仅从已有弹窗的页面结构取得番号；弹窗不存在时无需原脚本参与。
        for (const container of document.querySelectorAll(".movie-detail-layer .movie-detail-container")) {
            const layer = container.closest(".layui-layer");
            const title = layer && layer.querySelector(".layui-layer-title");
            const code = title ? title.textContent.trim() : "";
            const originalButton = container.querySelector('[id="xunLeiSubtitleBtn"]');
            let button = container.querySelector(`[data-jav-diy="弹窗字幕入口"]`);
            if (!looksLikeCode(code) || !originalButton) {
                if (button) button.remove();
                continue;
            }
            if (!button) {
                button = pageButton("字幕（迅雷）（DIY）");
                button.dataset.javDiy = "弹窗字幕入口";
                button.addEventListener("click", event => {
                    event.preventDefault();
                    event.stopPropagation();
                    openSubtitles(button.dataset.code);
                });
                originalButton.after(button);
            }
            if (button.dataset.code !== code) button.dataset.code = code;
        }
    }

    function createCopyButton(link, context = null) {
        const button = pageButton("复制");
        button.classList.add(`${PREFIX}-copy`);
        button.dataset.javDiyLink = link;
        button.title = "复制完整ED2K链接";
        const review = context && context.closest(REVIEW_SELECTOR);
        const downloads = review ? Array.from(review.querySelectorAll(".down-115")) : [];
        const reference = downloads.find(node => node.getAttribute("data-magnet") === link) || downloads[0];
        if (reference) {
            // 只调整自己的按钮，沿用同一评论中下载按钮的实际字号、尺寸和配色。
            const style = getComputedStyle(reference);
            for (const property of ["fontSize", "fontFamily", "fontWeight", "lineHeight", "height",
                "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderWidth", "borderStyle",
                "borderColor", "borderRadius", "backgroundColor", "backgroundImage", "color", "boxSizing", "verticalAlign"]) {
                if (style[property]) button.style[property] = style[property];
            }
        }
        let resetTimer;
        button.addEventListener("click", async event => {
            event.preventDefault();
            event.stopPropagation();
            try {
                if (typeof GM_setClipboard === "function") await GM_setClipboard(link, "text");
                else await navigator.clipboard.writeText(link);
                button.textContent = "已复制";
                clearTimeout(resetTimer);
                resetTimer = setTimeout(() => { button.textContent = "复制"; }, 2000);
            } catch (error) {
                notify(`复制失败，请重试或手动复制链接：${error.message}`, true);
            }
        });
        return button;
    }

    function addCommentCopyButton(anchor, link) {
        const existing = anchor.nextElementSibling;
        if (existing && existing.classList.contains(`${PREFIX}-copy`)) {
            if (existing.dataset.javDiyLink === link) return;
            existing.remove();
        }
        anchor.after(createCopyButton(link, anchor));
    }

    function enhanceComments() {
        const roots = Array.from(document.querySelectorAll(REVIEW_SELECTOR));
        const topRoots = roots.filter(root => !roots.some(other => other !== root && other.contains(root)));
        const linkPattern = /ed2k:\/\/\|file\|[^|\r\n]+\|\d+\|[a-f0-9]{32}\|(?:[a-z][a-z0-9]*=[^|\r\n]*\|)*\//gi;
        for (const root of topRoots) {
            for (const link of root.querySelectorAll("a[href]")) {
                const href = link.getAttribute("href") || "";
                if (!/^ed2k:\/\//i.test(href) || link.closest("[data-jav-diy]")) continue;
                addCommentCopyButton(link, href);
            }
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            const nodes = [];
            while (walker.nextNode()) {
                const node = walker.currentNode;
                if (node.parentElement && !node.parentElement.closest(
                    '[data-jav-diy], a, button, textarea, input, script, style, [contenteditable="true"]') &&
                    /ed2k:\/\//i.test(node.nodeValue || "")) nodes.push(node);
            }
            for (const node of nodes) {
                const text = node.nodeValue;
                const matches = Array.from(text.matchAll(linkPattern));
                if (!matches.length) continue;
                let highlight = node.parentElement;
                if (matches.length === 1 && highlight.matches("span") && !highlight.matches(REVIEW_SELECTOR) &&
                    highlight.textContent.trim() === matches[0][0]) {
                    // 原作者已单独高亮的链接保持原样，复制按钮放在整块高亮容器外。
                    while (highlight.parentElement && highlight.parentElement.matches("span") &&
                        !highlight.parentElement.matches(REVIEW_SELECTOR) &&
                        highlight.parentElement.textContent.trim() === matches[0][0]) {
                        highlight = highlight.parentElement;
                    }
                    addCommentCopyButton(highlight, matches[0][0]);
                    continue;
                }
                const fragment = document.createDocumentFragment();
                let offset = 0;
                for (const match of matches) {
                    fragment.appendChild(document.createTextNode(text.slice(offset, match.index)));
                    const wrapper = element("span");
                    wrapper.dataset.javDiy = "评论链接";
                    wrapper.appendChild(document.createTextNode(match[0]));
                    fragment.append(wrapper, createCopyButton(match[0], node.parentElement));
                    offset = match.index + match[0].length;
                }
                fragment.appendChild(document.createTextNode(text.slice(offset)));
                node.replaceWith(fragment);
            }
        }
    }

    function installPageStyle() {
        const style = element("style");
        style.dataset.javDiy = "页面样式";
        style.textContent = `
            .jav-diy-position { position: relative; }
            .jav-diy-badge { position: absolute; left: 5px; top: 5px; z-index: 11; padding: 1px 7px;
                border-radius: 12px; border: 2px solid #111; box-shadow: 0 1px 4px #0009;
                background: #ffe600; color: #111; font: bold 14px/22px Arial,"Microsoft YaHei",sans-serif;
                white-space: nowrap; pointer-events: none; }
            .jav-diy-badge[hidden] { display: none !important; }
            .jav-diy-in-library:not([data-hide="yes"]):not([hidden]) .cover img,
            .jav-diy-in-library:not([data-hide="yes"]):not([hidden]) .photo-frame img {
                outline: 2px solid #ffe600; outline-offset: -2px; }
            .jav-diy-toolbar { display: flex; flex-wrap: wrap; gap: 10px; margin: 12px 0; }
            .jav-diy-toolbar-inline { display: inline-flex; align-items: center; margin: 0; vertical-align: middle; }
            .jav-diy-toolbar-inline > button.jav-diy-button { margin: 0; }
            button.jav-diy-button { appearance: none; display: inline-block; width: auto; height: auto;
                margin: 3px 4px; padding: 6px 12px; border: 1px solid #2674bb; border-radius: 5px;
                background: #edf5fc; color: #185993; font: 14px/1.6 Arial,"Microsoft YaHei",sans-serif;
                vertical-align: middle; text-align: center; white-space: nowrap; cursor: pointer; }
            button.jav-diy-button:hover { background: #dceefa; }
            button.jav-diy-copy { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box;
                height: 2.5em; padding: calc(.5em - 1px) 1em; margin: 0 5px; border: 1px solid transparent;
                border-radius: 4px; background: #209cee; color: #fff; font-size: 11px; line-height: 1.5; }
            button.jav-diy-copy:hover { background: #168bd2; color: #fff; }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    let scanTimer = null;

    function scanPage() {
        for (const task of [renderLibraryMarks, installDetailButtons, installOptionalDialogButtons, enhanceComments]) {
            try {
                task();
            } catch (error) {
                console.warn("DIY页面处理暂时失败：", error);
            }
        }
    }

    function scheduleScan() {
        if (scanTimer !== null) return;
        scanTimer = setTimeout(() => {
            scanTimer = null;
            scanPage();
        }, 120);
    }

    async function boot() {
        if (!isJavDb && !isJavBus) return;
        installPageStyle();
        if (typeof GM_registerMenuCommand === "function") GM_registerMenuCommand("DIY 设置", openSettings);
        window.addEventListener("keydown", handleDialogKey, true);
        const observer = new MutationObserver(records => {
            if (records.some(record => {
                const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                return target && !target.closest("[data-jav-diy]");
            })) scheduleScan();
        });
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "data-hide", "data-clipboard-text", "href"]
        });
        if (typeof GM_addValueChangeListener === "function") {
            for (const key of [SETTINGS_KEY, LIBRARY_KEY]) {
                GM_addValueChangeListener(key, (name, previous, current, remote) => {
                    if (remote) library.load();
                });
            }
        }
        window.addEventListener("focus", () => library.load());
        window.addEventListener("popstate", scheduleScan);
        window.addEventListener("hashchange", scheduleScan);
        await library.load();
        if (library.error) notify(library.error, true);
        scanPage();
    }

    if (document.body) boot();
    else document.addEventListener("DOMContentLoaded", boot, { once: true });
})();
