// ==UserScript==
// @name         迅雷光鸭秒传脚本
// @namespace    xunlei-guangya-flash
// @version      2.4.37
// @description  三盘内容指纹秒传助手：在迅雷、光鸭、123 云盘之间互传文件，不下载、不上传完整文件。
// @author       yabahubigmonster
// @match        https://pan.xunlei.com/*
// @match        https://*.guangyapan.com/*
// @match        *://*.123pan.com/*
// @match        *://*.123pan.cn/*
// @match        *://*.123865.com/*
// @match        *://*.123684.com/*
// @match        *://*.123912.com/*
// @match        *://*.123635.com/*
// @match        *://123pan.com/*
// @match        *://123pan.cn/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        GM_getTabs
// @grant        window.onurlchange
// @connect      api-pan.xunlei.com
// @connect      api.guangyapan.com
// @connect      *
//   说明：迅雷 CDN 直链的域名按文件随机分配（vod0015-o03-vip-lixian.xunlei.com 之类），
//   无法穷举；Tampermonkey 的 @connect 也不支持 *.xunlei.com 这种通配，所以只能声明 *。
//   脚本只对「直链下载」（gmRange）做域名白名单校验；API 请求（gmRequest/gyPost/h3Fetch）
//   的 URL 是代码里写死的常量（api-pan、api.guangyapan、当前站点 origin），不接受外部输入拼接。
//   详见 README「关于跨域权限」。
// ==/UserScript==

(function () {
  'use strict';

  const LOG_PREFIX = '[迅雷光鸭秒传]';
  const SCRIPT_VERSION = '2.4.37';   // 与 @version 同步，显示在面板标题，便于确认油猴实际加载的版本
  const DEBUG = false;   // true 时把诊断详情打到控制台（含文件名/哈希）；公开使用时保持 false
  const DIAG = false;    // 指纹诊断：把"gcid 从哪来、像不像真 gcid、走了哪条通道"写进面板日志（默认关闭，排查指纹来源时临时打开）
  const QUEUE_KEY = '__CROSS_PAN_FLASH_QUEUE_V1__';
  const GY_HDR_KEY = '__CROSS_PAN_GY_HEADERS__';             // 光鸭请求头覆盖（兜底，持久化）
  const GUANGYA_HOME = 'https://www.guangyapan.com/';

  // ============================================================
  // 配置：服务端接口可能调整；如接口报错，可先核对这里的参数。
  // ============================================================
  // 直链域名白名单：@connect 虽然放开了全部域名，但代码只允许请求这些域
  const MEDIA_HOST_RE = /(^|\.)(xunlei\.com|xunlei\.cn|xlcdn\.com|guangyapan\.com|guangyacdn\.com)$/i;
  function isAllowedMediaHost(u) {
    try { return MEDIA_HOST_RE.test(new URL(u).hostname); } catch { return false; }
  }

  const CONFIG = {
    guangya: {
      apiHost: 'https://api.guangyapan.com',
      // 光鸭秒传接口：两条通道（满血 gcid+cid / 兼容仅 gcid）
      // MD5 分支：res={md5,fileSize} → code 156 直接命中
      // GCID 分支：res={fileSize} → 拿 taskId →
      //   ① 满血通道 /userres/v1/check_can_flash_upload {taskId,gcid,cid}（需 cid）
      //   ② 兼容通道 /nd.bizuserres.s/v1/check_can_flash_upload {taskId,gcid}（仅 gcid，当前对迅雷文件不可用，仅作兜底）
      tokenPath: '/nd.bizuserres.s/v1/get_res_center_token',
      flashFullPath: '/userres/v1/check_can_flash_upload',        // 满血：gcid+cid
      flashPath: '/nd.bizuserres.s/v1/check_can_flash_upload',    // 兼容：仅 gcid
      deleteTaskPath: '/userres/v1/file/delete_upload_task',
      deleteTaskPathAlt: '/nd.bizuserres.s/v1/file/delete_upload_task',
      listPath: '/nd.bizuserres.s/v1/file/get_file_list', // 列目录，用于选目标文件夹
      listRetries: 2,            // 列目录空结果重试次数：秒存刚入库时列表可能还是空的
      listRetryMs: 1200,         // 空结果重试间隔（×序号递增）
      capacity: 2,               // 申请令牌的容量参数；实测 2026-12-19：改 30（官方网页端值）后 Step1 直接回 112 参数错误，故保持 2（公开客户端同值）
      concurrency: 4,
      delayMs: 300,              // 每条之间的基准间隔
    },
    cid: {
      enabled: true,       // 迅雷页读取勾选时自动算 CID（满血秒传的关键）
      blockSize: 20480,    // 每段 20KB
      smallLimit: 61440,   // < 60KB 直接整文件 SHA-1
      delayMs: 0,          // 已由 rate 令牌桶统一节流，这里保留字段仅为兼容旧配置
      segDelayMs: 0,       // 三段 Range 改为并行，不再需要段间等待
      detailDelayMs: 0,    // 已并入 rate 令牌桶
    },
    xunlei: {
      api: 'https://api-pan.xunlei.com/drive/v1/files',
      pageLimit: 100,
      maxPages: 20,
      pageDelayMs: 180,     // 翻页 / 逐个文件夹之间的间隔
      detailDelayMs: 0,     // 已并入 rate 令牌桶（逐文件 sleep 太慢，改为全局限速）
      backoffMs: 800,       // API 失败重试的退避基数（×2 递增 + 抖动）
    },
    // 全局请求节流：所有迅雷详情 / Range 请求统一从这里领票
    // 以前的写法是「每个文件固定 sleep 250~600ms + 全程串行」，200 个文件光等待就 1.3s/个；
    // 现在改为令牌桶限速 + 并发池，吞吐提上来，风控风险靠降档兜。
    rate: {
      rps: 6,             // 每秒最多发几次「迅雷 API」请求（详情等）
      rangeRps: 24,       // 每秒最多发几次「CDN Range」请求：不同域名、抗压更强，单文件要 3 段
      concurrency: 4,     // 同时在跑的任务数
      slowRps: 2,         // 撞到风控后降到的速率
      coolMs: 900,        // 降档后的额外冷却
      recoverAfter: 60,   // 连续成功多少次尝试回升一档
    },
  };

  const XL_HASH_KEYS = [
    'gcid', 'GCID', 'hash', 'sha1', 'sha1_checksum',
    'md5_checksum', 'md5', 'etag', 'cid', 'file_hash', 'fileHash',
  ];
  const GY_FORWARD_HEADERS = new Set([
    'authorization', 'did', 'dt', 'smid', 'x-client-id',
    'x-device-id', 'x-requested-with', 'accept', 'content-type',
  ]);
  const DEFAULT_CLIENT_ID = 'aMe-8VSlkrbQXpUR';

  const SITE = /pan\.xunlei\.com/i.test(location.hostname)
    ? 'xunlei'
    : /guangyapan\.com/i.test(location.hostname)
      ? 'guangya'
      : /(^|\.)(123pan\.(com|cn)|123865\.com|123684\.com|123912\.com|123635\.com)$/i.test(location.hostname)
        ? 'pan123' : 'other';

  const XL = {
    files: [], parentId: '', checked: new Set(), loading: false, busy: '', showAll: false, rowsOpen: false,
    cidRunning: false, cidPaused: false, cidPauseReason: '', abort: false,
    cidCaptchaToken: '', cidCaptchaExpiresAt: 0, cidCaptchaRefreshing: null,
  };
  const XL_PROGRESS_KEY = '__CROSS_PAN_XL_PROGRESS_V1__';
  // 指纹诊断计数器：用来回答"到底有没有真 gcid、hash 是不是被当成 gcid 用了"
  const XL_DIAG = {
    listHash: 0,        // 列表自带 gcid（没请求详情）
    fromDetail: 0,      // 靠详情接口补到 gcid
    srcGcid: 0,         // gcid 来自显式 gcid 字段（可信）
    srcHash: 0,         // gcid 来自 hash 字段（形态像，但需交叉验证）
    srcSha1: 0,         // 来自 sha1 字段（可疑）
    srcNested: 0,       // 深层递归捞到的 40 位哈希（最可疑）
    noGcid: 0,          // 补完仍拿不到
    sizeMismatch: 0,    // 列表与详情 size 不一致
    hashMismatch: 0,    // 列表 hash 与详情 hash 不一致（说明之前那个不是稳定指纹）
    verified: 0,        // 详情 hash 与本地 gcid 一致（可放心碰撞）
  };
  function xlDiagSrc(src) {
    if (src === 'gcid') XL_DIAG.srcGcid++;
    else if (src === 'hash') XL_DIAG.srcHash++;
    else if (src === 'sha1') XL_DIAG.srcSha1++;
    else if (src === 'nested') XL_DIAG.srcNested++;
  }
  function xlDiagLine() {
    const d = XL_DIAG;
    return `gcid 来源：列表 ${d.listHash} / 详情 ${d.fromDetail}（gcid 字段 ${d.srcGcid}、hash 字段 ${d.srcHash}、sha1 ${d.srcSha1}、深层 ${d.srcNested}）`
      + `；拿不到 ${d.noGcid}；与详情不一致 ${d.hashMismatch}；size 不一致 ${d.sizeMismatch}；详情已确认 ${d.verified}`;
  }
  const GY = { capturedHeaders: {}, manualHeaders: {}, parentId: '', targetDirName: '', running: false, stopped: false,
    targetParentId: '', targetChosen: false,   // 用户显式选定的目标目录（优先级最高）
    lastImportTarget: null,
    browseStack: [], browseCurrent: '', browseCurrentName: '全部文件',
    pageList: [], pageListPid: '', pageLists: [] };   // 页面最近一次/本次会话历次 get_file_list 响应（含 md5_checksum）
  // 光鸭读取列表，和下面的秒传导入互不干扰
  const GYR = { items: [], checked: new Set(), busy: '', loading: false, lastError: '', showAll: false, rowsOpen: false };
  let gyMd5Diag = '';   // 最近一次取 MD5 的接口反馈，失败时用于日志排查

  // ============================================================
  // 通用工具
  // ============================================================
  function log(...a) { console.log(LOG_PREFIX, ...a); }
  function warn(...a) { console.warn(LOG_PREFIX, ...a); }
  function parse(t) { try { return JSON.parse(t); } catch { return t; } }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  // 带抖动的等待：固定间隔加入 ±25% 抖动，降低请求节奏的规律性
  function sleepJ(ms) {
    if (!ms) return Promise.resolve();
    return sleep(Math.max(0, Math.round(ms * (0.75 + Math.random() * 0.5))));
  }

  // ============================================================
  // 全局请求节流（令牌桶）与并发池
  // ------------------------------------------------------------
  // 旧写法是「每个文件固定 sleep + 全程串行」，200 个文件的纯等待就 4 分多钟。
  // 现在改为：并发若干 worker，每个请求前统一领票，速率由 rate.rps 控制；
  // 撞到风控（命中限流/验证码）时自动降档，成功够多次再慢慢回升。
  // ============================================================
  const XL_RATE = {
    rps: CONFIG.rate.rps,
    nextAt: 0,        // 下一次允许发请求的时间戳
    coolUntil: 0,     // 降档后的冷却截止
    okStreak: 0,      // 连续成功计数
    slowed: false,    // 是否处于降档状态
  };

  // 领一张票：用「计划时刻」自增保证全局均匀出票，并发 worker 也会自然排队
  async function xlAcquire() {
    const gap = Math.round(1000 / Math.max(1, XL_RATE.rps));
    const now = Date.now();
    const at = Math.max(now, XL_RATE.nextAt, XL_RATE.coolUntil);
    XL_RATE.nextAt = at + Math.round(gap * (0.85 + Math.random() * 0.3));
    const wait = at - now;
    if (wait > 0) await sleep(wait);
  }

  // Range 走 CDN（不是 API 域名），单独一个更宽的桶；不参与降档联动
  const XL_RANGE_RATE = { rps: CONFIG.rate.rangeRps, nextAt: 0 };
  async function xlAcquireRange() {
    const gap = Math.round(1000 / Math.max(1, XL_RANGE_RATE.rps));
    const now = Date.now();
    const at = Math.max(now, XL_RANGE_RATE.nextAt);
    XL_RANGE_RATE.nextAt = at + Math.round(gap * (0.85 + Math.random() * 0.3));
    const wait = at - now;
    if (wait > 0) await sleep(wait);
  }

  function xlRateSlowdown(reason) {
    if (XL_RATE.rps > CONFIG.rate.slowRps) {
      XL_RATE.rps = Math.max(CONFIG.rate.slowRps, Math.round(XL_RATE.rps / 2));
      logLine(`请求节奏降档：${XL_RATE.rps} 次/秒（${reason}）`, 'warnc');
    }
    XL_RATE.coolUntil = Date.now() + CONFIG.rate.coolMs;
    XL_RATE.okStreak = 0;
    XL_RATE.slowed = true;
  }

  function xlRateSuccess() {
    if (!XL_RATE.slowed) return;
    if (++XL_RATE.okStreak < CONFIG.rate.recoverAfter) return;
    XL_RATE.okStreak = 0;
    XL_RATE.rps = Math.min(CONFIG.rate.rps, XL_RATE.rps + 1);
    if (XL_RATE.rps >= CONFIG.rate.rps) XL_RATE.slowed = false;
  }

  // 并发池：worker 自己负责捕获错误，池只调度（抛错会中断整池，所以必须 catch）
  async function xlPool(indices, worker, concurrency) {
    let cursor = 0;
    const lanes = Math.max(1, Math.min(concurrency | 0 || 1, indices.length));
    const runners = [];
    for (let k = 0; k < lanes; k++) {
      runners.push((async () => {
        while (cursor < indices.length) {
          const i = indices[cursor++];
          await worker(i);
        }
      })());
    }
    await Promise.all(runners);
  }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(2) + ' ' + u[i];
  }

  // ============================================================
  // SHA-1（纯 JS，避免 userscript 沙箱里 crypto.subtle 不可用）
  // ============================================================
  function sha1Hex(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const len = data.length;
    const bitLen = len * 8;
    // padding: 0x80 + zeros + 8-byte big-endian length
    const withOne = len + 1;
    const padLen = ((withOne + 8 + 63) & ~63) || 64;
    const buf = new Uint8Array(padLen);
    buf.set(data, 0);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000));
    dv.setUint32(padLen - 4, bitLen >>> 0);

    let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
    const w = new Uint32Array(80);
    const rol = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;

    for (let off = 0; off < padLen; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let a = h0, b = h1, c = h2, d = h3, e = h4;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
        else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        const t = (rol(a, 5) + (f >>> 0) + e + k + w[i]) >>> 0;
        e = d; d = c; c = rol(b, 30); b = a; a = t;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0;
      h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
    }
    return [h0, h1, h2, h3, h4].map(x => x.toString(16).padStart(8, '0')).join('');
  }
  const EMPTY_SHA1 = 'DA39A3EE5E6B4B0D3255BFEF95601890AFD80709';

  function storeGet(k, d) {
    try { return typeof GM_getValue === 'function' ? GM_getValue(k, d) : d; }
    catch { return d; }
  }
  function storeSet(k, v) {
    try { if (typeof GM_setValue === 'function') GM_setValue(k, v); } catch {}
  }
  function normalizeHeaders(h) {
    const out = {};
    if (!h) return out;
    const put = (k, v) => { out[String(k).toLowerCase()] = String(v); };
    if (h instanceof Headers) h.forEach((v, k) => put(k, v));
    else if (Array.isArray(h)) h.forEach(([k, v]) => put(k, v));
    else if (typeof h === 'object') Object.entries(h).forEach(([k, v]) => put(k, v));
    return out;
  }
  function findFirst(node, keys, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (Array.isArray(node)) {
      for (const x of node) { const v = findFirst(x, keys, depth + 1); if (v != null) return v; }
      return null;
    }
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(node, k) && node[k] != null) return node[k];
    }
    for (const v of Object.values(node)) {
      const found = findFirst(v, keys, depth + 1);
      if (found != null) return found;
    }
    return null;
  }
  function getCode(p) { const c = findFirst(p, ['code', 'errCode', 'errno']); return c == null ? null : Number(c); }
  function getMsg(p, f = '') { return String(findFirst(p, ['msg', 'message', 'errorMsg']) || f); }
  function isSuccess(p, r) {
    if (r && (r.status < 200 || r.status >= 300)) return false;
    const c = getCode(p);
    return c === 0 || c == null;
  }

  // ============================================================
  // 跨页队列
  // ============================================================
  function loadQueue() {
    let q = storeGet(QUEUE_KEY, null);
    // 兼容：某些脚本管理器把对象序列化成字符串存，直接 Array.isArray 会误判为空 → 队列"消失"
    if (typeof q === 'string') {
      try { q = JSON.parse(q); } catch { q = null; }
    }
    if (!Array.isArray(q)) return [];
    // 归一化（兼容旧版本条目，补齐字段、丢掉坏数据）
    return q
      .filter(x => x && (x.name || x.fileName))
      .map(x => ({
        name: String(x.name || x.fileName || ''),
        path: String(x.path || x.name || x.fileName || ''),
        size: Number(x.size || x.fileSize) || 0,
        md5: String(x.md5 || ''),
        gcid: String(x.gcid || ''),
        cid: String(x.cid || ''),
        gcidSrc: String(x.gcidSrc || ''),   // 诊断用：gcid 来自哪个字段（不入导出 JSON）
        source: String(x.source || ''),
        addedAt: String(x.addedAt || ''),
      }));
  }
  function saveQueue(items) { storeSet(QUEUE_KEY, items); }
  // 打开光鸭首页（只在用户明确点「打开光鸭页」时调用，绝不自动跳转）
  // 已有光鸭标签页就不再开新的：GM_getTabs 拿不到结果时用 600ms 兜底
  function openGuangyaTab(onStatus) {
    const status = typeof onStatus === 'function' ? onStatus : () => {};
    let done = false;
    const finish = (msg) => {
      if (done) return;
      done = true;
      status(msg);
    };
    const doOpen = () => {
      if (done) return;
      try {
        if (typeof GM_openInTab === 'function') {
          GM_openInTab(GUANGYA_HOME, { active: true, insert: true, setParent: true });
          finish('已打开光鸭页');
          return;
        }
      } catch { /* 落到 window.open */ }
      try {
        const w = window.open(GUANGYA_HOME, '_blank', 'noopener');
        finish(w ? '已打开光鸭页' : '浏览器拦了新标签页，请手动打开 guangyapan.com');
      } catch { finish('打开光鸭页失败，请手动打开 guangyapan.com'); }
    };
    try {
      if (typeof GM_getTabs === 'function') {
        setTimeout(doOpen, 600);   // 兜底：GM_getTabs 不回调也不会卡住
        GM_getTabs((tabs) => {
          let exists = false;
          try {
            exists = Object.values(tabs || {}).some(t => /guangyapan\.com/i.test(String(t && t.url || '')));
          } catch { exists = false; }
          if (exists) finish('光鸭页已存在，切到那个标签页即可（队列会自动同步）');
          else doOpen();
        });
        return;
      }
    } catch { /* 落到 doOpen */ }
    doOpen();
  }
  // 跨标签页监听队列变化（GM 存储变更）；不可用时退化为窗口聚焦刷新
  function watchQueue(cb) {
    try {
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(QUEUE_KEY, () => { try { cb(); } catch {} });
      }
    } catch {}
    try {
      window.addEventListener('focus', () => { try { cb(); } catch {} });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { try { cb(); } catch {} }
      });
    } catch {}
  }
  function downloadJsonFile(filename, text) {
    try {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { try { URL.revokeObjectURL(url); a.remove(); } catch {} }, 1500);
      return true;
    } catch (e) { warn('导出 JSON 失败', e.message); return false; }
  }
  function buildJsonFilename(prefix, count) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    return `${prefix}_${ts}_${count}条.json`;
  }
  // 便携 JSON：外层与第三方通用秒传工具同构，条目同时保留本家指纹。
  // 对方只读 files[].path / size / etag，多出来的 gcid、cid 会被忽略；
  // commonPath 必须留空——通用工具会把它拼到 path 前面，填了就变成 分类/分类/文件。
  function portableJson(files, extra) {
    const rows = (files || []).filter(x => x && (x.path || x.name));
    const totalSize = rows.reduce((a, b) => a + (Number(b.size) || 0), 0);
    const sizeText = totalSize >= 1073741824
      ? (totalSize / 1073741824).toFixed(2) + ' GB'
      : (totalSize / 1048576).toFixed(2) + ' MB';
    const out = {
      scriptVersion: '3.0.3',           // 与对方同构的自报版本，仅作元信息
      exportVersion: '1.0',
      usesBase62EtagsInExport: false,   // 本脚本的 etag 是标准 hex MD5，不是 Base62
      commonPath: '',                   // 关键：留空，路径全写在 files[].path
      totalFilesCount: rows.length,
      totalSize,
      formattedTotalSize: sizeText,
      files: rows.map((x) => {
        const md5 = String(x.md5 || x.etag || '');
        const path = String(x.path || x.name || '');
        const row = { path, size: Number(x.size) || 0, etag: md5 };
        if (x.name) row.name = String(x.name);     // 本家导入按 path 末段取名，这里留原值兜底
        if (md5) row.md5 = md5;                    // 本家字段，对方忽略
        if (x.gcid) row.gcid = String(x.gcid);     // 迅雷指纹，对方忽略
        if (x.cid) row.cid = String(x.cid);        // 光鸭指纹，对方忽略
        return row;
      }),
      exporter: 'xunlei-guangya-flash',
      generatedAt: new Date().toISOString(),
    };
    if (extra && typeof extra === 'object') Object.assign(out, extra);
    return out;
  }

  // 123 秒传链接文本：123FSLinkV1/V2$、123FLCPV1/V2$（带公共路径，用 % 分隔）
  // 只认 32 位 hex 指纹；V2 是 Base62，本脚本不解码，交给调用方提示
  function parseFsLinkText(text) {
    let s = String(text || '').trim();
    const heads = [
      ['123FLCPV2$', true], ['123FLCPV1$', true],
      ['123FSLinkV2$', false], ['123FSLinkV1$', false],
    ];
    const head = heads.find(h => s.startsWith(h[0]));
    if (!head) return null;
    const hasCommon = head[1];
    s = s.slice(head[0].length);
    let common = '';
    if (hasCommon) {
      const i = s.indexOf('%');
      if (i > -1) { common = s.slice(0, i).replace(/^\/+|\/+$/g, ''); s = s.slice(i + 1); }
    }
    const rows = [];
    for (const seg of s.split('$')) {
      if (!seg) continue;
      const parts = seg.split('#');
      if (parts.length < 3) continue;
      const etag = parts[0];
      if (!/^[0-9a-fA-F]{32}$/.test(etag)) continue;   // Base62 等非 hex 一律跳过
      const rel = parts.slice(2).join('#').replace(/^\/+/, '');
      if (!rel) continue;
      const path = common && !rel.startsWith(common + '/') ? common + '/' + rel : rel;
      rows.push({
        name: path.split('/').pop(),
        path,
        size: Number(parts[1]) || 0,
        md5: etag.toLowerCase(),
      });
    }
    return rows;
  }
  function toQueueItem(f, source = SITE) {
    // 注意：files.map(toQueueItem) 会把 index 当第二参传进来，这里只接受字符串来源
    const src = typeof source === 'string' ? source : ((f && f.source) || SITE);
    return {
      name: String(f.name || ''),
      path: String(f.path || f.name || ''),
      size: Number(f.size) || 0,
      md5: String(f.md5 || ''),
      gcid: String(f.gcid || ''),
      cid: String(f.cid || ''),
      source: String(src || ''),
      addedAt: new Date().toISOString(),
    };
  }
  // 队列去重/清理统一按“相对路径 + 大小”：同名同大小但不同目录的文件不能互相吞掉。
  function queueKey(x) {
    return String((x && (x.path || x.name)) || '') + '|' + (Number(x && x.size) || 0);
  }
  // 读队列时排除本面板自己存入的条目：123→123、光鸭→光鸭 都会在同一个云盘里造重复文件。
  function queueFilterFor(panel, q, needMd5) {
    return (Array.isArray(q) ? q : []).filter(x => x
      && String(x.source || '') !== String(panel || '')
      && (!needMd5 || /^[a-f0-9]{32}$/i.test(String(x.md5 || '').trim())));
  }
  // 光鸭批次跑完后队列保留哪些（2.4.36 起：失败条目留队列，方便直接补跑）：
  //   正常跑完 → 只留本批失败的；中途停止 → 本批失败的 + 不在本批的都留。
  function gyQueueKeep(stillQ, items, failKeys, stopped) {
    const batchKey = new Set((items || []).map(queueKey));
    return (Array.isArray(stillQ) ? stillQ : []).filter(q => {
      const k = queueKey(q);
      if (failKeys && failKeys.has(k)) return true;
      return !!stopped && !batchKey.has(k);
    });
  }

  // ============================================================
  // 迅雷 captcha/init：验证码失效时自动换新 token，不再要求用户刷新页面
  // ============================================================
  const XL_WEB_CLIENT_ID = 'Xqp0kJBXWhwaTpB6';
  const XL_WEB_CAPTCHA_VERSION = '1.93.10';   // 必须与 captcha_sign 用的版本一致
  const XL_WEB_CAPTCHA_HOST = 'pan.xunlei.com';
  const XL_CID_CAPTCHA_ACTION = 'GET:/drive/v1/files';
  const XL_WEB_CAPTCHA_SALTS = [
    'DVM8BRQfJWDsIE0JbH5GCUM0z0jU1yGymBTj4Eyloazv1F+w0G7ig',
    'T',
    'a1fUxfjOO1/dW++DpGupRgw9P93L',
    'aktKbp+/lQc3MvlMHIupt65LjAgJOL6ttMFvTKK+7+WKubSf9rT',
    'SB/ne9FQUnQmWz4Wuv9KqKfGOBOCUubpHpECxOHfD4hNoMclYA2Yq',
    'sOZFBQ8IMFy3OFjAIf/eA65iqFvS9TIKzLyrhiT6',
    'ZhJdLgL7MGh2GanboB0yk',
    'Osf',
    'v',
  ];
  // 纯 JS MD5，只给迅雷网页 captcha_sign 用；不要拿去算文件指纹
  const XL_MD5_K = (() => {
    const a = [];
    for (let i = 0; i < 64; i++) a.push(Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
    return a;
  })();
  function xlMd5Hex(input) {
    const data = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
    const len = data.length;
    const bitLen = len * 8;
    const padLen = ((len + 1 + 8 + 63) & ~63) || 64;
    const buf = new Uint8Array(padLen);
    buf.set(data, 0);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLen >>> 0, true);
    dv.setUint32(padLen - 4, Math.floor(bitLen / 0x100000000), true);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
    const rol = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;
    const m = new Uint32Array(16);
    for (let off = 0; off < padLen; off += 64) {
      for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
        else { F = C ^ (B | ~D); g = (7 * i) & 15; }
        F = (F + A + XL_MD5_K[i] + m[g]) >>> 0;
        A = D; D = C; C = B;
        B = (B + rol(F, S[(i >> 4) * 4 + (i & 3)])) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return [a0, b0, c0, d0].map(x => {
      let s = '';
      for (let i = 0; i < 4; i++) s += ((x >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
      return s;
    }).join('');
  }
  function xlCaptchaSign(deviceId, timestampMs, clientId, clientVersion) {
    const cid = String(clientId || XL_WEB_CLIENT_ID);
    const ver = String(clientVersion || XL_WEB_CAPTCHA_VERSION);
    let h = cid + ver + XL_WEB_CAPTCHA_HOST + deviceId + timestampMs;
    for (const salt of XL_WEB_CAPTCHA_SALTS) h = xlMd5Hex(h + salt);
    return '1.' + h;
  }
  function xlDeviceId() {
    let raw = '';
    try { raw += localStorage.getItem('deviceid') || ''; } catch {}
    try { raw += ';' + document.cookie; } catch {}
    const m = raw.match(/[a-f0-9]{32}/i);
    return m ? m[0].toLowerCase() : '';
  }
  function xlJwtSub(token) {
    try {
      const p = String(token || '').split('.')[1];
      if (!p) return '';
      const s = atob(p.replace(/-/g, '+').replace(/_/g, '/'));
      const j = JSON.parse(s);
      return String(j.sub || j.user_id || j.userId || '');
    } catch { return ''; }
  }
  function xlXunleiCreds() {
    let creds = null, credsKey = '';
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith('credentials')) continue;
        let v = parse(localStorage.getItem(k) || '');
        if (typeof v === 'string') v = parse(v);
        if (v && typeof v === 'object' && (v.access_token || v.accessToken)) { creds = v; credsKey = k; break; }
      }
    } catch {}
    if (!creds) throw new Error('未读到迅雷登录凭证，请先登录 pan.xunlei.com');
    const keyClient = String(credsKey || '').replace(/^credentials_/, '').split('@')[0];
    const access = String(creds.access_token || creds.accessToken || '');
    return {
      creds, credsKey,
      accessToken: access,
      clientId: String(creds.client_id || creds.clientId || keyClient || XL_WEB_CLIENT_ID),
      userId: String(creds.user_id || creds.userId || creds.sub || xlJwtSub(access) || localStorage.getItem('user_id') || ''),
    };
  }
  // 用当前登录态向迅雷换一张新的 captcha token。
  // 这张 token 只保存在内存里，不回写页面 localStorage（不同 action 的 token 不能混用）。
  async function xlRefreshCaptchaToken(action) {
    const s = xlXunleiCreds();
    const deviceId = xlDeviceId();
    if (!deviceId) throw new Error('未读到迅雷 deviceid，请刷新 pan.xunlei.com 后重试');
    const clientId = s.clientId || XL_WEB_CLIENT_ID;
    const clientVersion = XL_WEB_CAPTCHA_VERSION;
    const timestamp = String(Date.now());
    const body = {
      action: String(action || XL_CID_CAPTCHA_ACTION),
      captcha_token: '',
      client_id: clientId,
      device_id: deviceId,
      meta: {
        client_version: clientVersion,
        package_name: XL_WEB_CAPTCHA_HOST,
        user_id: s.userId,
        timestamp,
        captcha_sign: xlCaptchaSign(deviceId, timestamp, clientId, clientVersion),
      },
      redirect_uri: 'xlaccsdk01://xunlei.com/callback?state=harbor',
    };
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json;charset=UTF-8',
      'X-Client-Id': clientId,
      'X-Device-Id': deviceId,
      'X-Client-Version': clientVersion,
    };
    const r = await gmRequest('POST', 'https://xluser-ssl.xunlei.com/v1/shield/captcha/init', headers, body, { retries: 0 });
    const p = r.payload || {};
    const token = String(findFirst(p, ['captcha_token', 'captchaToken', 'token']) || '');
    if (!r.ok || !token) {
      const verify = String(findFirst(p, ['url', 'verify_url']) || '');
      throw new Error(`自动续验证码失败：HTTP ${r.status}${verify ? '，需要人工验证：' + verify : ''}${getMsg(p) ? '，' + getMsg(p) : ''}`);
    }
    const ttl = Math.max(30, Number(findFirst(p, ['expires_in', 'expiresIn']) || 300));
    XL.cidCaptchaToken = token;
    XL.cidCaptchaExpiresAt = Date.now() + ttl * 1000;
    logLine(`验证码 token 已自动续期（${ttl}s），不需要刷新页面`, 'ok');
    return token;
  }
  async function xlEnsureCidCaptcha(force) {
    if (!force && XL.cidCaptchaToken && XL.cidCaptchaExpiresAt > Date.now() + 5000) return XL.cidCaptchaToken;
    // 单飞：并发 worker 同时缺 token 时只刷新一次，其余等同一个 Promise，避免互相打架
    if (XL.cidCaptchaRefreshing) return XL.cidCaptchaRefreshing;
    XL.cidCaptchaRefreshing = (async () => {
      try {
        return await xlRefreshCaptchaToken(XL_CID_CAPTCHA_ACTION);
      } catch (err) {
        const cap = xlCaptchaInfo();
        if (cap.token && (!cap.expiresAt || cap.expiresAt > Date.now() + 2000)) {
          logLine('自动续验证码失败，先用页面现有 token：' + err.message, 'warnc');
          XL.cidCaptchaToken = cap.token;
          XL.cidCaptchaExpiresAt = cap.expiresAt || Date.now() + 60000;
          return cap.token;
        }
        throw xlCaptchaError(err.message);
      }
    })();
    try {
      return await XL.cidCaptchaRefreshing;
    } finally {
      XL.cidCaptchaRefreshing = null;
    }
  }
  function xlCaptchaExpiry(v) {
    if (v == null || v === '') return 0;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? t : 0;
  }
  function xlCaptchaInfo() {
    const now = Date.now();
    let best = null, bestExp = 0, first = null;
    let valid = null, validExp = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith('captcha')) continue;
        let v = parse(localStorage.getItem(k) || '');
        if (typeof v === 'string') v = parse(v);
        if (!v || typeof v !== 'object') continue;
        const token = String(v.token || v.captcha_token || '');
        if (!token) continue;
        if (!first) first = v;
        const exp = xlCaptchaExpiry(v.expires_at ?? v.expiresAt ?? v.expire_at ?? v.expireAt);
        if (!best || exp > bestExp) { best = v; bestExp = exp; }
        // 优先用“还没过期”的最新一份；全部过期时才退回最新一份，让上层暂停
        if (!exp || exp > now) {
          if (!valid || exp > validExp) { valid = v; validExp = exp; }
        }
      }
    } catch {}
    const v = valid || best || first;
    return { token: String((v && (v.token || v.captcha_token)) || ''), expiresAt: valid ? validExp : bestExp || 0 };
  }
  function xlCaptchaToken() { return xlCaptchaInfo().token; }
  function xlAuthHeaders(captchaToken) {
    // 统一从 xlXunleiCreds 取（它同时认 access_token / accessToken，并从 credentials_<clientId> 推 clientId）。
    // 这里不再重复扫描 localStorage。
    const s = xlXunleiCreds();
    const h = {
      Authorization: `${s.creds.token_type || 'Bearer'} ${s.accessToken}`,
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
    };
    const token = captchaToken
      || (XL.cidCaptchaToken && XL.cidCaptchaExpiresAt > Date.now() + 2000 ? XL.cidCaptchaToken : '')
      || xlCaptchaToken();
    if (token) h['X-Captcha-Token'] = token;
    const dev = (localStorage.getItem('deviceid') || '').match(/[a-f\d]{32}/i);
    if (dev) h['X-Device-Id'] = dev[0];
    return h;
  }
  // 400 + code=9 / 验证码无效：不是封号，是 X-Captcha-Token 过期或换了
  function xlIsCaptchaError(r) {
    if (!r) return false;
    const p = r.payload || {};
    const code = findFirst(p, ['code', 'error_code', 'errorCode']);
    const msg = getMsg(p);
    return Number(code) === 9 || /验证码|captcha/i.test(`${msg} ${JSON.stringify(p)}`);
  }
  function xlFindFileArrays(node, out = [], seen = new WeakSet()) {
    if (!node || typeof node !== 'object' || seen.has(node)) return out;
    seen.add(node);
    if (Array.isArray(node)) {
      if (node.length && node.every(x => x && typeof x === 'object' && 'name' in x && 'id' in x)) out.push(node);
      for (const x of node) xlFindFileArrays(x, out, seen);
      return out;
    }
    for (const v of Object.values(node)) xlFindFileArrays(v, out, seen);
    return out;
  }
  function xlPickFiles(payload, includeDirs = false) {
    const arr = xlFindFileArrays(payload);
    if (!arr.length) return [];
    arr.sort((a, b) => b.length - a.length);
    // 页面文件列表默认不展示文件夹；但递归展开时必须保留 drive#folder，
    // 否则“父文件夹里只有子文件夹”会被读成 0 项，嵌套目录也不会继续下钻。
    return arr[0].filter(x => x && (includeDirs || x.kind !== 'drive#folder'));
  }
  // 迅雷列表翻页令牌：真实字段是 next_page_token；兼容旧字段，避免只读到第一页 100 条。
  function xlNextPageToken(payload) {
    const nodes = [payload, payload && payload.data];
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const token = node.next_page_token || node.next_token || node.page_token
        || node.nextPageToken || node.nextToken;
      if (token) return String(token);
    }
    return '';
  }
  function xlExtract(f) {
    const named = {};
    for (const k of XL_HASH_KEYS) {
      const v = f[k];
      if (typeof v === 'string' && v.trim()) named[k] = v.trim();
    }
    // 递归兜底只认“键名像哈希字段”的值，避免把公共 id（parentId/deviceId 等）误当指纹。
    const HASHY_KEY = /(gcid|md5|sha1|sha_?1|hash|etag|cid|fingerprint|checksum)/i;
    const cand = [];
    (function walk(node, path, depth) {
      if (!node || typeof node !== 'object' || depth > 5) return;
      for (const [k, v] of Object.entries(node)) {
        const p = path ? path + '.' + k : k;
        if (typeof v === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{40})$/i.test(v.trim()) && HASHY_KEY.test(k)) {
          cand.push({ path: p, value: v.trim(), len: v.trim().length });
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          walk(v, p, depth + 1);
        }
      }
    })(f, '', 0);
    const gcid = named.gcid || named.GCID || named.hash || named.sha1
      || (cand.find(c => c.len === 40) || {}).value || '';
    // 诊断用：记下 gcid 到底是从哪个字段来的。hash/sha1 只是「像 40 位哈希」，
    // 不等于一定是 gcid；导入侧命中率异常时，这一项是第一个要看的证据。
    const gcidSrc = named.gcid || named.GCID ? 'gcid'
      : named.hash ? 'hash'
        : named.sha1 || named.sha1_checksum ? 'sha1'
          : (cand.some(c => c.len === 40) ? 'nested' : '');
    const md5 = named.md5_checksum || named.md5 || (cand.find(c => c.len === 32) || {}).value || '';
    return {
      name: String(f.name || ''), size: Number(f.size) || 0, id: String(f.id || ''),
      gcid, md5, cid: named.cid || '', gcidSrc,
    };
  }
  // 详情接口补全 hash：列表项 hash 常为空，详情 /drive/v1/files/{id} 通常带回 hash(gcid)
  async function xlEnrichOne(file) {
    const e = xlExtract(file);
    if (!e.id) return { file, changed: false };
    // 有 gcid 就不再查详情（省一次请求）：光鸭导入走 GCID 分支，只吃 gcid + cid。
    // 迅雷接口不提供文件 MD5，迅雷 → 123 没有公共指纹，无需为该方向补详情请求。
    if (e.gcid) {
      // 列表自带指纹：只记账，不发请求（发了也是白花一次详情）
      XL_DIAG.listHash++;
      xlDiagSrc(e.gcidSrc);
      if (DIAG && e.gcidSrc && e.gcidSrc !== 'gcid') {
        console.log(LOG_PREFIX, `[诊断] gcid 来自 ${e.gcidSrc} 字段：${e.name}`);
      }
      return { file, changed: false };
    }
    try {
      // 领票由全局令牌桶统一控制，不再逐文件 sleep
      await xlAcquire();
      const r = await gmRequest('GET', xlDetailUrl(e.id), xlAuthHeaders());
      const node = findFirst(r.payload, ['data']) || r.payload;
      // 诊断：打印详情接口原始响应，确认迅雷到底给不给 md5 / md5_checksum 字段
      if (DEBUG) console.log(LOG_PREFIX, '[诊断] 迅雷详情原始响应:', e.name, JSON.stringify(r.payload));
      xlCacheDetail(e.id, node);   // 顺手缓存直链，算 CID 时不必再查一次详情
      const detail = xlExtract(node);
      if (e.size && detail.size && e.size !== detail.size) {
        XL_DIAG.sizeMismatch++;
        logLine(`[诊断] size 不一致：${e.name} 列表 ${e.size} / 详情 ${detail.size}`, 'warnc');
      }
      if (detail.gcid || detail.md5 || detail.cid) {
        if (r.status >= 400) xlRateSlowdown(`详情 HTTP ${r.status}`);
        else xlRateSuccess();
        XL_DIAG.fromDetail++;
        xlDiagSrc(detail.gcidSrc || e.gcidSrc);
        const merged = { ...file };
        if (detail.gcid) merged.hash = detail.gcid;
        if (detail.md5 && !merged.md5_checksum) merged.md5_checksum = detail.md5;
        if (detail.cid) merged.cid = detail.cid;
        return { file: merged, changed: true };
      }
      XL_DIAG.noGcid++;
      if (r.status === 429 || r.status >= 500) xlRateSlowdown(`详情 HTTP ${r.status}`);
    } catch (err) { warn('详情补全失败', e.name, err.message); }
    return { file, changed: false };
  }
  async function xlEnrichFiles(files, onProgress) {
    const out = files.slice();
    // gcid + cid 都齐的文件没有任何要补的：直接跳过，不查详情、不 sleep
    const todo = [];
    files.forEach((f, i) => { const e = xlExtract(f); if (!(e.gcid && e.cid)) todo.push(i); });
    const skipped = files.length - todo.length;
    if (!todo.length) return { files: out, changed: 0, skipped };
    let changed = 0, done = 0;
    // 并发补详情：并发数由 rate.concurrency 控制，速率仍由令牌桶兜住
    await xlPool(todo, async (i) => {
      const res = await xlEnrichOne(files[i]);
      out[i] = res.file;
      if (res.changed) changed++;
      done++;
      if (onProgress) onProgress(done, todo.length, changed);
    }, CONFIG.rate.concurrency);
    return { files: out, changed, skipped };
  }
  // ============================================================
  // CID 计算：头 20KB + size//3 处 20KB + 尾 20KB 拼接后取 SHA-1（大写）
  // CID 是满血 GCID+CID 秒传通道的必需品；缺 cid 时光鸭永远回 {"msg":"success"} 不可秒传。
  // ============================================================
  // 校验 Range 响应实际字节数。返回 true 表示服务器忽略 Range 给了更长整包，调用方截断前 want 字节即可。
  function xlCheckRangeLength(status, got, want, start) {
    if (status === 206 && got !== want) {
      throw new Error(`Range 分段长度不完整：实际 ${got} / 期望 ${want}`);
    }
    if (status === 200 && got < want) {
      throw new Error(`服务器返回内容短于请求区间：实际 ${got} / 至少 ${want}`);
    }
    return got > want;
  }
  function gmRange(url, start, end) {
    return new Promise((resolve, reject) => {
      if (!isAllowedMediaHost(url)) {
        reject(new Error(`直链域名不在白名单，已拒绝请求：${String(url).slice(0, 90)}`));
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET', url,
        headers: { Range: `bytes=${start}-${end}` },
        responseType: 'arraybuffer',
        timeout: 45000,
        onload: r => {
          if (r.status !== 206 && r.status !== 200) {
            reject(new Error(`Range 请求 HTTP ${r.status}`));
            return;
          }
          const ab = r.response;
          if (!ab) { reject(new Error('Range 无响应体')); return; }
          const want = end - start + 1;
          let bytes = new Uint8Array(ab);
          const tooLong = xlCheckRangeLength(r.status, bytes.length, want, start);
          // 服务器忽略 Range 时会回 200 + 整个文件——不能拿整文件去算哈希
          // （整包下载会造成不必要的流量和内存压力）
          if (r.status === 200) {
            if (start > 0) {
              reject(new Error(`服务器未支持 Range（HTTP 200 返回整文件 ${bytes.length} 字节），已中止以免整包下载`));
              return;
            }
            if (tooLong) {
              console.warn(LOG_PREFIX, `[提示] 该直链不支持 Range，返回整文件 ${bytes.length} 字节（首个分段只取前 ${want} 字节）`);
            }
          }
          if (tooLong) bytes = bytes.subarray(0, want);
          resolve(bytes);
        },
        onerror: () => reject(new Error('Range 网络错误')),
        ontimeout: () => reject(new Error('Range 请求超时')),
      });
    });
  }
  // Range 单次重试：CDN 偶发 429/5xx/超时，退避 600ms 后重试一次
  async function gmRangeRetry(url, start, end, retries) {
    const max = retries == null ? 1 : retries;
    let last = null;
    for (let a = 0; a <= max; a++) {
      try { return await gmRange(url, start, end); }
      catch (e) {
        last = e;
        if (a >= max) break;
        logLine(`  分段读取失败（${e.message}），重试一次…`, 'warnc');
        await sleepJ(600);
      }
    }
    throw last;
  }
  function concatBytes(chunks) {
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }
  // 迅雷文件详情：PLAY 模式才会把视频/压缩包的原始直链放进 links/medias。
  // 裸详情可能只返回元数据、没有下载地址。
  function xlDetailUrl(id) {
    return `${CONFIG.xunlei.api}/${encodeURIComponent(id)}?_magic=2021&space=&usage=PLAY&thumbnail_size=SIZE_LARGE`;
  }
  // 从迅雷详情对象里挑直链：优先「原文件」链；转码链算出的 CID 必然错，要标记出来
  function xlPickDownloadLink(node) {
    if (!node || typeof node !== 'object') return { url: '', origin: false };
    if (typeof node.web_content_link === 'string' && node.web_content_link) return { url: node.web_content_link, origin: true };
    // PLAY 模式常见：links['application/octet-stream'].url，和 web_content_link 是同一份原文件
    const octet = node.links && node.links['application/octet-stream'];
    if (octet && typeof octet.url === 'string' && octet.url) return { url: octet.url, origin: true };
    const medias = node.medias;
    if (Array.isArray(medias)) {
      const origin = medias.find(m => m && (m.category === 'category_origin' || m.is_origin === true) && m.link && m.link.url);
      if (origin) return { url: origin.link.url, origin: true };
      const any = medias.find(m => m && m.link && m.link.url && !m.need_more_quota);
      if (any) return { url: any.link.url, origin: false };
    }
    if (node.links && node.links.primary && node.links.primary.url) return { url: node.links.primary.url, origin: true };
    return { url: '', origin: false };
  }
  // 详情接口的失败原因不能都归到「需会员」：把 HTTP 状态、业务 code/msg 和链接形态带出来
  function xlDetailDiag(r, node) {
    const code = node && (node.code != null ? node.code : (node.error_code != null ? node.error_code : node.errorCode));
    const msg = node && (node.msg || node.message || node.error_msg || node.error_description || node.error || '');
    const links = node && node.links && typeof node.links === 'object' ? Object.keys(node.links) : [];
    const medias = node && Array.isArray(node.medias) ? node.medias.map(m => ({
      name: m && m.media_name,
      origin: !!(m && m.is_origin),
      quota: !!(m && m.need_more_quota),
      vip: (m && m.vip_types) || [],
      link: !!(m && m.link && m.link.url),
    })).slice(0, 4) : [];
    return {
      http: r && r.status,
      code: code == null ? '' : code,
      msg: String(msg || '').slice(0, 160),
      web: !!(node && node.web_content_link),
      links,
      medias,
    };
  }
  // ============================================================
  // CID 工具与错误类型（计算公式见 xlComputeCid 上方注释）
  // ============================================================
  function xlAbortError() {
    const e = new Error('已停止');
    e.aborted = true;
    return e;
  }
  function xlCheckAbort() { if (XL.abort) throw xlAbortError(); }
  function xlCaptchaError(message) {
    const e = new Error(message);
    e.captcha = true;
    return e;
  }
  // ------------------------------------------------------------
  // 详情响应缓存：补详情时顺手存下原始直链，算 CID 时 5 分钟内直接复用
  // 数据量很小（每条只留 node + 直链），超过 500 条按插入顺序淘汰最旧的
  // ------------------------------------------------------------
  const XL_DETAIL_CACHE = new Map();
  const XL_DETAIL_TTL = 5 * 60 * 1000;
  function xlCacheDetail(id, node) {
    if (!id || !node) return;
    try {
      const pick = xlPickDownloadLink(node);
      XL_DETAIL_CACHE.set(String(id), {
        link: pick.url && pick.origin ? pick.url : '',
        size: Number(node.size || node.file_size || 0) || 0,
        at: Date.now(),
      });
      if (XL_DETAIL_CACHE.size > 500) {
        const oldest = XL_DETAIL_CACHE.keys().next().value;
        XL_DETAIL_CACHE.delete(oldest);
      }
    } catch { /* 缓存失败不影响主流程 */ }
  }
  function xlDetailCached(id) {
    const hit = XL_DETAIL_CACHE.get(String(id));
    if (!hit || !hit.link || Date.now() - hit.at > XL_DETAIL_TTL) return null;
    return hit;
  }
  async function xlComputeCid(file) {
    const e = xlExtract(file);
    if (!e.id) throw new Error('无文件 ID');
    xlCheckAbort();
    // 快路径：补详情阶段已把原始直链缓存下来，5 分钟内直接复用，省一次详情请求
    let size = Number(e.size) || 0;
    let linkUrl = '';
    const cached = xlDetailCached(e.id);
    if (cached && (cached.size > 0 || size > 0)) {
      linkUrl = cached.link;
      if (cached.size > 0) size = cached.size;
    }

    if (!linkUrl) {
    await xlEnsureCidCaptcha(false);
    const usedToken = XL.cidCaptchaToken || xlCaptchaToken();
    xlCheckAbort();
    await xlAcquire();
    let r = await gmRequest('GET', xlDetailUrl(e.id), xlAuthHeaders(XL.cidCaptchaToken));
    let node = findFirst(r.payload, ['data']) || r.payload;
    let diag = xlDetailDiag(r, node);
    // 页面/自动续期可能换了新 token：拿到新 token 就重试当前文件一次，不中断整批
    if (xlIsCaptchaError(r)) {
      try {
        await xlRefreshCaptchaToken(XL_CID_CAPTCHA_ACTION);
        logLine('验证码已自动续期，重试当前文件…', 'warnc');
        await sleepJ(300);
        xlCheckAbort();
        await xlAcquire();
        r = await gmRequest('GET', xlDetailUrl(e.id), xlAuthHeaders(XL.cidCaptchaToken));
        node = findFirst(r.payload, ['data']) || r.payload;
        diag = xlDetailDiag(r, node);
      } catch (err) {
        if (err && err.captcha) throw err;
        warn('自动续验证码失败', err.message);
      }
    }
    if (DEBUG) console.log(LOG_PREFIX, '[诊断] CID 详情响应:', e.name, JSON.stringify({ ...diag, token: usedToken ? 'yes' : 'no' }));
    if (xlIsCaptchaError(r)) {
      xlRateSlowdown('详情要求验证码');
      throw xlCaptchaError(`详情 HTTP ${r.status} / code=${diag.code || 9}${diag.msg ? ` / ${diag.msg}` : ''}，验证码无效`);
    }
    if (!r.ok) {
      if (r.status === 429 || r.status >= 500) xlRateSlowdown(`详情 HTTP ${r.status}`);
      throw new Error(`详情 HTTP ${r.status}${diag.code !== '' ? ` / code=${diag.code}` : ''}${diag.msg ? ` / ${diag.msg}` : ''}，无法算 CID`);
    }
    if (diag.code !== '' && Number(diag.code) !== 0) {
      xlRateSlowdown(`详情 code=${diag.code}`);
      throw new Error(`详情接口 code=${diag.code}${diag.msg ? ` / ${diag.msg}` : ''}，无法算 CID`);
    }
    // 诊断：详情里的 hash 才是"服务端认的"那份；和手上的 gcid 对不上就说明之前那个不可靠
    const nodeHash = String(xlExtract(node).gcid || '');
    if (nodeHash && e.gcid) {
      if (nodeHash.toUpperCase() !== String(e.gcid).toUpperCase()) {
        XL_DIAG.hashMismatch++;
        logLine(`[诊断] gcid 与详情不符：${e.name}｜本地 ${String(e.gcid).slice(0, 10)}…｜详情 ${nodeHash.slice(0, 10)}…`, 'warnc');
      } else {
        XL_DIAG.verified++;
      }
    } else if (nodeHash && !e.gcid) {
      XL_DIAG.verified++;
    }
    size = Number(e.size || node.size || node.file_size || 0);
    const link = xlPickDownloadLink(node);
    if (!link.url) throw new Error(`详情未返回下载直链（HTTP ${diag.http}${diag.code !== '' ? ` / code=${diag.code}` : ''}${diag.msg ? ` / ${diag.msg}` : ''}；web=${diag.web} links=[${diag.links.join(',')}] medias=${JSON.stringify(diag.medias)}），无法算 CID`);
    if (!link.origin) throw new Error('仅拿到转码版直链，字节与原文件不符，算出的 CID 会错——跳过（该文件缺 cid，满血通道不可用）');
    linkUrl = link.url;
    xlCacheDetail(e.id, node);
    xlRateSuccess();
    }

    if (size <= 0) return EMPTY_SHA1;
    const BS = CONFIG.cid.blockSize;      // 20480
    const SMALL = CONFIG.cid.smallLimit;  // 61440
    let data;
    if (size < SMALL) {
      xlCheckAbort();
      await xlAcquireRange();
      data = await gmRangeRetry(linkUrl, 0, Math.max(0, size - 1));
    } else {
      const mid = Math.floor(size / 3);
      xlCheckAbort();
      // 三段 Range 并行：同一文件的头/中/尾互不重叠，并发读比串行快 2/3
      const segs = [[0, BS - 1], [mid, mid + BS - 1], [size - BS, size - 1]];
      const parts = await Promise.all(segs.map(async (sg) => {
        await xlAcquireRange();
        return gmRangeRetry(linkUrl, sg[0], sg[1]);
      }));
      data = concatBytes(parts);
    }
    xlCheckAbort();
    return sha1Hex(data).toUpperCase();
  }
  // 为一组文件补 CID：只对「有 gcid 但无 cid」的文件计算
  async function xlFillCids(files, onProgress) {
    const out = files.slice();
    let ok = 0, fail = 0, done = 0;
    let stopped = false, pauseReason = '';
    const total = files.reduce((n, f) => {
      const e = xlExtract(f);
      return n + (e.gcid && !e.cid ? 1 : 0);
    }, 0);
    const prevRunning = XL.cidRunning;
    XL.cidRunning = true;
    XL.cidPaused = false;
    XL.cidPauseReason = '';
    XL.abort = false;
    xlSetCidButton();
    const todo = [];
    files.forEach((f, i) => { const e = xlExtract(f); if (e.gcid && !e.cid) todo.push(i); });
    try {
      // 并发算 CID：任一文件撞到验证码就整体叫停（其余 worker 靠 XL.abort 尽快退出）
      await xlPool(todo, async (i) => {
        if (stopped || XL.abort) return;
        const f = files[i];
        const e = xlExtract(f);
        done++;
        try {
          const cid = await xlComputeCid(f);
          if (stopped) return;   // 已被叫停：结果不落盘，下次重算
          const merged = { ...f, cid };
          out[i] = merged;
          files[i] = merged; // 直补时 files 就是 XL.files，进度保存能立刻带上刚算好的 cid
          ok++;
          if (onProgress) onProgress(done, total, `CID ${ok} 成功 / ${fail} 失败`);
        } catch (err) {
          if (err && err.captcha) {
            if (!stopped) { stopped = true; pauseReason = 'captcha'; warn('CID 计算暂停', e.name, err.message); }
            XL.abort = true;     // 让其他 worker 立刻收手
            return;
          }
          if (err && err.aborted) {
            if (!stopped) { stopped = true; pauseReason = 'user'; }
            return;
          }
          fail++;
          warn('CID 计算失败', e.name, err.message);
          out[i] = f;
          if (onProgress) onProgress(done, total, `CID ${ok} 成功 / ${fail} 失败（${err.message}）`);
        }
      }, CONFIG.rate.concurrency);
    } finally {
      XL.cidRunning = prevRunning;
      if (stopped) {
        XL.cidPaused = true;
        XL.cidPauseReason = pauseReason;
      } else if (fail > 0) {
        XL.cidPaused = true;
        XL.cidPauseReason = 'failed';
      } else {
        XL.cidPaused = false;
        XL.cidPauseReason = '';
      }
      XL.abort = false;
      xlSetCidButton();
    }
    if (DIAG && total) logLine('[诊断] ' + xlDiagLine(), '');
    return { files: out, ok, fail, stopped, pauseReason, remaining: Math.max(0, total - ok - fail) };
  }
  function xlIngest(text, url) {
    const files = xlPickFiles(parse(text));
    if (!files.length) return;
    // 页面自己的列表响应必须「合并」而不是整表替换：替换会把已经算好的 cid 丢掉，
    // 勾选集合也会指向旧文件。
    XL.files = XL.files.length ? mergeFilesById(XL.files, files) : files;
    if (!XL.checked.size) {
      XL.checked = new Set(XL.files.map(f => { const e = xlExtract(f); return e.id + '|' + e.name; }));
    }
    try {
      const u = new URL(url, location.href);
      XL.parentId = u.searchParams.get('parent_id') || XL.parentId;
    } catch {}
    renderXunlei();
  }
  function gmRequestOnce(method, url, headers, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, headers,
        data: body == null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        timeout: 30000,
        onload: r => resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, payload: parse(r.responseText) }),
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时')),
      });
    });
  }
  // GET 才重试（幂等）；遇到 429 / 5xx / 网络错误按 0.8s→1.6s 退避 + 抖动
  async function gmRequest(method, url, headers, body, opt) {
    const retries = Math.max(0, Number((opt && opt.retries) != null ? opt.retries : 2));
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const r = await gmRequestOnce(method, url, headers, body);
        const retryable = r.status === 429 || (r.status >= 500 && r.status <= 504);
        if (!retryable) return r;
        lastErr = new Error(`HTTP ${r.status}`);
        if (attempt === retries) return r;
        logLine(`  被限流/服务端异常（HTTP ${r.status}），${((waitOf(attempt)) / 1000).toFixed(1)}s 后重试（${attempt + 1}/${retries}）…`, 'warnc');
      } catch (e) {
        lastErr = e;
        if (attempt === retries) throw e;
        logLine(`  ${e.message}，${((waitOf(attempt)) / 1000).toFixed(1)}s 后重试（${attempt + 1}/${retries}）…`, 'warnc');
      }
      await sleepJ(waitOf(attempt));
    }
    throw lastErr || new Error('请求失败');
    function waitOf(a) { return CONFIG.xunlei.backoffMs * Math.pow(2, a); }
  }
  function xlDomChecked(dom) {
    try {
      if (dom.querySelector && dom.querySelector('input[type="checkbox"]:checked')) return true;
      if (dom.matches && dom.matches('[aria-selected="true"]')) return true;
      const cls = String((dom.className && dom.className.baseVal) || dom.className || '');
      if (/(^|[\s_-])(selected|checked|is-selected|is-checked)([\s_-]|$)/i.test(cls)) return true;
    } catch { /* ignore */ }
    return false;
  }
  function xlSelected() {
    const rows = document.querySelectorAll('[class*="pan-list-item"], [class*="SourceListItem"], [class*="file-item"], [data-file-id], [role="row"]');
    const out = [];
    const seen = new Set();
    const push = (info) => {
      if (!info || !info.id) return;
      const k = String(info.id);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(info);
    };
    // 1) Vue 选中态 + DOM 选中态（勾选框/class/aria 三路任一命中即算选中）
    rows.forEach(dom => {
      const vm = dom.__vue__ || dom.__vueParentComponent || (dom.__vue__ && dom.__vue__.$parent);
      const info = vm && (vm.info || vm.file || vm.item || (vm.proxy && (vm.proxy.info || vm.proxy.file)));
      const sel = vm && (vm.selected || (vm.$parent && vm.$parent.selected)
        || (vm.proxy && (vm.proxy.selected || vm.proxy.checked)));
      let hit = xlDomChecked(dom);
      if (!hit && info && info.id) {
        hit = Array.isArray(sel) ? sel.includes(info.id)
          : (sel && typeof sel === 'object' ? Boolean(sel[info.id]) : sel === true);
      }
      if (hit && info) push(info);
    });
    // 2) 纯 DOM 兜底：勾了但拿不到 Vue info
    if (!out.length) {
      rows.forEach(dom => {
        if (!xlDomChecked(dom)) return;
        const fid = dom.getAttribute && dom.getAttribute('data-file-id');
        if (!fid) return;
        const nmEl = dom.querySelector('[title]');
        const nm = (nmEl && (nmEl.getAttribute('title') || nmEl.textContent) || '').trim();
        push({ id: fid, name: nm, size: 0, kind: 'drive#file' });
      });
    }
    return out;
  }

  // 判断文件对象是不是文件夹
  function xlIsDir(info) {
    const raw = (info && info.raw) || info || {};
    if (info && (info.isDir === true || info.is_dir === true)) return true;
    const kind = String(raw.kind || raw.resType || raw.resourceType || '');
    const fileType = String(raw.fileType || raw.file_type || '').toLowerCase();
    if (/folder|dir/i.test(kind)) return true;
    if (Number(raw.resType) === 2 || fileType === 'folder' || fileType === '1') return true;
    // drive#file 明确是文件
    if (/drive#file/i.test(kind)) return false;
    // 没有 size 往往是文件夹
    return !('size' in raw) && !('fileSize' in raw);
  }

  // 递归展开文件夹：拉子项，遇到子文件夹继续下钻，返回所有文件（不含文件夹）
  async function xlExpandDirs(items, onProgress) {
    const files = [];
    const visited = new Set();
    async function walk(list, depth) {
      if (depth > 8) return;
      for (const item of list) {
        if (!item || !item.id) continue;
        const key = String(item.id);
        if (visited.has(key)) continue;
        visited.add(key);
        if (!xlIsDir(item)) { files.push(item); continue; }
        // 文件夹：调列表接口拉子项
        try {
          const u = new URL(CONFIG.xunlei.api);
          u.searchParams.set('limit', String(CONFIG.xunlei.pageLimit));
          u.searchParams.set('parent_id', key);
          u.searchParams.set('with_audit', 'true');
          u.searchParams.set('filters', JSON.stringify({ phase: { eq: 'PHASE_TYPE_COMPLETE' }, trashed: { eq: false } }));
          const children = [];
          const seenChildren = new Set();
          let token = '';
          for (let page = 0; page < CONFIG.xunlei.maxPages; page++) {
            if (token) u.searchParams.set('page_token', token);
            const r = await gmRequest('GET', u.toString(), xlAuthHeaders());
            if (CONFIG.xunlei.pageDelayMs > 0) await sleepJ(CONFIG.xunlei.pageDelayMs);
            const batch = xlPickFiles(r.payload, true);
            let added = 0;
            for (const child of batch) {
              const cid = String(child.id || '');
              if (cid && seenChildren.has(cid)) continue;
              if (cid) seenChildren.add(cid);
              children.push(child);
              added++;
            }
            const next = xlNextPageToken(r.payload);
            if (!next || next === token || !batch.length || !added) break;
            token = next;
          }
          if (onProgress) onProgress(`展开文件夹「${String(item.name || key)}」：${children.length} 项`);
          await walk(children, depth + 1);
        } catch (err) {
          warn('展开文件夹失败', item.name, err.message);
        }
      }
    }
    await walk(items, 0);
    return files;
  }

  // 以"勾选"为中心：读勾选的文件/文件夹 → 展开文件夹 → 只对这些项补指纹
  // preset：调用方已经读好的勾选项，避免重复扫页面
  async function xlReadSelectedWithFingerprint(onProgress, preset) {
    const selected = (Array.isArray(preset) && preset.length) ? preset : xlSelected();
    if (!selected.length) throw new Error('没有识别到勾选的文件或文件夹');
    const dirs = selected.filter(xlIsDir);
    if (onProgress) onProgress(`已读取 ${selected.length} 个勾选项（其中文件夹 ${dirs.length} 个）`);
    // 展开文件夹
    const flat = await xlExpandDirs(selected, (msg) => { if (onProgress) onProgress(msg); });
    if (!flat.length) throw new Error('勾选的文件夹里没有可读取的文件');
    // 复用已有指纹：重复点「读取勾选」时不再重查详情、不再重复读 60KB
    const known = new Map();
    for (const f of XL.files) {
      const e = xlExtract(f);
      if (e.id && (e.gcid || e.md5 || e.cid)) known.set(String(e.id), e);
    }
    const files = flat.map(item => {
      const e = xlExtract(item);
      const k = known.get(String(e.id));
      if (!k) return item;
      const merged = { ...item };
      if (!e.gcid && k.gcid) merged.hash = k.gcid;
      if (!e.md5 && k.md5) merged.md5_checksum = k.md5;
      if (!e.cid && k.cid) merged.cid = k.cid;
      return merged;
    });
    const ready = files.filter(x => { const e = xlExtract(x); return e.gcid && e.cid; }).length;
    if (onProgress) {
      if (ready === files.length) onProgress(`共 ${files.length} 个文件，指纹都已齐全（跳过补全）`);
      else onProgress(`共 ${files.length} 个文件，其中 ${ready} 个已齐全，需补 ${files.length - ready} 个…`);
    }
    const res = await xlEnrichFiles(files, (done, total, changed) => {
      if (onProgress && (done % 10 === 0 || done === total)) onProgress(`  补全 ${done}/${total}，新增 ${changed} 个`);
    });
    // 满血秒传关键：为有 gcid 的文件补 CID（头/中/尾各 20KB 求 SHA-1）
    let finalFiles = res.files;
    if (CONFIG.cid.enabled) {
      const needCid = finalFiles.filter(f => { const e = xlExtract(f); return e.gcid && !e.cid; }).length;
      if (needCid) {
        if (onProgress) onProgress(`开始计算 CID（${needCid} 个文件，每个需读约 60KB）…`);
        const cr = await xlFillCids(finalFiles, (done, total, msg) => {
          if (onProgress && (done % 5 === 0 || done === total)) onProgress(`  CID ${done}/${total}，${msg}`);
        });
        finalFiles = cr.files;
        if (onProgress) {
          if (cr.stopped) onProgress(`CID 已暂停：成功 ${cr.ok} / 失败 ${cr.fail}，已算好的 cid 会保留；刷新页面后点「继续补算」`);
          else onProgress(`CID 计算完成：成功 ${cr.ok} / 失败 ${cr.fail}${cr.fail ? '（失败项无 cid，满血通道不可用；有 md5 会尝试 MD5 兜底）' : ''}`);
        }
      }
    }
    return { files: finalFiles, changed: res.changed };
  }

  // ============================================================
  // 光鸭侧：两步秒传
  // ============================================================
  function gyCaptureHeaders(h) {
    const n = normalizeHeaders(h);
    for (const [k, v] of Object.entries(n)) if (GY_FORWARD_HEADERS.has(k) && v) GY.capturedHeaders[k] = v;
  }
  function gyCaptureParent(body) {
    try {
      const b = typeof body === 'string' ? JSON.parse(body) : body;
      const pid = b && (b.parentId ?? b.parent_id);
      // 根目录时页面发的是 parentId:''/'0'，也要认：不认就会一直停在子目录（返回上级 id 不更新的根因）
      if (pid != null) {
        const next = String(pid);
        if (next !== GY.parentId) {
          GY.parentId = next;
          GY.pidManual = false;   // 页面换了目录后，手动填写的 pid 作废
          if (GY.onParentChange) GY.onParentChange();   // 面板据此刷新"当前目标"
        }
      }
    } catch {}
  }
  function gyHeaders(overrides = {}) {
    const m = { ...GY.capturedHeaders, ...GY.manualHeaders, ...overrides };
    if (!m['x-client-id']) m['x-client-id'] = DEFAULT_CLIENT_ID;
    m.accept = 'application/json, text/plain, */*';
    m['content-type'] = 'application/json';
    delete m.origin; delete m.referer; delete m.cookie; delete m['content-length'];
    return m;
  }
  function gyPost(path, body, overrides = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST', url: CONFIG.guangya.apiHost + path,
        headers: gyHeaders(overrides), data: JSON.stringify(body), timeout: 30000,
        onload: r => resolve({ ok: r.status >= 200 && r.status < 300, status: r.status, payload: parse(r.responseText), text: r.responseText }),
        onerror: () => reject(new Error('网络错误')),
        ontimeout: () => reject(new Error('请求超时')),
      });
    });
  }
  // ---- 列目录：供选择秒传目标文件夹 ----
  function gyParseDirItems(payload) {
    const out = [];
    const seen = new Set();
    (function scan(node, depth) {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        for (const x of node) {
          if (x && typeof x === 'object' && (('fileName' in x) || ('name' in x)) && (('fileId' in x) || ('dirId' in x) || ('id' in x))) {
            const id = String(x.fileId ?? x.dirId ?? x.id ?? '');
            const isDir = x.isDir === true || x.is_dir === true || Number(x.resType) === 2
              || /folder|dir/i.test(String(x.kind || '')) || x.fileType === 'folder';
            if (id && isDir && !seen.has(id)) {
              seen.add(id);
              out.push({ id, name: String(x.fileName ?? x.name ?? id) });
            }
          } else if (x && typeof x === 'object') scan(x, depth + 1);
        }
        return;
      }
      for (const v of Object.values(node)) scan(v, depth + 1);
    })(payload, 0);
    return out;
  }
  async function gyListDir(parentId = '') {
    const tryOnce = async (pid) => {
      const r = await gyPost(CONFIG.guangya.listPath, {
        parentId: String(pid),
        pageSize: 100,
        orderBy: 0,
        sortType: 0,
      });
      if (!r.ok || !isSuccess(r.payload, r)) {
        throw new Error(`列目录失败 ${getCode(r.payload)}: ${getMsg(r.payload)}`);
      }
      return gyParseDirItems(r.payload);
    };
    // 根目录兼容：'' 与 '*' 都试一遍（不同版本光鸭约定不同）
    if (parentId === '' || parentId == null) {
      let lastErr = null;
      for (const pid of ['', '*']) {
        try {
          const dirs = await tryOnce(pid);
          if (dirs.length) return dirs;
        } catch (e) { lastErr = lastErr || e; }
      }
      if (lastErr) throw lastErr;
      return [];
    }
    return tryOnce(parentId);
  }

  // 列出某目录下所有条目名（文件+文件夹），用于导入后核对是否真的入库。
  // 必须翻页：目标目录常有 200+ 条目，只读第一页会把「在第二页」的新文件误报成没落进来。
  async function gyListNames(parentId) {
    const names = new Set();
    const PAGE = 200;
    for (let page = 0; page < 10; page++) {
      const r = await gyPost(CONFIG.guangya.listPath, {
        parentId: String(parentId || ''), pageSize: PAGE, orderBy: 0, sortType: 0, page,
      });
      if (!r.ok || !isSuccess(r.payload, r)) return names.size ? names : null;
      const before = names.size;
      let listed = 0;
      (function scan(n, d) {
        if (!n || typeof n !== 'object' || d > 8) return;
        if (Array.isArray(n)) {
          for (const x of n) {
            if (x && typeof x === 'object' && (x.fileName || x.name)) {
              names.add(String(x.fileName || x.name)); listed++;
            }
          }
          for (const x of n) scan(x, d + 1);
          return;
        }
        for (const v of Object.values(n)) scan(v, d + 1);
      })(r.payload, 0);
      if (listed < PAGE) break;         // 不足一页：到底了
      if (names.size === before) break; // 服务端忽略 page：再翻也是同一页
    }
    return names;
  }

  // ---------- 光鸭读取：文件列表 + MD5（给 123 用） ----------
  // 光鸭是 gcid + md5 双协议，列表接口只给 gcid，md5 要逐个 get_file_detail。
  // 这是获取「光鸭 → 123」所需 MD5 的主要途径。
  // 光鸭列表项里也可能带 md5，字段名有三种：
  function gyItemMd5(x) {
    const cands = [x.md5, x.md5_checksum, x.md5Checksum,
      x.params && x.params.md5, x.params && x.params.md5_checksum];
    for (const v of cands) {
      if (v && /^[a-f0-9]{32}$/i.test(String(v))) return String(v).toLowerCase();
    }
    return '';
  }
  // 目录判定（列表项和页面缓存项共用一套字段）
  function gyIsDirItem(x) {
    if (!x || typeof x !== 'object') return false;
    const fileType = String(x.fileType ?? x.file_type ?? '').toLowerCase();
    return x.isDir === true || x.is_dir === true || x.isFolder === true
      || Number(x.resType) === 2 || Number(x.dirType) === 2
      || fileType === 'folder' || fileType === '1' || x.fileType === 1
      || /folder|dir/i.test(String(x.kind || ''))
      || (x.dirId != null && String(x.dirId) !== '');
  }
  // 光鸭页面自己刚拉过的那份列表（GY.pageList）里按名字找勾选项。
  // 这份数据是页面请求的原始项，带 fileId / parentId，比靠 pid 猜目录可靠：
  //   勾的是文件夹 → 直接用它自己的 fileId 读内容
  //   勾的是文件   → 用它所在目录（parentId / pageListPid）读
  function gyPageListHit(picked) {
    if (!picked || !picked.size) return null;
    // 先在页面拉过的每一份列表里找（按响应里的 parentId 记账，比靠请求体/GY.parentId 猜准得多）。
    // 返回上级时页面常直接吃缓存、不发 get_file_list，GY.parentId 会停在子目录；
    // 但只要那份列表是本次会话里拉过的，就能从它反推出勾选项所在的那一层。
    const lists = (Array.isArray(GY.pageLists) && GY.pageLists.length)
      ? GY.pageLists
      : [{ pid: null, list: Array.isArray(GY.pageList) ? GY.pageList : [] }];
    for (let i = 0; i < lists.length; i++) {
      const entry = lists[i] || {};
      const list = Array.isArray(entry.list) ? entry.list : [];
      for (const x of list) {
        if (!x || typeof x !== 'object') continue;
        const name = String(x.fileName || x.name || '');
        if (!name || !pickedHit(picked, name)) continue;
        const id = String(x.fileId || x.fileID || x.dirId || '');
        const pid = entry.pid != null ? String(entry.pid) : (x.parentId != null ? String(x.parentId) : '');
        if (!id && !pid) continue;
        return { id, parentId: pid, name, isDir: gyIsDirItem(x) || (!Number(x.fileSize || 0) && !x.gcid && !gyItemMd5(x)) };
      }
    }
    return null;
  }
  // 页面每次 get_file_list 的响应都记一份（带响应自己的 parentId）。
  // 用 h3Json 解析：19 位 id 若是裸数字，普通 JSON.parse 会丢精度，读到的目录 id 就是错的。
  function gyRememberList(payload) {
    const d = (payload && payload.data) || payload || {};
    const list = (d && (d.list || d.fileList)) || (payload && payload.list) || [];
    if (!Array.isArray(list) || !list.length) return;
    const pid = d && d.parentId != null ? String(d.parentId) : String(GY.parentId || '');
    GY.pageList = list;
    GY.pageListPid = pid;
    const rest = (Array.isArray(GY.pageLists) ? GY.pageLists : []).filter(x => x && String(x.pid) !== pid);
    GY.pageLists = [{ pid, list }, ...rest].slice(0, 8);
  }
  function gyParseItems(payload) {
    const out = [];
    const seen = new Set();
    (function scan(node, depth) {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        for (const x of node) {
          if (x && typeof x === 'object' && (x.fileName || x.name) && (x.fileId || x.fileID)) {
            const id = String(x.fileId || x.fileID || '');
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const size = Number(x.fileSize || x.size || 0);
            const gcid = String(x.gcid || x.GCID || x.hash || '').toLowerCase();
            const md5 = gyItemMd5(x);
            // 目录的字段名各版本不一样，逐个认；最后再兜一层：没大小、没任何指纹的，当目录处理。
            // 文件夹大小是 0，若被当成文件就会被 size>0 过滤掉，表现就是"勾了文件夹读不到东西"。
            const fileType = String(x.fileType ?? x.file_type ?? '').toLowerCase();
            const explicitDir = Number(x.resType) === 2 || Number(x.dirType) === 2
              || x.isDir === true || x.is_dir === true || x.isFolder === true
              || fileType === 'folder' || fileType === '1'
              || /folder|dir/i.test(String(x.kind || ''))
              || (x.dirId != null && String(x.dirId) !== '');
            out.push({
              fileId: id,
              name: String(x.fileName || x.name || ''),
              size,
              gcid,
              md5,
              parentId: x.parentId != null ? String(x.parentId) : '',
              fullParentIds: x.fullParentIds != null ? x.fullParentIds : '',
              isDir: explicitDir || (!size && !gcid && !md5),
            });
          } else if (x && typeof x === 'object') scan(x, depth + 1);
        }
        return;
      }
      for (const v of Object.values(node)) scan(v, depth + 1);
    })(payload, 0);
    return out;
  }
  async function gyListPages(path, pid, opts = {}) {
    const out = [];
    const adoptParent = opts.adoptParent !== false;
    for (let page = 0; page < 50; page++) {
      const r = await gyPost(path, { parentId: String(pid || ''), pageSize: 100, orderBy: 3, sortType: 1, page });
      if (!r.ok || !isSuccess(r.payload, r)) {
        throw new Error(`列目录失败 ${getCode(r.payload)}: ${getMsg(r.payload)}`);
      }
      // 响应里如果带了 parentId，用它校正（页面返回上级时可能不发新请求，靠这个兜住）
      // 但「读取」时会递归列子目录，绝不能把用户的导入目标改到子目录去，所以读取路径传 adoptParent:false
      const d0 = r.payload && (r.payload.data || r.payload);
      if (adoptParent && d0 && d0.parentId != null && String(d0.parentId) !== String(GY.parentId)) {
        GY.parentId = String(d0.parentId);
        if (GY.onParentChange) GY.onParentChange();
      }
      const items = gyParseItems(r.payload);
      const known = new Set(out.map(x => x.fileId));
      const fresh = items.filter(x => !known.has(x.fileId));
      out.push(...fresh);
      if (items.length < 100 || !fresh.length) break;   // 不满一页，或翻不动了
      await sleepJ(200);
    }
    return out;
  }
  // 列目录（空结果自动重试）：秒存刚命中时服务端不一定立刻把文件落到列表里，
  // 表现为「刚秒存完点读取，目录无文件，刷新后才正常」。
  async function gyListItems(pid, retries) {
    const n = Math.max(0, Number(retries == null ? 0 : retries));
    const pids = (pid === '' || pid == null) ? ['', '*', '0'] : [String(pid)];   // 根目录兼容，个别版本用 '0'
    let firstErr = null;
    for (let attempt = 0; attempt <= n; attempt++) {
      if (attempt > 0) await sleepJ(CONFIG.guangya.listRetryMs * attempt);
      for (const p of pids) {
        for (const path of [CONFIG.guangya.listPath, '/userres/v1/file/get_file_list']) {
          try {
            const out = await gyListPages(path, p, { adoptParent: false });
            if (out.length) return out;
          } catch (e) { firstErr = firstErr || e; }
        }
      }
    }
    if (firstErr) throw firstErr;
    return [];
  }
  // 勾选项在当前目录里找不到时的兜底：从根目录按名字定位。
  // 光鸭页面的目录列表有客户端缓存：页面停在旧内容时不会再发 get_file_list，
  // 脚本捕获的 GY.parentId 就还停在上一个目录，表现为「读取→目录无文件」，Ctrl+F5 才正常。
  async function gyLocateByName(picked, onLog) {
    if (!picked || !picked.size) return null;
    const names = [...picked].filter(Boolean);
    const looseSame = (name) => {
      for (const cand of names) {
        if (cand === name || name.startsWith(cand) || cand.startsWith(name)) return true;
      }
      return false;
    };
    const queue = [{ id: '', name: '根目录', depth: 0 }];
    let visited = 0;
    if (onLog) onLog('  ↳ 当前目录没匹配，从根目录按名字定位…');
    while (queue.length && visited < 64) {
      const cur = queue.shift();
      visited++;
      let items;
      try { items = await gyListItems(cur.id, cur.depth === 0 ? 1 : 0); } catch { continue; }
      if (cur.depth === 0 && !items.length) {
        if (onLog) onLog('  ↳ 根目录也列不到东西，按名字定位放弃（可把日志发出来排查根目录 parentId）');
        return null;   // 根目录都列不到东西，没必要再往下找
      }
      for (const x of items) {
        if (x.isDir && looseSame(x.name)) return { id: x.fileId, name: x.name, isDir: true, parentId: cur.id };
        if (!x.isDir && pickedHit(picked, x.name)) return { id: cur.id, name: cur.name, isDir: false, parentId: cur.id };
        if (x.isDir && cur.depth < 5) queue.push({ id: x.fileId, name: x.name, depth: cur.depth + 1 });
      }
    }
    if (onLog) onLog(`  ↳ 按名字定位了 ${visited} 个目录没找到勾选项`);
    return null;
  }
  // 页面顶部的路径面包屑（如「全部文件 / 电影 / 合集」）。它是页面自己认为的当前目录，
  // 比脚本从请求体捕获的 parentId 可靠：点文件夹再返回上级时，页面可能吃缓存不发 get_file_list。
  function gyBreadcrumbSegs() {
    let best = [];
    try {
      document.querySelectorAll('[class*="breadcrumb" i], [class*="crumb" i]').forEach(el => {
        if (!el || (el.closest && el.closest('#pfh'))) return;
        const t = String(el.innerText || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 300) return;
        const segs = t.split(/[\/>›»\\|]/).map(s => s.trim()).filter(Boolean)
          .filter(s => !/^(全部文件|根目录|我的文件|首页|全部)$/.test(s));
        if (segs.length > best.length) best = segs;
      });
    } catch {}
    return best;
  }
  function gyBreadcrumbDebug() {
    try {
      const nodes = [...document.querySelectorAll('[class*="breadcrumb" i], [class*="crumb" i]')]
        .filter(el => el && !(el.closest && el.closest('#pfh')))
        .slice(0, 3);
      if (!nodes.length) return '页面没有 class 含 breadcrumb/crumb 的节点';
      return '面包屑候选：' + nodes.map(el => {
        const cls = String(el.className || '').replace(/\s+/g, '.').slice(0, 70);
        const text = String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return `<${el.tagName.toLowerCase()}${cls ? ' class=' + cls : ''}>「${text}」`;
      }).join('；');
    } catch (e) { return '面包屑诊断失败：' + e.message; }
  }
  // SPA 返回上级时可能不发列表请求，但地址栏路由/查询参数里仍可能带着目录 id。
  // 只提取 15~20 位纯数字；token/sign 等参数值不进日志。
  function gyLocationInfo() {
    if (typeof location === 'undefined' || !location.href) return null;
    try {
      const u = new URL(location.href);
      const scrub = s => String(s).replace(/([?&#]?(?:token|access_token|sign|signature|auth|cookie|secret|password)=)[^&#]*/gi, '$1<redacted>');
      const params = [];
      for (const [k, v] of u.searchParams) {
        if (/token|sign|auth|cookie|secret|password/i.test(k)) params.push(`${k}=<redacted>`);
        else if (/id|dir|folder|parent|path|name|keyword|category/i.test(k)) params.push(`${k}=${String(v).slice(0, 80)}`);
      }
      const route = scrub(u.pathname + u.hash).slice(0, 300);
      const ids = [...new Set((u.pathname + u.search + u.hash).match(/(?<!\d)\d{15,20}(?!\d)/g) || [])].slice(0, 5);
      return { route: route + (params.length ? '?' + params.join('&') : ''), ids, root: gyIsAllFilesRoute(u.href) };
    } catch { return { route: String(location.href).slice(0, 200), ids: [], root: false }; }
  }
  function gyUrlIdCandidates(curId) {
    const info = gyLocationInfo();
    if (!info || !Array.isArray(info.ids)) return [];
    return info.ids.filter(id => String(id) !== String(curId));
  }
  // 光鸭“全部文件”根视图：URL 不带目录 id，页面也可能没有面包屑。
  // 返回上级吃缓存导致 GY.parentId 停在子目录时，这是明确的根目录信号。
  function gyIsAllFilesRoute(href) {
    try {
      const u = href ? new URL(href) : new URL(location.href);
      const route = String(u.hash || u.pathname || '').split('?')[0].replace(/\/+$/, '');
      return /^#?\/home\/all$/i.test(route) || /^#?\/all$/i.test(route);
    } catch { return false; }
  }
  // 从根目录按面包屑逐级下钻，拿到真实目录 id；只花「路径层数」次请求
  async function gyResolveBreadcrumb(curId, onLog) {
    const segs = gyBreadcrumbSegs();
    if (!segs.length) {
      if (onLog) onLog('  ↳ 没认出页面面包屑，按名字定位仍从根目录扫（' + gyBreadcrumbDebug() + '）');
      return null;
    }
    let id = '';
    for (const name of segs) {
      let items = [];
      try { items = await gyListItems(id, 1); } catch { return null; }
      const hit = items.find(x => x.isDir && pickNorm(x.name) === pickNorm(name))
        || items.find(x => x.isDir && pickedHit(new Set([name]), x.name));
      if (!hit) { if (onLog) onLog(`  ↳ 面包屑「${name}」在 ${id || '根目录'} 下没找到`); return null; }
      id = String(hit.fileId);
    }
    if (onLog) onLog(`  ↳ 面包屑指向「${segs.join(' / ')}」= ${id || '根目录'}${String(id) === String(curId) ? '（和当前 id 相同）' : ''}`);
    return { id, name: segs[segs.length - 1] };
  }
  function gyFindMd5(obj, depth, seen) {
    depth = depth || 0; seen = seen || new WeakSet();
    if (!obj || typeof obj !== 'object' || depth > 7 || seen.has(obj)) return '';
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (const v of obj) { const h = gyFindMd5(v, depth + 1, seen); if (h) return h; }
      return '';
    }
    for (const k of ['md5', 'md5_checksum', 'md5Checksum', 'etag', 'fileMd5', 'file_md5', 'resMd5', 'res_md5',
                     'resourceMd5', 'resource_md5', 'contentMd5', 'content_md5', 'digest', 'checksum', 'hash']) {
      const v = obj[k];
      if (typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v)) return v.toLowerCase();
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') { const h = gyFindMd5(v, depth + 1, seen); if (h) return h; }
    }
    return '';
  }
  // 取 MD5：
  //   ① get_file_detail（新、旧两个路径）取 data.fileInfo.md5
  //   ② 取不到再退回 get_res_download_url 的 payload
  // 在对象里按字段名递归找一个值（深度 ≤6）
  function gyFindField(obj, names, depth, seen) {
    depth = depth || 0; seen = seen || new WeakSet();
    if (!obj || typeof obj !== 'object' || depth > 6 || seen.has(obj)) return null;
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (const v of obj) { const f = gyFindField(v, names, depth + 1, seen); if (f != null) return f; }
      return null;
    }
    for (const k of names) {
      if (obj[k] != null && String(obj[k]) !== '') return obj[k];
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') { const f = gyFindField(v, names, depth + 1, seen); if (f != null) return f; }
    }
    return null;
  }
  // 问详情接口要某个目录的上级 id：返回上级没发请求时，靠这个把 pid 掰回来
  async function gyParentOf(dirId) {
    if (!dirId) return '';
    for (const path of ['/userres/v1/file/get_file_detail', '/nd.bizuserres.s/v1/file/get_file_detail']) {
      try {
        const r = await gyPost(path, { fileId: String(dirId) });
        if (!r.ok || !isSuccess(r.payload, r)) continue;
        const p = (r.payload && (r.payload.data || r.payload)) || {};
        const chain = gyIdChain(gyFindField(p, ['fullParentIds', 'full_parent_ids'])).filter(v => v !== '0');
        const at = chain.indexOf(String(dirId));
        if (at > 0) return chain[at - 1];
        if (chain.length && at !== 0) return chain[chain.length - 1];
        const direct = gyFindField(p, ['parentId', 'parent_id']);
        if (direct != null && String(direct) && String(direct) !== String(dirId) && String(direct) !== '0') return String(direct);
      } catch {}
    }
    return '';
  }
  // 目录名：get_file_detail 的响应里挑名字字段。给「存放位置」用，
  // 因为页面只捕获到 id，面板原先只能显示「页面当前目录 · ID xxx」，用户看不出是哪一层。
  function gyFindDirName(payload) {
    const p = (payload && (payload.data || payload)) || {};
    const raw = gyFindField(p, ['fileName', 'name', 'title']);
    return raw == null ? '' : String(raw).trim();
  }
  // 解析某个目录 id 的名字：成功结果缓存，失败不缓存（下次还能重试）
  const gyDirInfoCache = new Map();
  async function gyDirInfo(dirId) {
    const id = String(dirId || '');
    if (!id) return { ok: true, name: '全部文件（顶层）' };
    const hit = gyDirInfoCache.get(id);
    if (hit) return hit;
    for (const path of ['/userres/v1/file/get_file_detail', '/nd.bizuserres.s/v1/file/get_file_detail']) {
      try {
        const r = await gyPost(path, { fileId: id });
        if (!r.ok || !isSuccess(r.payload, r)) continue;
        const info = { ok: true, name: gyFindDirName(r.payload) };
        gyDirInfoCache.set(id, info);
        return info;
      } catch {}
    }
    return { ok: false, name: '' };
  }
  // 「存放位置」的展示口径：未选目标＝页面当前目录（名字解析出来再替换成真名）；选了目标＝用户选的名字
  function gyTargetDescriptor(chosen, pid, dirName) {
    const p = String(pid || '');
    if (!p) return { name: '全部文件（顶层）', implicit: !chosen };
    return { name: String(dirName || (chosen ? '已选目录（未命名）' : '页面当前目录')), implicit: !chosen };
  }

  async function gyDetailMd5(fileId) {
    const diag = [];
    for (const path of ['/userres/v1/file/get_file_detail', '/nd.bizuserres.s/v1/file/get_file_detail']) {
      try {
        const r = await gyPost(path, { fileId: String(fileId) });
        if (!r.ok) { diag.push(`${path} HTTP ${r.status}`); continue; }
        const p = (r.payload && (r.payload.data || r.payload)) || {};
        let md5 = gyFindMd5(p);
        if (md5) return md5;
        // fileInfo 有时是 JSON 字符串，parse 再扫一遍
        if (typeof p.fileInfo === 'string' && p.fileInfo.trim().startsWith('{')) {
          const fi = parse(p.fileInfo);
          if (fi && typeof fi === 'object') {
            md5 = gyFindMd5(fi);
            if (md5) return md5;
            diag.push(`fileInfo(str) keys=[${Object.keys(fi).join(',')}]`);
            continue;
          }
        }
        const fi = p.fileInfo && typeof p.fileInfo === 'object' ? p.fileInfo : null;
        diag.push(`${path} keys=[${Object.keys(p).join(',')}]`
          + (fi ? ` fileInfo.keys=[${Object.keys(fi).join(',')}]` : '')
          + ` hex=[${gyHexFields(p).join(',')}]`);
      } catch (e) { diag.push(`${path} ${e.message}`); }
    }
    for (const path of ['/nd.bizuserres.s/v1/get_res_download_url', '/userres/v1/get_res_download_url']) {
      try {
        const r = await gyPost(path, { fileId: String(fileId) });
        if (!r.ok) { diag.push(`${path} HTTP ${r.status}`); continue; }
        const p = (r.payload && (r.payload.data || r.payload)) || {};
        const md5 = gyFindMd5(p);
        if (md5) return md5;
        diag.push(`${path} code=${getCode(r.payload)} keys=[${Object.keys(p).join(',')}]`);
      } catch (e) { diag.push(`${path} ${e.message}`); }
    }
    gyMd5Diag = diag.join(' | ');
    return '';
  }
  // 诊断用：列出 payload 里所有 32 位 hex 的字段名，看接口到底把 md5 放在哪
  function gyHexFields(obj, depth, out, seen) {
    depth = depth || 0; out = out || []; seen = seen || new WeakSet();
    if (!obj || typeof obj !== 'object' || depth > 3 || seen.has(obj)) return out;
    seen.add(obj);
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && /^[a-fA-F0-9]{32}$/.test(v)) out.push(k);
      else if (v && typeof v === 'object') gyHexFields(v, depth + 1, out, seen);
    }
    return out;
  }
  // 光鸭列表项的 fullParentIds 带完整祖先链（形如 "0,P1,P2"，P2 = 该列表所在目录）。
  // 「点进文件夹会更新 parentId，返回上级却不发请求」时，就用它反推上级目录。
  function gyIdChain(raw) {
    if (raw == null) return [];
    if (Array.isArray(raw)) return raw.map(v => String(v)).filter(Boolean);
    if (typeof raw === 'number') return [String(raw)];
    if (typeof raw === 'string') return (raw.match(/[0-9]{6,}/g) || []).map(String);
    return [];
  }
  function gyAncestorGuesses(pid, items) {
    const fromList = (list) => {
      if (!Array.isArray(list) || !list.length) return [];
      const chains = [];
      for (const x of list) {
        const ids = gyIdChain(x && x.fullParentIds).filter(v => v !== '0');
        if (!ids.length) continue;
        const at = String(pid || '') ? ids.indexOf(String(pid)) : -1;
        chains.push(at > 0 ? ids.slice(0, at) : ids);
      }
      if (!chains.length) return [];
      let common = chains[0];
      for (const c of chains.slice(1)) {
        let n = 0;
        while (n < common.length && n < c.length && common[n] === c[n]) n++;
        common = common.slice(0, n);
        if (!common.length) break;
      }
      return common.filter(v => String(v) !== String(pid)).reverse();   // 由近到远
    };
    // 优先当前归一化结果，再看最近原始响应；历史列表按“同 pid 优先”，
    // 避免把多个无关目录的祖先链混在一起求公共前缀后反而全部丢失。
    for (const list of [items, GY.pageList]) {
      const got = fromList(list);
      if (got.length) return got;
    }
    if (Array.isArray(GY.pageLists)) {
      for (const entry of GY.pageLists) {
        if (entry && String(entry.pid || '') === String(pid)) {
          const got = fromList(entry.list);
          if (got.length) return got;
        }
      }
      for (const entry of GY.pageLists) {
        const got = fromList(entry && entry.list);
        if (got.length) return got;
      }
    }
    return [];
  }
  async function gyReadTree(pid, picked, onLog) {
    const out = [];
    const LIMIT = 2000;
    let fallbackUsed = false;
    // 失败时用来说清「到底卡在哪一步」：目录里有没有条目、勾选名匹配到几项、进去的文件夹各有几项
    const diag = { pid: String(pid || ''), level0: -1, matched: -1, picked: picked ? [...picked] : [], dirs: [], tried: [], url: gyLocationInfo() };
    GY.lastReadDiag = diag;
    const walk = async (id, prefix, depth, noFilter) => {
      if (depth > 6 || out.length > LIMIT) return;
      // 0 层重试：刚秒存完，服务端的目录列表可能还没刷出来（表现为「读取→目录无文件」）
      const items = await gyListItems(id, depth === 0 ? ((picked && picked.size) ? CONFIG.guangya.listRetries : 1) : 1);
      if (depth === 0) { diag.level0 = items.length; diag.sample = items.slice(0, 10).map(x => x.name); }
      if (depth > 0) {
        diag.dirs.push({ name: prefix, count: items.length });
        if (onLog) onLog(`  ↳ ${prefix}：${items.length} 项`);
      }
      let visible = items;
      if (depth === 0 && picked && picked.size && !noFilter) visible = items.filter(x => pickedHit(picked, x.name));
      if (depth === 0 && picked && picked.size) diag.matched = visible.length;
      // 勾了东西却一项都匹配不上：多半是 pid 和页面当前目录不一致（页面缓存/导入目标串了）
      if (depth === 0 && picked && picked.size && !visible.length && !fallbackUsed) {
        fallbackUsed = true;
        const pageHit = gyPageListHit(picked);
        if (pageHit) {
          if (pageHit.parentId) GY.parentId = String(pageHit.parentId);   // 勾选项所在那一层＝页面当前目录
          if (onLog) onLog(`  ↳ 页面列表里匹配到「${pageHit.name}」（${pageHit.isDir ? '文件夹' : '文件'}），改用它定位`);
          const before = out.length;
          if (pageHit.isDir && pageHit.id) {
            await walk(pageHit.id, prefix ? prefix + '/' + pageHit.name : pageHit.name, 0, true);
          } else if (pageHit.parentId) {
            await walk(pageHit.parentId, prefix, depth, false);
          }
          diag.tried.push(`page:${pageHit.parentId || pageHit.id}`);
          if (out.length > before) return;   // 有收获就收工；没收获继续试上级，不能一条道走到黑
        }
        // 页面面包屑是页面自己认为的当前目录：按路径逐级下钻，拿到真实 id 再读
        const crumb = await gyResolveBreadcrumb(id, onLog);
        if (crumb && crumb.id != null) {
          diag.tried.push(`crumb:${crumb.id}`);
          if (String(crumb.id) !== String(id)) {
            GY.parentId = String(crumb.id);
            const before = out.length;
            await walk(crumb.id, prefix, 0, false);
            if (out.length > before) return;
          }
        }
        // 地址是“全部文件”根视图：返回上级后页面吃缓存、URL 无 id、面包屑也可能不渲染，
        // 直接用根目录验证勾选名；只有真的读到结果才结束，避免盲信路由。
        if (gyIsAllFilesRoute()) {
          diag.tried.push('route-root');
          if (onLog) onLog('  ↳ 地址栏是「全部文件」根视图，改用根目录查找勾选项');
          const before = out.length;
          await walk('', prefix, 0, false);
          if (out.length > before) {
            GY.parentId = '';   // 地址已在“全部文件”根视图且确实读到结果，纠正陈旧子目录 id
            if (GY.onParentChange) GY.onParentChange();
            return;
          }
        }
        // 地址栏里的长 ID 是另一条线索：页面吃缓存不发请求时，URL 路由可能已经切到新目录
        for (const uid of gyUrlIdCandidates(id).slice(0, 3)) {
          let urlItems = null;
          try { urlItems = await gyListItems(uid, 1); } catch { diag.tried.push(`url:${uid}:err`); continue; }
          diag.tried.push(`url:${uid}:${urlItems.length}`);
          if (!urlItems.some(x => pickedHit(picked, x.name))) continue;
          if (onLog) onLog(`  ↳ 地址栏 id ${uid} 下匹配到勾选项，改读它`);
          GY.parentId = String(uid);
          const before = out.length;
          await walk(uid, prefix, 0, false);
          if (out.length > before) return;
        }
        // 「点进文件夹 → 返回上级」时页面不发 get_file_list，GY.parentId 会停在子目录；
        // 先问详情接口要上级 id，再按 fullParentIds 反推，逐个试，找到勾选项就改读那里
        const guesses = [];
        try { const p0 = await gyParentOf(id); if (p0) guesses.push(p0); } catch {}
        for (const g of gyAncestorGuesses(id, items)) if (!guesses.includes(String(g))) guesses.push(String(g));
        for (const anc of guesses.slice(0, 3)) {
          let cand = null;
          try { cand = await gyListItems(anc, 1); } catch { diag.tried.push(`anc:${anc}:err`); continue; }
          diag.tried.push(`anc:${anc}:${cand.length}`);
          if (!cand.some(x => pickedHit(picked, x.name))) continue;
          if (onLog) onLog(`  ↳ 当前目录 id 已过期（返回上级没发请求），改用上级 ${anc}`);
          GY.parentId = String(anc);
          const before = out.length;
          await walk(anc, prefix, 0, false);
          if (out.length > before) return;
        }
        if (guesses.length && onLog) onLog(`  ↳ 上级 ${guesses.slice(0, 3).join('、')} 里也没找到勾选项`);
        const hit = await gyLocateByName(picked, onLog);
        if (hit && String(hit.id) !== String(id)) {
          // 命中的目录/文件所在那一层，就是页面真正显示的目录；回写后下次不再走这条慢路
          if (hit.parentId != null && String(hit.parentId) !== String(id)) {
            GY.parentId = String(hit.parentId);
            if (onLog) onLog(`  ↳ 页面当前目录应为 ${hit.parentId || '根目录'}，已纠正`);
          }
          if (onLog) onLog(`  ↳ 勾选项不在「${id || '根目录'}」下，按名字定位到「${hit.name}」，改读它`);
          const before = out.length;
          if (hit.isDir) await walk(hit.id, prefix ? prefix + '/' + hit.name : hit.name, 0, true);
          else await walk(hit.id, prefix, depth, false);
          if (out.length > before) return;
        }
      }
      for (const x of visible) {
        if (x.isDir) {
          if (!picked || !picked.size) continue;
          try {
            await walk(x.fileId, prefix ? prefix + '/' + x.name : x.name, depth + 1);
          } catch (e) {
            if (onLog) onLog(`  ↳ ${x.name} 打不开：${e.message}`);
          }
          continue;
        }
        if (!x.size) continue;
        out.push({
          name: x.name,
          size: x.size,
          gcid: x.gcid,
          md5: x.md5 || '',
          fileId: x.fileId,
          path: prefix ? prefix + '/' + x.name : x.name,
        });
        if (out.length % 20 === 0 && onLog) onLog(`  已读到 ${out.length} 个文件…`);
      }
    };
    await walk(pid, '', 0);
    return out;
  }
  async function gyFillMd5(items, onProgress) {
    let ok = 0, fail = 0;
    for (let i = 0; i < items.length; i++) {
      if (items[i].md5) { ok++; continue; }
      try {
        const md5 = await gyDetailMd5(items[i].fileId);
        if (md5) { items[i].md5 = md5; ok++; } else fail++;
      } catch { fail++; }
      if (onProgress && (i + 1) % 10 === 0) onProgress(i + 1, items.length, ok);
      await sleepJ(120);
    }
    return { ok, fail };
  }

  // ===== 光鸭秒传导入：双通道实现 =====
  // 两条秒传路径：
  //   MD5  : token body.res={md5,fileSize} → code 156 直接命中
  //   GCID : tokenBody.res={fileSize}(不放指纹) → 拿 taskId → check_can_flash_upload({taskId,gcid}) → data.canFlashUpload===true 命中
  function gyNormalizeMd5(v) {
    const s = String(v || '').trim().replace(/^["']|["']$/g, '').toLowerCase();
    return /^[a-f0-9]{32}$/.test(s) ? s : '';
  }
  function gyIsInstantHit(payload) {
    const c = getCode(payload);
    if (c === 156) return true;
    return /上传已完成|秒传成功|upload completed|already uploaded/i.test(getMsg(payload).trim());
  }
  // 解析本条真正要用的 parentId：条目显式值 > 用户选定目录 > 页面捕获
  // 注意：条目显式空串 '' 也视为"有效值"（=根目录），不能被页面捕获值覆盖
  function gyResolveParentId(item) {
    if (item && item.parentId != null && item.parentId !== undefined) return String(item.parentId);
    if (GY.targetChosen) return String(GY.targetParentId || '');
    return String(GY.parentId || '');
  }
  // 光鸭令牌接口（Step1）的「额度类」拒绝：172 上传流量超限 / 173 上传文件大小超过限制。
  // 2026-12-19 那批 195 条实测：不是按文件打死的硬限额——同一文件两次尝试会在 172↔173 之间变，
  // 1s 重试也有 16 条直接过 → 更像账号级额度预检的瞬时拒绝，值得拉长间隔多试几次。
  const GY_QUOTA_RETRY_DELAYS = [3000, 5000, 5000, 8000];   // 172/173 专用退避（ms）：重试 4 次，含首试共 5 次尝试（2.4.36 加一档 8s，挽回偶发 172 用尽）
  const GY_DOWNSHIFT_COOLDOWN_MS = 10000;             // 额度拒绝降并发的最短间隔（ms），避免一会就一路降到 1
  function gyQuotaCode(err) {
    const m = /^Step1 (172|173)\b/.exec(String((err && err.message) || ''));
    return m ? m[1] : '';
  }
  // 2026-12-19 实测（无更高单文件额度的账号）：<=10GiB 的 169 条全过、>10GiB 的 26 条全 173；
  // 单文件上限属于账号/会员等级（会员额度更高）→ 发请求前绝不按大小拦截；只有服务端 Step1 真的返回 173 +
  // 「上传文件大小超过限制」且文件 >10GiB（非会员实测参考线）时，才判定为超限：单次即停、不再退避重试、不降并发
  const GY_OVERSIZE_REF_BYTES = 10 * 1024 * 1024 * 1024;
  function gyOversizeRejected(err) {
    const t = String((err && err.message) || '');
    if (!/^Step1 173\b/.test(t) || !/上传文件大小超过限制/.test(t)) return 0;
    const m = /fileSize=(\d+)/.exec(t);
    const sz = m ? Number(m[1]) : 0;
    return sz > GY_OVERSIZE_REF_BYTES ? sz : 0;
  }
  // 172 流量超限降并发后的「试探回升」：不再一降到底、整批趴在并发 1
  // 距上次 172 满冷却时间、且连续成功达到阈值后回升 1 档；再次撞 172 时阈值翻倍，避免反复试探
  const GY_RAMP_MIN_OK = 25;
  const GY_RAMP_MAX_NEED = 200;
  const GY_RAMP_COOLDOWN_MS = 15000;
  function gyNextRampNeed(need) { return Math.min(Math.max(Number(need) || 0, GY_RAMP_MIN_OK) * 2, GY_RAMP_MAX_NEED); }
  function gyRampNeedAfterDown(need, wasRamped) { return wasRamped ? gyNextRampNeed(need) : need; }   // 只有「回升后再次撞 172」才翻倍；初始连续降档不抬高门槛
  function gyCanRampUp(concNow, concMax, okStreak, need, sinceDownMs) {
    return concNow < concMax && okStreak >= need && sinceDownMs >= GY_RAMP_COOLDOWN_MS;
  }

  // Step1 申请 token。GCID 分支 res 只放 fileSize；MD5 分支放 {md5,fileSize}
  async function gyToken(item) {
    const md5 = gyNormalizeMd5(item.md5);
    const gcid = String(item.gcid || '').trim().toUpperCase();
    const fileSize = Number(item.size) || 0;
    if (!(fileSize > 0)) throw new Error('缺少文件大小（size 为空或 0），无法申请上传令牌');
    const body = {
      capacity: CONFIG.guangya.capacity,
      res: gcid ? { fileSize } : { md5, fileSize },
      name: String(item.name || 'file'),
      parentId: gyResolveParentId(item),
    };
    if (DEBUG) console.log(LOG_PREFIX, '[诊断] Step1 请求体:', JSON.stringify(body));
    const r = await gyPost(CONFIG.guangya.tokenPath, body);
    if (DEBUG) console.log(LOG_PREFIX, '[诊断] Step1 响应:', JSON.stringify(r.payload));
    if (!r.ok) throw new Error(`Step1 HTTP ${r.status}`);
    if (gyIsInstantHit(r.payload)) return { instant: true, via: gcid ? 'gcid' : 'md5' };
    if (!isSuccess(r.payload, r)) {
      const c = getCode(r.payload);
      // 112 参数错误类：把请求摘要带在错误里，一眼看出是 size、parentId 还是 capacity 的问题
      const extra = /^112$/.test(String(c)) ? `（摘要：capacity=${body.capacity} · fileSize=${fileSize} · name ${String(body.name || '').length} 字 · parentId=${body.parentId === '' ? '空' : body.parentId}）`
        : /^173$/.test(String(c)) ? `（fileSize=${fileSize} 字节 ≈ ${(fileSize / 1073741824).toFixed(2)} GiB）` : '';
      throw new Error(`Step1 ${c}: ${getMsg(r.payload)}${extra}`);
    }
    const id = findFirst(r.payload, ['taskId', 'task_id', 'taskID']);
    if (!id) throw new Error('Step1 未返回 taskId');
    return { taskId: String(id), gcid, md5, via: gcid ? 'gcid' : 'md5' };
  }
  // 满血通道：/userres/v1/check_can_flash_upload { taskId, gcid, cid }
  // 命中特征：data.taskId 存在（新任务 ID）或 data.canFlashUpload=true
  async function gyCheckFlashFull(taskId, gcid, cid) {
    const r = await gyPost(CONFIG.guangya.flashFullPath, {
      taskId: String(taskId),
      gcid: String(gcid || '').toUpperCase(),
      cid: String(cid || ''),
    });
    if (DEBUG) console.log(LOG_PREFIX, '[诊断] check(满血 gcid+cid) 响应:', JSON.stringify(r.payload));
    if (!r.ok) throw new Error(`flash HTTP ${r.status}`);
    if (!isSuccess(r.payload, r)) throw new Error(`flash ${getCode(r.payload)}: ${getMsg(r.payload)}`);
    const can = findFirst(r.payload, ['canFlashUpload', 'can_flash_upload']);
    if (can === true || can === 'true' || can === 1 || can === '1') return { hit: true };
    const newTaskId = findFirst(r.payload, ['taskId', 'task_id']);
    // 满血接口命中时会返回一个新的 taskId（用于后续入库）
    if (newTaskId && String(newTaskId) !== String(taskId)) return { hit: true, newTaskId: String(newTaskId) };
    return { hit: false };
  }
  // 兼容通道：/nd.bizuserres.s/v1/check_can_flash_upload { taskId, gcid }
  async function gyCheckFlashGcidOnly(taskId, gcid) {
    const r = await gyPost(CONFIG.guangya.flashPath, { taskId: String(taskId), gcid: String(gcid || '').toUpperCase() });
    if (DEBUG) console.log(LOG_PREFIX, '[诊断] check(仅 gcid) 响应:', JSON.stringify(r.payload));
    if (!r.ok) throw new Error(`flash HTTP ${r.status}`);
    if (!isSuccess(r.payload, r)) throw new Error(`flash ${getCode(r.payload)}: ${getMsg(r.payload)}`);
    const can = findFirst(r.payload, ['canFlashUpload', 'can_flash_upload']);
    return can === true || can === 'true' || can === 1 || can === '1';
  }
  async function gyDeleteTask(taskId) {
    try { await gyPost(CONFIG.guangya.deleteTaskPath, { taskIds: [String(taskId)] }); return; } catch {}
    try { await gyPost(CONFIG.guangya.deleteTaskPathAlt, { taskIds: [String(taskId)] }); } catch {}
  }
  async function gyImportOne(item) {
    const md5 = gyNormalizeMd5(item.md5);
    const gcid = String(item.gcid || '').trim().toUpperCase();
    const cid = String(item.cid || '').trim();
    if (!md5 && !gcid) {
      return { ok: false, name: item.name, reason: '无指纹：JSON 里 md5 和 gcid 都为空。请回迅雷页重新「读取勾选文件/目录」补全' };
    }
    const t = await gyToken(item);
    if (t.instant) return { ok: true, via: t.via || 'md5', name: item.name };

    // GCID 通道失败后，如果条目还带 MD5，再试一次 MD5 分支：
    // 仅 gcid 通道对迅雷文件不可用；光鸭↔123 的 MD5 通道可兜底一部分带 MD5 的条目。
    const tryMd5Fallback = async () => {
      if (!md5) return null;
      try {
        const tm = await gyToken({ ...item, gcid: '' });
        if (tm.instant) return { ok: true, via: 'md5', name: item.name };
        if (tm.taskId) await gyDeleteTask(tm.taskId);
      } catch (err) {
        warn('MD5 兜底失败', item.name, err.message);
      }
      return null;
    };

    if (gcid) {
      // 诊断用：满血通道到底返回了什么。以前通道报错会被悄悄吞掉，
      // 最终却报"库里没有"，看起来像脚本判错；现在把真实状态带进失败原因。
      let fullState = cid ? 'miss' : 'skip';   // hit / miss / err / skip
      let fullErr = '';
      // ① 满血通道：gcid + cid 齐全
      if (cid) {
        try {
          const rFull = await gyCheckFlashFull(t.taskId, gcid, cid);
          if (rFull.hit) return { ok: true, via: 'gcid+cid', name: item.name, taskId: rFull.newTaskId || t.taskId };
          fullState = 'miss';
        } catch (err) {
          fullState = 'err';
          fullErr = err.message;
          warn('满血通道失败，回退仅 gcid', item.name, err.message);
        }
      }
      const diagTail = `｜满血=${fullState}${fullErr ? '（' + fullErr + '）' : ''}｜gcid=${gcid.slice(0, 10)}…｜cid=${cid ? cid.length + '位' : '无'}`;
      // ② 兼容通道：仅 gcid（兜底，当前对迅雷文件不可用）
      try {
        const hit = await gyCheckFlashGcidOnly(t.taskId, gcid);
        if (hit) return { ok: true, via: 'gcid', name: item.name };
      } catch (err) {
        await gyDeleteTask(t.taskId);
        const md5Hit = await tryMd5Fallback();
        if (md5Hit) return md5Hit;
        return { ok: false, name: item.name, reason: `GCID 秒传检测失败：${err.message}${diagTail}` };
      }
      await gyDeleteTask(t.taskId);
      const md5Hit = await tryMd5Fallback();
      if (md5Hit) return md5Hit;
      // 结论要分开：是"库里确实没有"，还是"通道报错没判成"，还是"压根没走满血"
      const verdict = fullState === 'miss'
        ? 'GCID+CID 与仅 GCID 均未命中：光鸭库里没有该文件（满血通道明确返回未命中）'
        : fullState === 'err'
          ? '满血通道报错，未完成判定（不是"库里没有"，先看错误原因）'
          : '缺 cid，只走了仅 GCID 兼容通道（对迅雷文件本来就不通）';
      return { ok: false, name: item.name, reason: verdict + diagTail };
    }

    return { ok: false, name: item.name, reason: 'MD5 秒传未命中：光鸭库里没有该 md5（需真实上传，本脚本不做）' };
  }
  function normalizeJson(raw) {
    let d = raw;
    if (typeof raw === 'string') {
      const t = raw.trim();
      const linkRows = parseFsLinkText(t);
      if (linkRows) {
        if (!linkRows.length) {
          throw new Error('识别到秒传链接，但没有 32 位 hex 指纹：V2/Base62 链接本脚本不解码，请改用 JSON');
        }
        return linkRows;
      }
      d = parse(t);
    }
    if (!d) throw new Error('JSON 解析失败');
    // 通用格式（第三方秒传工具）的公共前缀：对方导出时 path 是相对短路径，
    // 前缀单独放在 commonPath。反向导入时补回，且不重复拼接。
    const cp = (!Array.isArray(d) && d && d.commonPath)
      ? String(d.commonPath).replace(/^\/+|\/+$/g, '') : '';
    // 官方导出的 etag 可能是 Base62，靠这个开关判断
    const useB62 = Boolean(!Array.isArray(d) && d && d.usesBase62EtagsInExport === true);
    if (!Array.isArray(d)) d = d.files || d.items || d.list || d.data || [d];
    if (!Array.isArray(d)) throw new Error('未找到文件数组');
    return d.filter(x => x && typeof x === 'object').map(x => {
      const rel = String(x.path || x.filePath || '').replace(/^\/+/, '');
      const full = (cp && rel && !rel.startsWith(cp + '/')) ? cp + '/' + rel : rel;
      return {
        // 123 导出的条目只有 path（相对路径），文件名取末段
        name: String(x.name || x.fileName || x.file_name
          || (full ? full.split('/').pop() : '')).trim(),
        path: full,
        size: Number(x.size || x.fileSize || x.file_size || 0),
        // etag 可能是 32 位 hex，也可能是 Base62（官方导出），统一还原成 hex
        md5: etagToHex(String(x.md5 || x.md5_checksum || x.fileMd5 || x.file_md5 || x.etag || ''), useB62),
        gcid: String(x.gcid || x.GCID || x.hash || ''),
        cid: String(x.cid || x.CID || ''),
        parentId: x.parentId != null ? String(x.parentId) : undefined,
      };
    }).filter(x => x.name);
  }

  // ============================================================
  // 请求头 hook（按站点分别安装）
  // ============================================================
  if (SITE === 'xunlei') {
    const oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u, ...r) {
      this.__xlUrl = String(u || '');
      if (/drive\/v1\/files/.test(this.__xlUrl)) {
        this.addEventListener('load', () => {
          try { xlIngest(this.responseText || '', this.__xlUrl); } catch {}
        });
      }
      return oo.call(this, m, u, ...r);
    };
    const of = window.fetch;
    if (of) window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const res = await of.apply(this, arguments);
      if (/drive\/v1\/files/.test(url) && res && res.clone) {
        res.clone().text().then(t => xlIngest(t, url)).catch(() => {});
      }
      return res;
    };
  }
  if (SITE === 'guangya') {
    const oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u, ...r) {
      this.__gyUrl = String(u || '');
      if (/guangyapan\.com/i.test(this.__gyUrl) && /get_file_list/.test(this.__gyUrl)) {
        this.addEventListener('load', () => {
          try { gyRememberList(h3Json(this.responseText || '{}')); } catch {}
        });
      }
      return oo.call(this, m, u, ...r);
    };
    const oh = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
      if (/guangyapan\.com/i.test(this.__gyUrl || '')) gyCaptureHeaders({ [k]: v });
      return oh.call(this, k, v);
    };
    const os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (b) {
      if (/get_file_list/.test(this.__gyUrl || '')) { gyCaptureParent(b); GY.pageListPid = String(GY.parentId || ''); }
      return os.call(this, b);
    };
    const of = window.fetch;
    if (of) window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (/guangyapan\.com/i.test(url)) {
        gyCaptureHeaders(input && input.headers);
        gyCaptureHeaders(init && init.headers);
        if (/get_file_list/.test(url)) gyCaptureParent(init && init.body);
      }
      const res = await of.apply(this, arguments);
      if (/get_file_list/.test(url) && res && res.clone) {
        res.clone().text().then(t => { try { gyRememberList(h3Json(t)); } catch {} }).catch(() => {});
      }
      return res;
    };
  }

  // ============================================================
  // UI
  // ============================================================
  const UI = {};
  function buildShell(title, inner) {
    // 清理旧版本/重复实例残留的面板，避免叠在一起
    document.querySelectorAll('#pfh, #gyfi').forEach(n => n.remove());
    const css = document.createElement('style');
    css.textContent = `
      #pfh{position:fixed;right:16px;top:16px;width:440px;max-height:88vh;z-index:99999;
        background:#1e1e2e;color:#e0e0e6;border:1px solid #45475a;border-radius:14px;
        box-shadow:0 14px 40px rgba(0,0,0,.45);font:13px/1.55 "Microsoft YaHei",sans-serif;
        display:flex;flex-direction:column;overflow:hidden}
      #pfh .hd{padding:11px 13px;background:#181825;border-bottom:1px solid #313244;font-weight:600;
        display:flex;justify-content:space-between;align-items:center}
      #pfh .hd button{background:#313244;color:#cdd6f4;border:1px solid #45475a;border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px}
      #pfh .body{overflow:auto;padding:10px 13px;flex:1}
      #pfh label{display:block;margin:8px 0 4px;color:#a6adc8;font-size:12px}
      #pfh textarea,#pfh input:not([type=checkbox]){width:100%;box-sizing:border-box;background:#11111b;color:#cdd6f4;
        border:1px solid #45475a;border-radius:8px;padding:7px;font:12px/1.5 Consolas,monospace;resize:vertical}
      #pfh .row{display:flex;gap:6px;align-items:center;margin:8px 0;flex-wrap:wrap}
      #pfh .hint a{color:#89b4fa;text-decoration:none;border-bottom:1px dashed #89b4fa}
      #pfh button.act{background:#89b4fa;color:#11111b;border:1px solid #89b4fa;border-radius:8px;padding:7px 11px;cursor:pointer;font-size:12px;font-weight:600}
      #pfh button.act:disabled{opacity:.5;cursor:not-allowed}
      #pfh button.gh{background:#313244;color:#cdd6f4;border:1px solid #45475a;border-radius:8px;padding:7px 10px;cursor:pointer;font-size:12px}
      #pfh .stat{padding:7px 9px;background:#11111b;border:1px solid #313244;border-radius:8px;margin:8px 0;font-size:12px;color:#bac2de}
      #pfh .log{font:11px/1.6 Consolas,monospace;white-space:pre-wrap;word-break:break-all;background:#11111b;
        border:1px solid #313244;border-radius:8px;padding:8px;max-height:220px;overflow:auto}
      #pfh .ok{color:#a6e3a1}#pfh .bad{color:#f38ba8}#pfh .warnc{color:#f9e2af}
      #pfh .chk{display:flex !important;align-items:center;gap:6px;margin:4px 0 !important;cursor:pointer}
      #pfh .chk input{width:14px !important;min-width:14px;flex:0 0 14px;margin:0;accent-color:#89b4fa}
      #pfh .item{border-bottom:1px solid #313244;padding:6px 0;display:flex !important;gap:7px;align-items:flex-start;
        width:100%;box-sizing:border-box;color:#e0e0e6;margin:0}
      #pfh .item input[type=checkbox]{width:15px !important;min-width:15px;flex:0 0 15px;margin:2px 0 0;accent-color:#89b4fa}
      #pfh .item .meta{flex:1;min-width:0;overflow:hidden}
      #pfh .item .nm{font-weight:600;word-break:break-all}
      #pfh .item .sub{font-size:11px;color:#7f849c;word-break:break-all}
      #pfh .rows{max-height:300px;overflow:auto;border-top:1px solid #313244;margin-top:2px}
      #pfh .hint{font-size:11px;color:#7f849c;margin:4px 0}
      #pfh details.adv{margin:8px 0 4px;border-top:1px dashed #313244;padding-top:6px}
      #pfh details.adv summary{cursor:pointer;color:#7f849c;font-size:11px;list-style:none;user-select:none}
      #pfh details.adv summary::-webkit-details-marker{display:none}
      #pfh details.adv summary::before{content:"▸ ";color:#6c7086}
      #pfh details.adv[open] summary::before{content:"▾ "}
      #pfh details.adv summary:hover{color:#bac2de}
      #pfh .dirrow{padding:5px 7px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:6px;font-size:12px;
        border:1px solid transparent;transition:background .15s,border-color .15s}
      #pfh .dirrow:hover{background:#2a2b3d}
      #pfh .dirrow .dir-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      #pfh .dirrow.sel{background:#1e3a2a;color:#a6e3a1;border-color:#a6e3a1}
      #pfh .dirrow.sel .dir-name::before{content:"✓ ";font-weight:700}
      #pfh .dirrow .pick{background:#89b4fa;color:#11111b;border:1px solid #89b4fa;border-radius:6px;
        padding:2px 8px;cursor:pointer;font-size:11px;font-weight:600}
      #pfh .dirrow.sel .pick{background:#a6e3a1;border-color:#a6e3a1}
      #pfh .crumb-btn{background:#313244;color:#cdd6f4;border:1px solid #45475a;border-radius:6px;padding:3px 7px;cursor:pointer;font-size:11px}
      #pfh.min{width:auto;max-width:calc(100vw - 32px)}
      #pfh.min .body{display:none}
      #pfh.min .hd{border-bottom:0;border-radius:14px}
    `;
    document.head.appendChild(css);
    const el = document.createElement('div');
    el.id = 'pfh';
    el.innerHTML = `<div class="hd"><span>${esc(title)} <span style="font-size:10px;font-weight:400;color:#7f849c">v${esc(SCRIPT_VERSION)}</span></span><button id="pfh-min">−</button></div><div class="body">${inner}</div>`;
    document.body.appendChild(el);
    const minBtn = el.querySelector('#pfh-min');
    const setMin = (on) => {
      el.classList.toggle('min', on);
      minBtn.textContent = on ? '+' : '−';
      minBtn.title = on ? '展开面板' : '折叠面板';
    };
    minBtn.onclick = () => setMin(!el.classList.contains('min'));
    // 默认折叠：进网盘只留一条小标题，展开后才显示面板内容
    setMin(true);
    UI.root = el;
    UI.body = el.querySelector('.body');
    return el;
  }
  function logLine(text, cls = '') {
    if (!UI.log) return;
    const d = document.createElement('div');
    if (cls) d.className = cls;
    d.textContent = text;
    UI.log.appendChild(d);
    UI.log.scrollTop = UI.log.scrollHeight;
  }

  // ---------- 迅雷面板 ----------
  function shortHash(v, keep = 6) {
    const s = String(v || '');
    if (!s) return '';
    return s.length <= keep * 2 ? s : `${s.slice(0, keep)}…${s.slice(-4)}`;
  }
  // 长任务互斥：正在跑的时候再点别的按钮，只会把结果覆盖掉/重复跑一遍，所以直接拒绝
  function xlLock(label) {
    if (XL.busy) { logLine(`正在「${XL.busy}」中，等它结束再操作（别重复点）`, 'warnc'); return false; }
    XL.busy = label;
    return true;
  }
  function xlUnlock() { XL.busy = ''; }

  // 「补算缺失的 CID」按钮兼作停止/继续：跑的时候点它是停止，停下来后它变成继续
  function xlSetCidButton() {
    if (!UI.body) return;
    const btn = UI.body.querySelector('#pfh-bandwidth');
    if (!btn) return;
    btn.textContent = XL.cidRunning ? '停止补算' : (XL.cidPaused ? '继续补算' : '补算缺失的 CID');
  }
  function xlCidMissing() {
    return XL.files.some(f => { const e = xlExtract(f); return e.gcid && !e.cid; });
  }
  // 保存进度是为了「页面被刷新/关掉」后还能接着算：只剩缺 cid 的条目和已算好的 cid，
  // 恢复后点「继续补算」只跑剩下的。验证码过期已经能自动换新 token（见 xlRefreshCaptchaToken），不再需要手动刷新。
  function saveXlProgress() {
    try {
      if (!XL.files.length || !xlCidMissing()) { storeSet(XL_PROGRESS_KEY, null); return; }
      storeSet(XL_PROGRESS_KEY, {
        at: Date.now(),
        parentId: XL.parentId,
        files: XL.files,
        checked: Array.from(XL.checked),
      });
    } catch {}
  }
  function restoreXlProgress() {
    let p = null;
    try { p = storeGet(XL_PROGRESS_KEY, null); } catch {}
    if (typeof p === 'string') { try { p = parse(p); } catch { p = null; } }
    if (!p || !Array.isArray(p.files) || !p.files.length) return false;
    if (Date.now() - Number(p.at || 0) > 24 * 3600 * 1000) {
      try { storeSet(XL_PROGRESS_KEY, null); } catch {}
      return false;
    }
    XL.files = p.files;
    XL.parentId = String(p.parentId || XL.parentId || '');
    XL.checked = new Set(Array.isArray(p.checked) ? p.checked : []);
    if (!XL.checked.size) XL.checked = new Set(XL.files.map(x => xlExtract(x).id + '|' + String(x.name || '')));
    XL.cidPaused = xlCidMissing();
    XL.cidPauseReason = XL.cidPaused ? 'restored' : '';
    renderXunlei();
    if (XL.cidPaused) {
      const files = XL.files.map(xlExtract);
      const cid = files.filter(f => f.cid).length;
      logLine(`已恢复上次未完成的列表：${files.length} 个文件，${cid} 个有 cid。点「继续补算」继续。`, 'warnc');
    }
    return true;
  }

  function renderXunlei() {
    if (!UI.list) return;
    const files = XL.files.map(xlExtract);
    const nG = files.filter(f => f.gcid).length;
    const nC = files.filter(f => f.cid).length;
    UI.stat.innerHTML = `文件 ${files.length} 个 · gcid ${nG} · cid ${nC}`;
    if (!files.length) {
      UI.list.innerHTML = '<div class="hint">还没读取。在迅雷页面勾选文件/文件夹后，点上方「读取勾选文件/目录」。</div>';
      return;
    }

    // 默认只列"有问题"的（缺 gcid 或 缺 cid）；全 OK 就只给一行摘要，不铺满面板
    const bad = [];
    files.forEach((f, i) => { if (!f.gcid || !f.cid) bad.push({ f, i }); });
    const row = ({ f, i }) => {
      const tags = [
        f.gcid ? `<span class="ok" title="gcid ${esc(f.gcid)}">gcid ✓</span>` : '<span class="bad">gcid 缺</span>',
        f.cid ? `<span class="ok" title="cid ${esc(f.cid)}">cid ✓</span>` : '<span class="warnc">cid 缺</span>',
      ].join(' · ');
      return `
      <label class="item">
        <input type="checkbox" data-xl-i="${i}" ${XL.checked.has(f.id + '|' + f.name) ? 'checked' : ''}>
        <span class="meta">
          <span class="nm">${esc(f.name)}</span>
          <span class="sub">${fmtSize(f.size)} · ${tags}${f.gcid ? ` · ${esc(shortHash(f.gcid))}` : ''}</span>
        </span>
      </label>`;
    };

    let html = '';
    const rowsT = rowsToggleLink('data-xl-rows', XL.rowsOpen);
    if (XL.showAll) {
      html = `<div class="hint" style="margin:2px 0 6px">全部 ${files.length} 条`
        + (bad.length ? `（其中 ${bad.length} 条缺指纹）` : '（全部指纹齐全）')
        + ` · <a href="#" data-xl-toggle="1">只看缺指纹的</a>` + rowsT + `</div>`
        + (XL.rowsOpen ? `<div class="rows">${files.map((f, i) => row({ f, i })).join('')}</div>` : '');
    } else if (!bad.length) {
      UI.list.innerHTML = `<div class="hint" style="margin:2px 0 6px">${files.length} 条全部有 gcid + cid，可以直接入队 / 导出`
        + ` · <a href="#" data-xl-toggle="1">显示全部</a></div>`;
      return;
    } else {
      html = `<div class="hint" style="margin:2px 0 6px">${bad.length} 条缺指纹（下面列出）· 其余 ${files.length - bad.length} 条已 OK（仍会被导出/入队）`
        + ` · <a href="#" data-xl-toggle="1">显示全部</a>` + rowsT + `</div>`
        + (XL.rowsOpen ? `<div class="rows">${bad.map(row).join('')}</div>` : '');
    }
    UI.list.innerHTML = html;

    const toggle = UI.list.querySelector('[data-xl-toggle]');
    if (toggle) toggle.onclick = (ev) => { ev.preventDefault(); XL.showAll = !XL.showAll; XL.rowsOpen = true; renderXunlei(); };
    const rowsTL = UI.list.querySelector('[data-xl-rows]');
    if (rowsTL) rowsTL.onclick = (ev) => { ev.preventDefault(); XL.rowsOpen = !XL.rowsOpen; renderXunlei(); };
    UI.list.querySelectorAll('input[data-xl-i]').forEach(cb => {
      cb.onchange = () => {
        const f = files[Number(cb.dataset.xlI)];
        const key = f.id + '|' + f.name;
        if (cb.checked) XL.checked.add(key); else XL.checked.delete(key);
      };
    });
  }
  function initXunleiPanel() {
    buildShell('迅雷 · 读 GCID / CID', `
      <div class="stat" id="pfh-stat">等待捕获…</div>
      <div class="row">
        <button class="act" id="pfh-readsel" style="flex:1">读取勾选文件/目录</button>
      </div>
      <div class="hint">在迅雷页面勾选文件或文件夹 → 点上面的按钮。只读勾选项（文件夹自动递归展开），自动补 gcid 并计算 cid。</div>
      <div id="pfh-list"></div>
      <div class="row">
        <button class="act" id="pfh-enqueue">存入队列</button>
        <button class="gh" id="pfh-copy">复制JSON</button>
        <button class="gh" id="pfh-download">导出JSON</button>
        <button class="gh" id="pfh-importbtn">导入JSON</button>
        <button class="gh" id="pfh-clearq">清空队列</button>
      </div>
      <div class="hint">复制 / 导出只导出上面列表里勾选的条目，不会再去迅雷读一遍（要换文件就先点「读取勾选文件/目录」）。</div>
      <div id="pfh-importbox" style="display:none;margin:4px 0">
        <textarea id="pfh-xl-json" rows="5" placeholder='[{"name":"x.mkv","size":123,"gcid":"40位","cid":"40位","path":"剧名/S01/x.mkv"}]'></textarea>
        <div class="row">
          <button class="gh" id="pfh-xl-doimport">解析并存入队列</button>
          <button class="gh" id="pfh-xl-file">选择 JSON 文件</button>
        </div>
        <input id="pfh-xl-fileinput" type="file" accept=".json,.txt" style="display:none">
        <div class="hint">导入会替换当前队列（和「存入队列」一致）。带 gcid+cid 的走满血通道；只有 gcid 的会被提示缺 cid。</div>
      </div>
      <div class="row">
        <button class="gh" id="pfh-opengy">打开光鸭页 →</button>
        <span class="hint" style="margin:0">只有点这个按钮才会跳转，不会自动跳</span>
      </div>
      <div class="hint" id="pfh-queue">队列：加载中…</div>
      <details class="adv">
        <summary>高级 / 备用（一般不用）</summary>
        <div class="row">
          <button class="gh" id="pfh-bandwidth">补算缺失的 CID</button>
        </div>
        <div class="hint">「补算缺失的 CID」＝对已有 gcid 但缺 cid 的条目重算（每个读原文件约 60KB）。跑的时候按钮会变成「停止补算」，停下后变「继续补算」，已算好的 cid 不会丢。验证码失效会自动续期，通常不需要刷新页面。</div>
      </details>
      <div class="hint">秒传要 gcid（40位）+ cid 齐全才走满血通道；缺 cid 时仅 gcid 通道不可用，有 md5 会尝试 MD5 兜底。</div>
      <div class="log" id="pfh-log"></div>
    `);
    UI.list = UI.body.querySelector('#pfh-list');
    UI.stat = UI.body.querySelector('#pfh-stat');
    UI.log = UI.body.querySelector('#pfh-log');
    UI.queue = UI.body.querySelector('#pfh-queue');
    // 跳转光鸭：只在这个按钮被点时发生，入队不会自动跳
    UI.body.querySelector('#pfh-opengy').onclick = () => openGuangyaTab((msg) => logLine(msg, 'ok'));
    const refreshQueue = () => {
      const n = loadQueue().length;
      UI.queue.textContent = `队列：${n} 条${n ? ' · 到光鸭面板「读取队列」' : ''}`;
    };
    UI.body.querySelector('#pfh-readsel').onclick = async (e) => {
      if (!xlLock('读取勾选')) return;
      if (XL.files.length && !confirm(`当前列表已有 ${XL.files.length} 条结果（勾选 ${XL.checked.size} 条）。\n重新读取会覆盖这份结果${XL.files.some(f => xlExtract(f).cid) ? '，已经算好的 cid 也会一起清掉' : ''}。\n\n确定继续？`)) { xlUnlock(); return; }
      e.target.disabled = true;
      try {
        XL.cidPaused = false;
        XL.cidPauseReason = '';
        XL.abort = false;
        xlSetCidButton();
        const res = await xlReadSelectedWithFingerprint((msg) => logLine(msg));
        XL.files = res.files;
        XL.checked = new Set(res.files.map(x => xlExtract(x).id + '|' + String(x.name || '')));
        XL.rowsOpen = false;   // 新一批结果默认收起
        renderXunlei();
        saveXlProgress();
        const withFp = res.files.filter(f => xlExtract(f).gcid).length;
        const withCid = res.files.filter(f => xlExtract(f).cid).length;
        logLine(`读取完成：${res.files.length} 个文件，${withFp} 个有 gcid、${withCid} 个有 cid（本次新增指纹 ${res.changed} 个）`, withFp ? 'ok' : 'bad');
        if (XL.cidPaused) {
          logLine('CID 已暂停：已算好的 cid 已保存；点「继续补算」会继续，验证码会自动续期。', 'warnc');
        } else if (withFp && withCid === withFp) logLine('gcid + cid 齐全 → 走满血秒传通道，点「存入队列」或「复制 JSON」', 'ok');
        else if (withFp) logLine(`有 ${withFp - withCid} 个缺 cid（仅 gcid 通道不可用）；可展开「高级 / 备用」点「补算缺失的 CID」重试。`, 'warnc');
        else logLine('这些文件在迅雷侧没有可取指纹，无法秒传', 'warnc');
      } catch (err) { logLine('读取勾选失败：' + err.message, 'bad'); }
      finally { e.target.disabled = false; xlUnlock(); }
    };
    UI.body.querySelector('#pfh-bandwidth').onclick = async (e) => {
      // 跑的时候这个按钮就是「停止」：不能再走 xlLock，否则会被自己锁在门外
      if (XL.cidRunning) {
        XL.abort = true;
        e.target.textContent = '正在停止…';
        logLine('已请求停止：等当前文件这一段处理完就停，已算好的 cid 会保留。', 'warnc');
        return;
      }
      if (!xlLock('补算 CID')) return;
      const targets = XL.files.filter(f => { const x = xlExtract(f); return x.gcid && !x.cid; });
      if (!targets.length) {
        xlUnlock();
        XL.cidPaused = false;
        xlSetCidButton();
        logLine('没有需要补算 cid 的文件（都已有 cid，或还没 gcid）', 'ok');
        return;
      }
      if (XL.cidPauseReason === 'captcha') {
        // 不再要求先刷新页面：xlFillCids 会在第一个文件前自动 captcha/init 换 token。
        logLine('上次因验证码暂停，本次会先自动续期 token 再继续。', '');
      }
      const prevChecked = new Set(XL.checked);
      logLine(`开始为 ${targets.length} 个文件计算 CID（每个读约 60KB）…`);
      try {
        saveXlProgress();
        const res = await xlFillCids(XL.files, (done, total, msg) => {
          if (done % 5 === 0 || done === total) {
            saveXlProgress();
            logLine(`  CID ${done}/${total}，${msg}`);
          }
        });
        XL.files = res.files;
        XL.checked = new Set(prevChecked);
        renderXunlei();
        saveXlProgress();
        if (res.stopped) {
          if (res.pauseReason === 'captcha') {
            logLine('验证码自动续期后仍返回 code=9；进度已保存。再点「继续补算」重试，若仍失败再刷新 pan.xunlei.com。', 'bad');
          } else {
            logLine(`已停止：成功 ${res.ok} / 失败 ${res.fail}，还有 ${res.remaining} 个未处理；点「继续补算」接着跑。`, 'warnc');
          }
        } else {
          logLine(`CID 计算完成：成功 ${res.ok} / 失败 ${res.fail}`, res.fail ? 'warnc' : 'ok');
          if (res.fail) logLine('失败的条目没有 cid，仅 gcid 通道不可用；常见原因是没有原文件直链（需会员）或只给转码链。', 'warnc');
        }
      } catch (err) {
        logLine('CID 计算失败：' + err.message, 'bad');
        saveXlProgress();
      } finally {
        XL.abort = false;
        xlUnlock();
        xlSetCidButton();
      }
    };
    UI.body.querySelector('#pfh-enqueue').onclick = async (e) => {
      if (!xlLock('存入队列')) return;
      e.target.disabled = true;
      try {
        const { files, source } = await xlEnsureWorkingFiles(m => logLine(m));
        if (!files.length) { logLine('没有可入队的文件', 'bad'); return; }
        logLine(`待入队来源：${source}，共 ${files.length} 个`, '');
        const noFp = files.filter(f => !f.gcid);
        if (noFp.length) {
          logLine(`${noFp.length}/${files.length} 个文件没有 gcid，已排除：${noFp.slice(0, 3).map(f => f.name).join('、')}${noFp.length > 3 ? '…' : ''}`, 'bad');
          logLine('这些文件取不到 gcid，已跳过。请回页面重新勾选后点「读取勾选文件/目录」。', 'warnc');
        }
        const okFiles = files.filter(f => f.gcid);
        if (!okFiles.length) { logLine('没有带指纹的文件可入队', 'bad'); return; }
        const lackCid = okFiles.filter(f => !f.cid).length;
        if (lackCid) logLine(`注意：${lackCid} 条有 gcid 但缺 cid，仅 gcid 通道不可用；可在「高级 / 备用」里点「补算缺失的 CID」。`, 'warnc');
        // 队列就是「本次要导入的待办」：一律替换，不保留上一批（避免残留旧 JSON）
        const q = loadQueue();
        const seen = new Set();
        const seenGcid = new Set();
        const add = [];
        for (const f of okFiles) {
          const key = queueKey(f);
          if (seen.has(key)) continue;
          if (f.gcid && seenGcid.has(f.gcid)) continue;   // 文件名不同但内容相同，也算重复
          seen.add(key);
          if (f.gcid) seenGcid.add(f.gcid);
          add.push(toQueueItem(f));
        }
        saveQueue(add);
        const dupSkipped = okFiles.length - add.length;
        logLine(`已替换队列：本次 ${add.length} 条${q.length ? `（原有 ${q.length} 条已清除）` : ''}`
          + `${noFp.length ? `，无指纹排除 ${noFp.length} 条` : ''}${dupSkipped ? `，重复跳过 ${dupSkipped} 条` : ''}`, 'ok');
        refreshQueue();
        // 不自动跳转：只给一句指引，跳不跳由你自己点「打开光鸭页」
        if (add.length) {
          logLine('下一步：切到光鸭页（或点「打开光鸭页」）→ 「读取队列」→ 选目标目录 → 开始秒传。队列会自动同步。迅雷不提供 MD5，这批只能走光鸭，123 用不了。', '');
        }
      } catch (err) { logLine(err.message, 'bad'); }
      finally { e.target.disabled = false; xlUnlock(); }
    };
    UI.body.querySelector('#pfh-copy').onclick = () => {
      // 复制/下载只导出列表里已读好的条目：不重新扫页面、不重查详情、不重算 CID
      const files = xlPanelCheckedRaw().map(xlExtract);
      if (!files.length) { logLine('列表里没有勾选的条目：先点「读取勾选文件/目录」，或在下方列表里勾选', 'bad'); return; }
      const withFp = files.filter(f => f.gcid).length;
      GM_setClipboard(JSON.stringify(portableJson(files.map(f => toQueueItem(f))), null, 2));
      logLine(`已复制 ${files.length} 条（其中 ${withFp} 条带 gcid）`, withFp === files.length ? 'ok' : 'warnc');
      if (withFp < files.length) logLine('注意：有条目 gcid 为空，复制的是无指纹数据。请重新点「读取勾选文件/目录」后再复制。', 'warnc');
    };
    UI.body.querySelector('#pfh-download').onclick = () => {
      const files = xlPanelCheckedRaw().map(xlExtract);
      if (!files.length) { logLine('列表里没有勾选的条目：先点「读取勾选文件/目录」，或在下方列表里勾选', 'bad'); return; }
      const withFp = files.filter(f => f.gcid).length;
      const withMd5 = files.filter(f => f.md5).length;
      const json = JSON.stringify(portableJson(files.map(f => toQueueItem(f))), null, 2);
      const name = buildJsonFilename('秒传', files.length);
      if (downloadJsonFile(name, json)) {
        logLine(`已导出 ${name}（${files.length} 条，其中 ${withFp} 条带 gcid）`, withFp === files.length ? 'ok' : 'warnc');
        if (withFp < files.length) logLine('注意：有条目 gcid 为空，这份 JSON 无法秒传。请重新点「读取勾选文件/目录」后再导出。', 'warnc');
        if (withMd5 < files.length) logLine(`其中 ${withMd5} 条带 MD5：第三方通用秒传工具只认 MD5，缺 MD5 的条目可能被跳过；本脚本自己导入不受影响（走 gcid）。`, 'warnc');
      } else {
        logLine('导出失败，可改用「复制JSON」', 'bad');
      }
    };
    // 导入 JSON：把外部指纹（123 指纹库 / 以前的导出文件）直接灌进队列
    const xlImportBox = UI.body.querySelector('#pfh-importbox');
    UI.body.querySelector('#pfh-importbtn').onclick = () => {
      xlImportBox.style.display = xlImportBox.style.display === 'none' ? '' : 'none';
    };
    const xlDoImport = (text) => {
      if (!text) { logLine('导入失败：内容是空的', 'bad'); return; }
      let items;
      try { items = normalizeJson(text); } catch (err) { logLine('导入失败：' + err.message, 'bad'); return; }
      if (!items.length) { logLine('导入失败：JSON 里没有可识别的条目', 'bad'); return; }
      const usable = items.filter(x => x.gcid || x.md5);
      const noFp = items.length - usable.length;
      if (!usable.length) { logLine(`导入失败：${items.length} 条里没有带 gcid/md5 的可用条目`, 'bad'); return; }
      // 与「存入队列」同一语义：整批替换，避免和上一批混着跑
      const seen = new Set(); const seenG = new Set(); const add = [];
      for (const f of usable) {
        const key = queueKey(f);
        if (seen.has(key)) continue;
        if (f.gcid && seenG.has(f.gcid)) continue;
        seen.add(key);
        if (f.gcid) seenG.add(f.gcid);
        add.push(toQueueItem(f, '导入'));
      }
      saveQueue(add);
      const dup = usable.length - add.length;
      logLine(`已导入队列：${add.length} 条（替换原队列）`
        + `${noFp ? `，无指纹跳过 ${noFp} 条` : ''}${dup ? `，重复跳过 ${dup} 条` : ''}`, 'ok');
      const lackCid = add.filter(x => x.gcid && !x.cid).length;
      if (lackCid) logLine(`其中 ${lackCid} 条只有 gcid 没 cid：仅 GCID 兼容通道对迅雷文件不通，先在迅雷页补算 CID 再导入。`, 'warnc');
      refreshQueue();
    };
    UI.body.querySelector('#pfh-xl-doimport').onclick = () => {
      xlDoImport(UI.body.querySelector('#pfh-xl-json').value.trim());
    };
    const xlFileInput = UI.body.querySelector('#pfh-xl-fileinput');
    UI.body.querySelector('#pfh-xl-file').onclick = () => xlFileInput.click();
    xlFileInput.onchange = async () => {
      const f = xlFileInput.files && xlFileInput.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        UI.body.querySelector('#pfh-xl-json').value = text;
        xlDoImport(text);
      } catch (err) { logLine('读文件失败：' + err.message, 'bad'); }
      finally { xlFileInput.value = ''; }
    };
    UI.body.querySelector('#pfh-clearq').onclick = () => {
      const q = loadQueue();
      if (!q.length) { logLine('队列已经是空的', ''); return; }
      if (!confirm(`确定清空队列（${q.length} 条）？此操作只清队列，不影响网盘文件。`)) return;
      saveQueue([]);
      refreshQueue();
      logLine(`已清空队列（${q.length} 条）`, 'ok');
    };

    refreshQueue();
    if (!restoreXlProgress()) renderXunlei();
    xlSetCidButton();
    watchQueue(refreshQueue);
  }

  // 面板里勾选的原始文件
  function xlPanelCheckedRaw() {
    return XL.files.filter(f => {
      const e = xlExtract(f);
      return XL.checked.has(e.id + '|' + e.name);
    });
  }
  // 按 id 合并：保留已有条目，用新读到的覆盖同 id 的，避免"读 1 个文件把整张表冲掉"
  // 覆盖时保留旧条目已有的指纹：页面列表响应不带已算好的 cid，不能让它把 cid 抹掉
  function mergeFilesById(base, incoming) {
    const out = [];
    const index = new Map();
    for (const f of base || []) {
      const e = xlExtract(f);
      if (!e.id) { out.push(f); continue; }
      index.set(String(e.id), out.length);
      out.push(f);
    }
    for (const f of incoming || []) {
      const e = xlExtract(f);
      if (!e.id) { out.push(f); continue; }
      const at = index.get(String(e.id));
      if (at == null) { index.set(String(e.id), out.length); out.push(f); }
      else {
        const old = out[at];
        const oe = xlExtract(old);
        const merged = { ...old, ...f };
        // 新响应里没有的指纹，用旧的补回来（hash=gcid，cid，md5_checksum）
        if (!xlExtract(merged).gcid && oe.gcid) merged.hash = oe.gcid;
        if (!xlExtract(merged).cid && oe.cid) merged.cid = oe.cid;
        if (!xlExtract(merged).md5 && oe.md5) merged.md5_checksum = oe.md5;
        out[at] = merged;
      }
    }
    return out;
  }

  // 统一取「要操作的文件」：
  // 1) 页面当前有勾选 → 一律以页面为准（避免上一次读取的面板勾选抢位，导致入队了旧文件）
  // 2) 页面没勾选 → 用面板勾选，缺指纹的现场补齐
  async function xlEnsureWorkingFiles(onProgress) {
    const pageSel = xlSelected();
    if (pageSel.length) {
      if (onProgress) onProgress(`检测到页面勾选 ${pageSel.length} 项，按其读取…`);
      const res = await xlReadSelectedWithFingerprint(onProgress, pageSel);
      const before = XL.files.length;
      XL.files = mergeFilesById(XL.files, res.files);
      XL.checked = new Set(res.files.map(x => xlExtract(x).id + '|' + String(x.name || '')));
      XL.rowsOpen = false;
      renderXunlei();
      if (XL.files.length > before) {
        if (onProgress) onProgress(`列表已合并：原有 ${before} 条 + 新增 ${XL.files.length - before} 条（旧结果没被冲掉）`);
      }
      return { files: res.files.map(xlExtract), raw: res.files, source: '页面勾选' };
    }

    const raw = xlPanelCheckedRaw();
    if (!raw.length) {
      throw new Error('没有可用的文件：请在迅雷页面勾选文件/文件夹，或在列表里勾选；也可以回页面重新点「读取勾选文件/目录」');
    }
    if (onProgress) onProgress(`使用列表勾选 ${raw.length} 个，检查指纹…`);
    const er = await xlEnrichFiles(raw, (done, total, changed) => {
      if (onProgress && (done % 10 === 0 || done === total)) onProgress(`  补全 ${done}/${total}，新增指纹 ${changed}`);
    });
    let fin = er.files;
    if (CONFIG.cid.enabled) {
      const needCid = fin.filter(f => { const e = xlExtract(f); return e.gcid && !e.cid; }).length;
      if (needCid) {
        if (onProgress) onProgress(`补算 CID：${needCid} 个…`);
        const cr = await xlFillCids(fin, null);
        fin = cr.files;
      }
    }
    // 回写到 XL.files（按 id 替换，保留其余条目）
    const byId = new Map(fin.map(f => [String(xlExtract(f).id), f]));
    let hit = 0;
    XL.files = XL.files.map(f => {
      const nf = byId.get(String(xlExtract(f).id));
      if (nf) { hit++; return nf; }
      return f;
    });
    if (!hit) XL.files = fin;
    renderXunlei();
    saveXlProgress();
    return { files: fin.map(xlExtract), raw: fin, source: '列表勾选' };
  }

  // ---------- 光鸭面板 ----------
  let lastGyAuthSig = '';
  function refreshGyAuth() {
    if (!UI.auth) return;
    const h = gyHeaders();
    const pidShown = GY.targetChosen ? (GY.targetParentId || '根目录') : (GY.parentId || UI.pid.value || '缺');
    // 每 1.5s 调用一次：内容没变就不重写 innerHTML（避免无谓重排/闪烁）
    const sig = [h.authorization ? 1 : 0, h.did ? 1 : 0, h.smid ? 1 : 0, pidShown].join('|');
    if (sig === lastGyAuthSig) return;
    lastGyAuthSig = sig;
    const b = [];
    b.push(h.authorization ? '<span class="ok">authorization ✓</span>' : '<span class="bad">authorization ✗</span>');
    b.push(h.did ? '<span class="ok">did ✓</span>' : '<span class="bad">did ✗</span>');
    b.push(h.smid ? '<span class="ok">smid ✓</span>' : '<span class="warnc">smid 缺</span>');
    b.push('parentId ' + pidShown);
    UI.auth.innerHTML = '凭证：' + b.join(' · ');
    // 正常情况不占地方；缺了才冒出来提醒
    const okAll = !!h.authorization && !!h.did;
    UI.auth.style.display = okAll ? 'none' : 'block';
  }
  function renderGyRead() {
    const box = UI.gyList;
    if (!box) return;
    const n = GYR.items.length;
    if (GYR.loading) {
      box.innerHTML = '<div class="hint">读取中…（大目录会慢，下面日志里有进度）</div>';
      return;
    }
    if (!n && GYR.lastError) {
      box.innerHTML = `<div class="hint bad">${esc(GYR.lastError)}</div>`;
      return;
    }
    if (!n) {
      box.innerHTML = '<div class="hint">勾选文件或文件夹后点「读取勾选 / 当前目录」。</div>';
      return;
    }
    const nG = GYR.items.filter(x => x.gcid).length;
    const nM = GYR.items.filter(x => x.md5).length;
    const bad = GYR.items.map((x, i) => ({ x, i })).filter(o => !o.x.md5);
    const rows = GYR.showAll ? GYR.items.map((x, i) => ({ x, i })) : bad;
    const head = `<div class="hint" style="margin:2px 0 6px">${n} 个文件 · gcid ${nG} · md5 ${nM}`
      + (bad.length ? ` · <span class="warnc">${bad.length} 个取不到 MD5</span>` : ' · 全部可导出')
      + ` · <a href="#" data-gyr-all="1">${GYR.showAll ? '只看缺 MD5' : '显示全部'}</a>`
      + rowsToggleLink('data-gyr-rows', GYR.rowsOpen) + `</div>`;
    if (!rows.length) { box.innerHTML = head + '<div class="hint ok">全部都有 MD5，可以导出</div>'; return; }
    box.innerHTML = head + (GYR.rowsOpen ? `<div class="rows">${rows.map(({ x, i }) => `
      <label class="item">
        <input type="checkbox" data-gyr-i="${i}" ${GYR.checked.has(i) ? 'checked' : ''}>
        <span class="meta">
          <span class="nm">${esc(x.path || x.name)}</span>
          <span class="sub">${fmtSize(x.size)} · ${x.gcid ? 'gcid ✓' : '<span class="bad">gcid 缺</span>'} · ${x.md5 ? 'md5 ' + esc(shortHash(x.md5)) : '<span class="warnc">md5 缺</span>'}</span>
        </span>
      </label>`).join('')}</div>` : '');
    const toggle = box.querySelector('[data-gyr-all]');
    if (toggle) toggle.onclick = (ev) => { ev.preventDefault(); GYR.showAll = !GYR.showAll; GYR.rowsOpen = true; renderGyRead(); };
    const rowsT = box.querySelector('[data-gyr-rows]');
    if (rowsT) rowsT.onclick = (ev) => { ev.preventDefault(); GYR.rowsOpen = !GYR.rowsOpen; renderGyRead(); };
    box.querySelectorAll('input[data-gyr-i]').forEach(cb => {
      cb.onchange = () => {
        const i = Number(cb.dataset.gyrI);
        if (cb.checked) GYR.checked.add(i); else GYR.checked.delete(i);
      };
    });
  }

  function initGuangyaPanel() {
    buildShell('光鸭 · 读取 / 秒传', `
      <div class="stat" id="pfh-auth">凭证检测中…</div>
      <div class="row">
        <button class="act" id="pfh-gy-read" style="flex:1">读取勾选 / 当前目录</button>
        <button class="gh" id="pfh-gy-md5">补 MD5</button>
      </div>
      <div class="hint">勾选文件或文件夹后点读取，文件夹会展开；读取时自动补 MD5。</div>
      <div id="pfh-gy-list"></div>
      <div class="row">
        <button class="gh" id="pfh-gy-download">导出 JSON</button>
        <button class="gh" id="pfh-gy-copy">复制 JSON</button>
        <button class="gh" id="pfh-gy-enqueue">存入队列</button>
      </div>
      <div class="stat" id="pfh-queue">队列：加载中…</div>
      <div class="row">
        <button class="gh" id="pfh-loadq">读取队列</button>
        <button class="gh" id="pfh-clearqueue">清空队列</button>
      </div>
      <div class="hint">「读取队列」会跳过光鸭自己存的条目，避免把同一个文件再传回光鸭。「下载失败 JSON」（在「开始秒传」旁）导出最近一批失败的条目（含原因），可直接导入或留档。</div>
      <details class="adv">
        <summary>导入 JSON（粘贴或选文件）</summary>
        <textarea id="pfh-json" rows="6" placeholder='[{"name":"x.mkv","size":123,"gcid":"40位","cid":"40位"}]'></textarea>
        <div class="row">
          <button class="gh" id="pfh-import">解析成列表</button>
          <button class="gh" id="pfh-file">选择 JSON 文件</button>
        </div>
      </details>
      <input id="pfh-fileinput" type="file" accept=".json,.txt" style="display:none">
      <div class="stat" id="pfh-target">存放位置：页面当前目录（加载中…）</div>
      <div class="row">
        <button class="gh" id="pfh-browse">选择目标文件夹</button>
        <button class="gh" id="pfh-root">取消选择（回到页面当前目录）</button>
      </div>
      <div id="pfh-browser" style="display:none;border:1px solid #313244;border-radius:8px;padding:6px;max-height:180px;overflow:auto;margin:6px 0">
        <div class="hint" style="margin:0 0 6px">点「选为目标」把文件放进该文件夹；点「进入」看子文件夹。</div>
        <div class="row" id="pfh-crumb" style="margin:0 0 6px"></div>
        <div id="pfh-dirlist"><div class="hint">点「选择目标文件夹」加载</div></div>
      </div>
      <div class="row">
        <button class="act" id="pfh-start">开始秒传</button>
        <button class="gh" id="pfh-stop">停止</button>
        <button class="gh" id="pfh-clear">清空日志</button>
        <button class="gh" id="pfh-failjson">下载失败 JSON</button>
      </div>
      <details class="adv" id="pfh-advhdr">
        <summary>高级 / 兜底（凭证或目录捕获失败时才用）</summary>
        <label>手动 parentId（留空用页面捕获值）</label>
        <input id="pfh-pid" placeholder="从 get_file_list 自动捕获">
        <label>请求头覆盖（抓包校准用，JSON）</label>
        <textarea id="pfh-headers" rows="2" placeholder='{"did":"...","smid":"...","dt":"11"}'></textarea>
        <div class="hint">凭证会自动从页面请求里抓；只有上方显示 authorization ✗ 时才需要手填。</div>
      </details>
      <div class="log" id="pfh-log"></div>
    `);
    UI.auth = UI.body.querySelector('#pfh-auth');
    UI.gyList = UI.body.querySelector('#pfh-gy-list');
    renderGyRead();

    const gyPickedItems = () => GYR.items.filter((x, i) => GYR.checked.has(i));
    const gySetItems = (items) => {
      GYR.items = items;
      GYR.checked = new Set(items.map((x, i) => i));
      GYR.rowsOpen = false;   // 新一批结果默认收起
      renderGyRead();
    };
    const gyExportText = () => {
      const files = gyPickedItems().map(x => ({
        path: x.path || x.name, name: x.name, size: Number(x.size),
        gcid: x.gcid || '', md5: x.md5 || '',
      }));
      if (!files.length) return '';
      return JSON.stringify(portableJson(files), null, 2);
    };

    UI.body.querySelector('#pfh-gy-read').onclick = async (e) => {
      if (GYR.busy) { logLine(`正在「${GYR.busy}」中，稍等`, 'warnc'); return; }
      // 读取目录：优先用页面真实当前目录（GY.parentId，来自页面自己的 get_file_list），
      // 只有用户真的手填了 pid 才用手填值。导入目标目录（GY.targetParentId）不参与读取，
      // 否则「选过导入目标 → 回上层勾文件夹 → 读取」会一直读进口目标里，看起来就是“目录无文件”。
      const manualPid = (UI.pid && UI.pid.value.trim()) || '';
      const pid = GY.pidManual ? manualPid : (GY.parentId || manualPid);
      logLine(`读取目录：${pid || '根目录'}（${GY.pidManual ? '手填' : (GY.parentId ? '页面当前目录' : '没捕获到，按根目录试')}）`);
      GYR.busy = '读取'; GYR.loading = true; GYR.lastError = '';
      GYR.items = []; GYR.checked = new Set(); renderGyRead();   // 先清空，旧结果不会留着像累加
      e.target.disabled = true;
      try {
        const picked = h3DomPickedNames();
        // 左侧目录树/当前路径节点也常带 selected 状态，容易被当成「勾了文件」：
        // 名字和面包屑最后一级相同 → 那是当前目录本身，不是要读的条目，剔掉
        const crumbName = gyBreadcrumbSegs().slice(-1)[0];
        if (crumbName) {
          for (const n of [...picked]) {
            if (pickNorm(n) === pickNorm(crumbName)) {
              picked.delete(n);
              logLine(`勾选名单里有当前目录名「${crumbName}」（多半是目录树/路径被误算成勾选），已忽略`);
            }
          }
        }
        if (picked.size) logLine(`页面勾选了 ${picked.size} 项，只读这些（文件夹会展开）`);
        else logLine('页面没有勾选，读取当前目录（不递归子目录）');
        const items = await gyReadTree(pid, picked, m => logLine(m));
        if (!items.length) {
          const d = GY.lastReadDiag || { pid, level0: -1, matched: -1, picked: [...(picked || [])], dirs: [], tried: [] };
          const f = GY.pageList.find(x => x && (x.fileName || x.name));
          if (f) logLine('列表项字段：' + Object.keys(f).join(',')
            + (f.params ? ` | params=[${Object.keys(f.params).join(',')}]` : ''), 'warnc');
          // 先把「到底卡在哪」摊开：目录有几项、勾选名匹配几项、进去了哪些文件夹各几项、试过哪些候选
          logLine(`诊断：目录 ${d.pid || '根目录'} 列出 ${d.level0} 项；勾选名 ${d.picked.length ? '「' + d.picked.slice(0, 3).join('」「') + (d.picked.length > 3 ? '」…' : '」') : '（无）'} 匹配 ${d.matched} 项`, 'warnc');
          logLine(`诊断：页面最近一次列表 ${GY.pageListPid || '未知'} 共 ${GY.pageList.length} 项；已试候选 ${d.tried.length ? d.tried.join('、') : '无'}`, 'warnc');
          if (d.url) {
            logLine(`诊断：页面地址 ${d.url.route || ''}${d.url.root ? ' | 全部文件根视图' : ''}${d.url.ids && d.url.ids.length ? ' | URL 长 ID=' + d.url.ids.join(',') : ''}`, 'warnc');
          }
          if (picked.sources) {
            for (const n of picked) {
              const evs = picked.sources.get(n) || [];
              evs.forEach((ev, i) => logLine(`诊断：「${n}」来源${i + 1} ${domEvidenceText(ev)}`, 'warnc'));
            }
          }
          const emptyDirs = d.dirs.filter(x => !x.count);
          let msg;
          if (d.matched === 1 && d.dirs.length && emptyDirs.length === d.dirs.length) {
            msg = `选中的文件夹「${emptyDirs[0].name.split('/').pop()}」里没有条目（0 项）：这不是读取失败。`
              + `若以为里面有文件，多半是上一批没传进这个目录，先核对「目标目录」和批次后的核对日志。`;
          } else if (d.level0 === 0) {
            msg = `当前目录（${d.pid || '根目录'}）列不出条目：目录 id 可能过期（页面返回上级未发请求），或服务端还没刷出来。`
              + `先点一次「读取」校正，再等一两秒重试。`;
          } else if (d.matched === 0 && d.picked.length) {
            msg = `当前目录有 ${d.level0} 项，但没有一项匹配勾选名：${
              d.picked.slice(0, 3).join('、')}${d.picked.length > 3 ? ' 等' : ''}。可能是勾选识别错了，或文件在别的目录。`;
            if (d.sample && d.sample.length) {
              logLine(`诊断：目录前 ${d.sample.length} 项名：${d.sample.join(' | ')}`, 'warnc');
              logLine(`诊断：勾选名原文：${JSON.stringify(d.picked)}`, 'warnc');
            }
          } else if (d.matched > 0) {
            msg = `勾选项匹配到了，但里面没有可读文件（都是文件夹或空文件）：${d.dirs.map(x => `${x.name}=${x.count}`).join('、') || '无子目录'}。`;
          } else {
            msg = `勾选的项里没读到文件（当前目录 ${d.pid || '根目录'}），候选都试过了；请把上面的诊断行发出来。`;
          }
          GYR.lastError = msg;
          logLine(GYR.lastError, 'warnc');
          return;
        }
        gySetItems(items);
        const nG = items.filter(x => x.gcid).length;
        logLine(`读取完成：${items.length} 个文件 · gcid ${nG}`, nG ? 'ok' : 'warnc');
        // 读完直接补 MD5，不用再单独点一次
        const need = items.filter(x => !x.md5);
        if (need.length) {
          logLine(`补 MD5：${need.length} 个（逐个查详情）…`);
          const res = await gyFillMd5(need, (done, total, ok) => {
            if (done % 10 === 0 || done === total) logLine(`  MD5 ${done}/${total}，成功 ${ok}`);
          });
          renderGyRead();
          logLine(`MD5 完成：${res.ok} 成功 · ${res.fail} 失败`, res.fail ? 'warnc' : 'ok');
          if (res.fail && gyMd5Diag) logLine('诊断：' + gyMd5Diag, 'warnc');
        }
      } catch (err) {
        GYR.lastError = '读取失败：' + err.message;
        logLine('读取失败：' + err.message, 'bad');
      } finally { GYR.busy = ''; GYR.loading = false; renderGyRead(); e.target.disabled = false; }
    };

    UI.body.querySelector('#pfh-gy-copy').onclick = async () => {
      if (!GYR.items.length) { logLine('列表是空的：先点「读取勾选 / 当前目录」', 'warnc'); return; }
      const text = gyExportText();
      if (!text) { logLine('面板里没有勾选条目', 'warnc'); return; }
      const ok = await h3CopyText(text);
      logLine(ok ? `已复制 ${gyPickedItems().length} 条 JSON（含 gcid / md5）` : '复制失败：浏览器不允许写剪贴板', ok ? 'ok' : 'bad');
    };

    UI.body.querySelector('#pfh-gy-md5').onclick = async (e) => {
      if (GYR.busy) { logLine(`正在「${GYR.busy}」中，稍等`, 'warnc'); return; }
      if (!GYR.items.length) { logLine('列表是空的：先点「读取勾选 / 当前目录」', 'warnc'); return; }
      const need = gyPickedItems().filter(x => !x.md5);
      if (!need.length) { logLine('勾选的条目都已有 MD5，没有要补的', 'ok'); return; }
      GYR.busy = '补 MD5'; e.target.disabled = true;
      logLine(`重试补 MD5：${need.length} 个（逐个查详情）…`);
      try {
        const res = await gyFillMd5(need, (done, total, ok) => {
          if (done % 10 === 0 || done === total) logLine(`  MD5 ${done}/${total}，成功 ${ok}`);
        });
        renderGyRead();
        logLine(`MD5 完成：${res.ok} 成功 · ${res.fail} 失败`, res.fail ? 'warnc' : 'ok');
        if (res.fail && gyMd5Diag) logLine('诊断：' + gyMd5Diag, 'warnc');
      } catch (err) { logLine('补 MD5 失败：' + err.message, 'bad'); }
      finally { GYR.busy = ''; e.target.disabled = false; }
    };

    UI.body.querySelector('#pfh-gy-enqueue').onclick = () => {
      const items = gyPickedItems();
      if (!items.length) { logLine('列表是空的：先读取', 'warnc'); return; }
      const q = loadQueue();
      const seen = new Set(q.map(queueKey));
      let added = 0;
      for (const it of items) {
        const key = queueKey(it);
        if (!it.name || !it.size || seen.has(key)) continue;
        seen.add(key);
        q.push({ name: it.name, path: it.path || it.name, size: it.size, md5: it.md5 || '', gcid: it.gcid || '', cid: '', source: 'guangya', addedAt: new Date().toISOString() });
        added++;
      }
      if (!added) { logLine('队列里已有这些条目，没有重复添加', ''); return; }
      saveQueue(q);
      logLine(`已入队 ${added} 条（队列共 ${q.length} 条）`, 'ok');
    };

    UI.body.querySelector('#pfh-gy-download').onclick = () => {
      if (!GYR.items.length) { logLine('列表是空的：先点「读取勾选文件/目录」', 'warnc'); return; }
      const text = gyExportText();
      if (!text) { logLine('面板里没有勾选条目', 'warnc'); return; }
      const n = gyPickedItems().length;
      const ok = downloadJsonFile(buildJsonFilename('光鸭指纹', n), text);
      logLine(ok ? `已导出 ${n} 条（gcid + md5），可在 123 面板点「读取队列」或粘贴导入` : '导出失败：浏览器拦了下载', ok ? 'ok' : 'warnc');
    };

    UI.pid = UI.body.querySelector('#pfh-pid');
    UI.json = UI.body.querySelector('#pfh-json');
    UI.log = UI.body.querySelector('#pfh-log');
    UI.headers = UI.body.querySelector('#pfh-headers');
    UI.advhdr = UI.body.querySelector('#pfh-advhdr');
    UI.queueEl = UI.body.querySelector('#pfh-queue');
    UI.start = UI.body.querySelector('#pfh-start');
    UI.stop = UI.body.querySelector('#pfh-stop');
    // 队列 → JSON 框：队列一变就自动同步（仅当用户没手动改过内容，避免覆盖粘贴的 JSON）
    let lastLoadedJson = '';
    const queueToJson = (q) => JSON.stringify(
      q.map(x => ({ name: x.name, path: x.path || x.name, size: x.size, md5: x.md5, gcid: x.gcid, cid: x.cid, source: x.source || '' })), null, 2);
    const fillJsonFromQueue = (quiet) => {
      const all = loadQueue();
      if (!all.length) {
        if (!quiet) logLine('队列为空：先在光鸭或 123 面板「存入队列」', 'bad');
        return false;
      }
      const q = queueFilterFor('guangya', all, false);
      if (!q.length) {
        if (!quiet) logLine(`队列里 ${all.length} 条都是光鸭自己存的，已跳过；请从迅雷 / 123 存入后再读取`, 'warnc');
        return false;
      }
      const txt = queueToJson(q);
      UI.json.value = txt;
      lastLoadedJson = txt;
      if (!quiet) logLine(`已从队列载入 ${q.length} 条${all.length > q.length ? `（跳过光鸭自己的 ${all.length - q.length} 条）` : ''}`, 'ok');
      return true;
    };
    // 只更新条数，不往粘贴框里写东西 —— 要填必须自己点「读取队列」
    const refreshQueue = () => {
      const all = loadQueue();
      const usable = queueFilterFor('guangya', all, false).length;
      UI.queueEl.textContent = `队列：${all.length} 条${all.length ? `（可读取 ${usable} 条）` : '（光鸭/123 点「存入队列」可添加）'}`;
      return all.length;
    };
    // ---- 目标目录选择器 ----
    const targetEl = UI.body.querySelector('#pfh-target');
    const browserEl = UI.body.querySelector('#pfh-browser');
    const dirListEl = UI.body.querySelector('#pfh-dirlist');
    const crumbEl = UI.body.querySelector('#pfh-crumb');
    function effectiveParentId() {
      if (GY.targetChosen) return String(GY.targetParentId || '');
      return String(UI.pid.value.trim() || GY.parentId || '');
    }
    function refreshTarget() {
      const pid = effectiveParentId();
      const d = gyTargetDescriptor(GY.targetChosen, pid, GY.targetDirName);
      targetEl.textContent = `存放位置：${d.name}${pid ? ` · ID ${pid}` : ''}`;
      // 页面只捕获了 id，异步补一次真名；期间用户换了目标就丢弃这次结果
      if (d.implicit && pid) {
        gyDirInfo(pid).then(info => {
          if (!info.name || GY.targetChosen || String(effectiveParentId()) !== String(pid)) return;
          targetEl.textContent = `存放位置：${info.name} · ID ${pid}`;
        }).catch(() => {});
      }
    }
    // 页面切目录时刷新目标显示（parentId 来自页面请求，URL 不一定变）
    GY.onParentChange = () => { if (!GY.targetChosen) refreshTarget(); };
    // URL 变化时也刷一次：等页面那条 get_file_list 回来再读 parentId
    const gyOnUrl = () => { if (!GY.targetChosen) setTimeout(refreshTarget, 900); };
    window.addEventListener('hashchange', gyOnUrl);   // urlchange 不覆盖 hash 路由
    window.addEventListener('pageshow', gyOnUrl);     // 从缓存返回
    if (window.onurlchange === null) {
      window.addEventListener('urlchange', gyOnUrl);
    } else {
      const gyPush = history.pushState;
      const gyReplace = history.replaceState;
      history.pushState = function () { gyPush.apply(this, arguments); gyOnUrl(); };
      history.replaceState = function () { gyReplace.apply(this, arguments); gyOnUrl(); };
      window.addEventListener('popstate', gyOnUrl);
    }
    // 导入目标只记在 GY.targetChosen / targetParentId 里，不再写回 GY.parentId，
    // 也不往「手动 parentId」输入框里填——那两个是「读取」用的当前目录，混用会读错目录。
    async function renderDirList() {
      dirListEl.textContent = '加载中…';
      crumbEl.textContent = '';
      // 面包屑 + 返回上级
      const rootBtn = document.createElement('button');
      rootBtn.className = 'crumb-btn';
      rootBtn.textContent = '全部文件';
      rootBtn.onclick = async () => { GY.browseStack = []; GY.browseCurrent = ''; GY.browseCurrentName = '全部文件'; await renderDirList(); };
      crumbEl.appendChild(rootBtn);
      if (GY.browseStack.length) {
        const up = document.createElement('button');
        up.className = 'crumb-btn';
        up.textContent = '↑ 上级';
        up.onclick = async () => {
          const prev = GY.browseStack.pop();
          GY.browseCurrent = prev.id; GY.browseCurrentName = prev.name;
          await renderDirList();
        };
        crumbEl.appendChild(up);
        const cur = document.createElement('span');
        cur.className = 'hint';
        cur.textContent = GY.browseCurrentName;
        crumbEl.appendChild(cur);
      }
      try {
        const dirs = await gyListDir(GY.browseCurrent);
        dirListEl.textContent = '';
        if (!dirs.length) { dirListEl.textContent = '（无子文件夹）'; return; }
        const selectDir = (d, rowEl) => {
          GY.targetChosen = true;
          GY.targetParentId = d.id;
          GY.targetDirName = d.name;
          GY.pidManual = false; UI.pid.value = '';   // 选目录即作废手填 pid（原 applyTarget 的作用，内联）
          refreshTarget();
          logLine(`✓ 目标目录已选：${d.name} (${d.id})`, 'ok');
          browserEl.style.display = 'none';   // 选完就收起，和 123 面板一致
          dirListEl.querySelectorAll('.dirrow').forEach(n => {
            const isThis = n === rowEl;
            n.classList.toggle('sel', isThis);
            const b = n.querySelector('.pick');
            if (b) b.textContent = isThis ? '已选' : '选为目标';
          });
        };
        const curTarget = effectiveParentId();
        for (const d of dirs) {
          const open = document.createElement('div');
          const isSel = GY.targetChosen && String(d.id) === String(curTarget);
          open.className = 'dirrow' + (isSel ? ' sel' : '');
          const nameEl = document.createElement('span');
          nameEl.className = 'dir-name';
          nameEl.textContent = `📁 ${d.name}`;
          const pick = document.createElement('button');
          pick.className = 'pick';
          pick.textContent = isSel ? '已选' : '选为目标';
          pick.onclick = (ev) => { ev.stopPropagation(); selectDir(d, open); };
          const enter = document.createElement('button');
          enter.className = 'crumb-btn';
          enter.textContent = '进入';
          enter.onclick = async (ev) => {
            ev.stopPropagation();
            GY.browseStack.push({ id: GY.browseCurrent, name: GY.browseCurrentName });
            GY.browseCurrent = d.id; GY.browseCurrentName = d.name;
            await renderDirList();
          };
          // 整行单击也能选（方便），但主入口是「选为目标」按钮
          open.onclick = () => selectDir(d, open);
          open.ondblclick = async () => {
            GY.browseStack.push({ id: GY.browseCurrent, name: GY.browseCurrentName });
            GY.browseCurrent = d.id; GY.browseCurrentName = d.name;
            await renderDirList();
          };
          open.appendChild(nameEl);
          open.appendChild(pick);
          open.appendChild(enter);
          dirListEl.appendChild(open);
        }
      } catch (err) {
        dirListEl.textContent = '加载失败：' + err.message;
        logLine('列目录失败：' + err.message, 'bad');
      }
    }
    UI.body.querySelector('#pfh-browse').onclick = async () => {
      browserEl.style.display = browserEl.style.display === 'none' ? 'block' : 'none';
      if (browserEl.style.display === 'block') await renderDirList();
    };
    UI.body.querySelector('#pfh-root').onclick = () => {
      // 「取消选择」＝回到页面当前目录，不是回到根目录。
      GY.targetChosen = false; GY.targetParentId = ''; GY.targetDirName = '';
      GY.pidManual = false;
      UI.pid.value = '';
      refreshTarget();
      logLine(`已取消选择，回到页面当前目录（${GY.parentId ? 'ID ' + GY.parentId : '顶层'}）`, 'ok');
    };
    UI.pid.onchange = () => {
      const v = UI.pid.value.trim();
      if (!v) {
        // 清空 = 取消手动指定，回到「页面当前目录」；不能当成「根目录」：
        // 否则读取用页面目录、上传却发空 parentId，显示和实际对不上。
        GY.targetChosen = false; GY.targetParentId = ''; GY.targetDirName = '';
        GY.pidManual = false;
        refreshTarget();
        logLine(`已清空手动 parentId，回到页面当前目录（${GY.parentId ? 'ID ' + GY.parentId : '顶层'}）`, 'ok');
        return;
      }
      GY.targetChosen = true;
      GY.targetParentId = v;
      GY.pidManual = true;    // 手填的 pid：既当导入目标，也当读取目录（页面换目录会自动作废）
      GY.targetDirName = '';
      refreshTarget();
      logLine(`目标目录已手动设为：${v}`, 'ok');
    };
    refreshTarget();
    UI.body.querySelector('#pfh-failjson').onclick = () => {
      let list = (GY.lastFailed || []).map(x => ({ ...x }));
      let fallback = false;
      if (!list.length) {
        // 页面刷新后内存记录没了：退回当前队列里的光鸭可导入条目（跑完一批后队列里只剩失败项）
        const q = queueFilterFor('guangya', loadQueue(), false);
        if (q.length) {
          list = q.map(x => ({
            name: x.name, path: x.path || x.name, size: Number(x.size) || 0,
            md5: x.md5 || '', gcid: x.gcid || '', cid: x.cid || '',
            source: x.source || '', reason: '',
          }));
          fallback = true;
        }
      }
      if (!list.length) { logLine('没有可导出的失败条目：本页最近一批没有失败记录，队列也是空的', 'warnc'); return; }
      // 和「导出 JSON」/ 123「下载未命中清单」同一套 portableJson 结构：补齐后可原样再导入，不用手工改格式
      const files = list.map(x => ({
        path: x.path || x.name, name: x.name, size: Number(x.size) || 0,
        md5: x.md5 || '', gcid: x.gcid || '', cid: x.cid || '',
      }));
      const out = portableJson(files, {
        note: '光鸭这批秒传失败的条目；补好文件/换小版本后可直接再导入本脚本',
        errors: list.filter(x => x.reason).map(x => ({ name: x.name, reason: x.reason })),
      });
      const ok = downloadJsonFile(buildJsonFilename('光鸭失败', files.length), JSON.stringify(out, null, 2));
      if (ok) logLine(`已导出失败 ${files.length} 条（与导出的 JSON 同格式，可再导入${fallback ? '；取自当前队列，不含失败原因' : ''}）`, 'ok');
      else logLine('导出失败：浏览器拦了下载', 'warnc');
    };
    UI.body.querySelector('#pfh-clearqueue').onclick = () => {
      const q = loadQueue();
      if (!q.length) { logLine('队列已经是空的', ''); return; }
      if (!confirm(`清空队列里的 ${q.length} 条？\n只清队列，不动网盘上的文件。`)) return;
      saveQueue([]);
      logLine(`已清空队列（${q.length} 条）`, 'ok');
      refreshQueue();
    };

    UI.body.querySelector('#pfh-import').onclick = () => {
      const text = UI.json.value.trim();
      if (!text) { logLine('先粘贴 JSON，或用「选择 JSON 文件」', 'warnc'); return; }
      let items;
      try { items = normalizeJson(text); }
      catch (err) { logLine('导入失败：' + err.message, 'bad'); return; }
      if (!items.length) { logLine('没有可导入条目', 'bad'); return; }
      gySetItems(items);
      const nG = items.filter(x => String(x.gcid || '').trim()).length;
      const nM = items.filter(x => String(x.md5 || '').trim()).length;
      logLine(`已解析 ${items.length} 条：gcid ${nG} · md5 ${nM}；可直接开始秒传，或勾选后存入队列`, (nG || nM) ? 'ok' : 'warnc');
    };
    UI.body.querySelector('#pfh-file').onclick = () => UI.body.querySelector('#pfh-fileinput').click();
    UI.body.querySelector('#pfh-fileinput').onchange = async (e) => {
      const f = e.target.files[0];
      if (f) {
        UI.json.value = await f.text();
        UI.body.querySelector('#pfh-import').click();
      }
      e.target.value = '';
    };
    UI.body.querySelector('#pfh-loadq').onclick = () => {
      fillJsonFromQueue(false);
    };
    // 请求头覆盖：持久化保存，省得每次刷新都要重填（仅兜底用，正常走自动捕获）
    try {
      const savedHdr = parse(storeGet(GY_HDR_KEY, ''))
      if (savedHdr && typeof savedHdr === 'object' && Object.keys(savedHdr).length) {
        GY.manualHeaders = savedHdr;
        UI.headers.value = JSON.stringify(savedHdr);
      }
    } catch { /* 忽略坏数据 */ }
    UI.headers.onchange = () => {
      const text = UI.headers.value.trim();
      if (!text) {
        GY.manualHeaders = {};
        storeSet(GY_HDR_KEY, '');
        refreshGyAuth();
        logLine('已清空请求头覆盖（回到自动捕获）', 'ok');
        return;
      }
      try {
        const obj = parse(text);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('不是 JSON 对象');
        GY.manualHeaders = normalizeHeaders(obj);
        storeSet(GY_HDR_KEY, JSON.stringify(GY.manualHeaders));
        refreshGyAuth();
        logLine(`已应用请求头覆盖（${Object.keys(GY.manualHeaders).length} 个字段，已保存）`, 'ok');
      } catch (e) { logLine('请求头覆盖不是合法 JSON 对象：' + e.message, 'bad'); }
    };
    UI.start.onclick = async () => {
      if (GY.running) return;
      if (!gyHeaders().authorization) { logLine('没捕获到 authorization：请登录后点开任意文件夹（让页面发出列表请求），或在「高级 / 兜底」里手填请求头', 'bad'); return; }
      let items;
      try { items = normalizeJson(UI.json.value); }
      catch (e) { logLine('JSON 解析失败：' + e.message, 'bad'); return; }
      if (!items.length) { logLine('没有可导入条目', 'bad'); return; }
      // 前置校验：gcid(40位) 与 md5(32位) 两条通道都支持，两者都为空才拦截
      const nGcid = items.filter(x => String(x.gcid || '').trim()).length;
      const nMd5Only = items.filter(x => !String(x.gcid || '').trim() && String(x.md5 || '').trim()).length;
      const noFp = items.filter(x => !String(x.gcid || '').trim() && !String(x.md5 || '').trim());
      logLine(`指纹分布：gcid ${nGcid} 条 · 仅 md5 ${nMd5Only} 条（走 MD5 通道）· 无指纹 ${noFp.length} 条`);
      if (noFp.length) {
        logLine(`拦截：${noFp.length}/${items.length} 条既没有 gcid 也没有 md5`, 'bad');
        logLine('仅含“文件名+大小”的清单无法凭空生成指纹。正确做法：登录 pan.xunlei.com → 勾选文件 → 点「读取勾选文件/目录」。', 'warnc');
        return;
      }
      const pid = effectiveParentId();
      // 目标一律冻结在条目上（空串＝顶层）：不冻结的话，批次跑一半时页面切目录会改写
      // GY.parentId，gyResolveParentId 的 fallback 会把后半批传进新目录。
      items = items.map(x => ({ ...x, parentId: pid }));
      // 真正的目录名（页面只给我们 id）：让「目标目录」这行有可核对的名字，而不是一句「页面捕获目录」
      let targetName = '全部文件（顶层）';
      if (pid) {
        const info = await gyDirInfo(pid).catch(() => ({ ok: false, name: '' }));
        targetName = GY.targetChosen
          ? (GY.targetDirName || info.name || '已选目录')
          : (info.name || '页面当前目录（名字没解析出来）');
        if (!info.ok) logLine(`⚠ 目录名解析失败（ID ${pid}）：拿不到名字就没法确认是哪一层；若核对时 0 命中，先点「读取」校正页面当前目录`, 'warnc');
        else if (!GY.targetChosen) logLine('提示：目标用的是页面捕获的目录 id。页面「返回上级」有时不刷新 id，若这里的名字不是当前所在目录，先点一次「读取」再传。', '');
      }
      GY.lastImportTarget = { pid, name: targetName };
      logLine(`目标目录：${targetName}${pid ? ` (ID ${pid})` : ' · 根目录'}`, 'ok');
      GY.running = true; GY.stopped = false; UI.start.disabled = true;
      const sum = { ok: 0, fail: 0, details: [], failItems: [] };
      const concStart = Math.min(CONFIG.guangya.concurrency, items.length);
      let concNow = concStart;   // 当前并发：撞到 172/173 额度拒绝降档；持续成功后可按阈值试探回升
      let lastDownAt = 0;
      let okStreak = 0;        // 自上次 172 以来连续成功条数（超限失败不计入也不打断）
      let rampNeed = GY_RAMP_MIN_OK;   // 本轮试探回升所需连续成功数（回升后再次撞 172 才翻倍，初始连续降档不翻倍）
      let rampedUp = false;    // 是否已试探回升过：用来区分「初始连续降档」与「回升后再次撞 172」
      const downshift = (code) => {
        okStreak = 0;
        const now = Date.now();
        if (concNow <= 1) {
          lastDownAt = now;
          if (rampedUp) { rampNeed = gyRampNeedAfterDown(rampNeed, true); rampedUp = false; }
          return;
        }
        if (now - lastDownAt < GY_DOWNSHIFT_COOLDOWN_MS) return;   // 冷却期内不连降
        lastDownAt = now;
        concNow--;
        if (rampedUp) { rampNeed = gyRampNeedAfterDown(rampNeed, true); rampedUp = false; }
        logLine(`  光鸭额度受限（${code}），并发自动降为 ${concNow}`, 'warnc');
      };
      logLine(`开始 ${items.length} 条，并发 ${concStart}`, 'ok');
      let cur = 0;
      let streakFail = 0;   // 连续失败计数：疑似限流/登录失效时及早停手，别把账号打穿
      const failKeys = new Set();   // 本批最终失败的条目键：跑完留在队列里，方便直接补跑
      async function worker(slot) {
        while (cur < items.length && !GY.stopped) {
          // 降档后多出来的 worker 不退出，休眠待命；若后续试探回升并发，它们能重新接单
          if (slot >= concNow) { await sleepJ(150); continue; }
          const it = items[cur++];
          const gs = String(it.gcid || '');
          if (DIAG) {
            const route = gs && it.cid ? '满血 gcid+cid'
              : gs ? '仅gcid（兼容通道，迅雷文件通常不通）'
                : it.md5 ? 'md5' : '无指纹';
            logLine(`[${cur}/${items.length}] ${it.name} | gcid=${gs ? gs.length + '位' + (it.gcidSrc ? '@' + it.gcidSrc : '') : '无'} cid=${it.cid ? '有' : '无'} → ${route}`);
          } else {
            logLine(`[${cur}/${items.length}] ${it.name} | gcid=${it.gcid ? '有' : '无'} cid=${it.cid ? '有' : '无'} · size=${Number(it.size) > 0 ? it.size : '缺失'}`);
          }
          let r = null;
          let lastErr = null;
          let errRetry = 0;      // 普通异常：照旧重试 1 次（约 1s）
          let quotaRetry = 0;    // 172/173 额度拒绝：单独计数，长退避多试几次（见 GY_QUOTA_RETRY_DELAYS）
          let lastOversize = false;  // 本条是否因服务端 173 超限而单次即停（不计入连续失败）
          for (;;) {
            try { r = await gyImportOne(it); lastErr = null; break; }
            catch (e) {
              lastErr = e;
              const qc = gyQuotaCode(e);
              // 服务端明确 173 大小超限且文件 >10GiB：一次即停（不重试、不降并发）；发请求前不拦截，会员额度高时 Step1 会直接放行
              const oversize = gyOversizeRejected(e);
              if (oversize) {
                lastOversize = true;
                logLine(`  触发非会员 10 GiB 单文件上限（Step1 173，当前 ${(oversize / 1073741824).toFixed(2)} GiB），单次即停：不重试、不降并发`, 'warnc');
                break;
              }
              if (qc) {
                downshift(qc);
                if (quotaRetry < GY_QUOTA_RETRY_DELAYS.length) {
                  const ms = GY_QUOTA_RETRY_DELAYS[quotaRetry++];
                  logLine(`  光鸭额度拒绝（${e.message}），${Math.round(ms / 1000)}s 后重试（${quotaRetry}/${GY_QUOTA_RETRY_DELAYS.length}）…`, 'warnc');
                  await sleepJ(ms);
                  continue;
                }
                break;   // 额度重试用尽 → 记失败
              }
              if (errRetry === 0) { errRetry++; logLine(`  网络异常（${e.message}），1s 后重试一次…`, 'warnc'); await sleepJ(1000); continue; }
              break;
            }
          }
          if (r && r.ok) {
            sum.ok++; streakFail = 0;
            // 核心：172 降档后不永久趴低——满足冷却+连续成功阈值就把并发试探回升 1 档（至多回到起始并发）
            if (concNow < concStart) {
              okStreak++;
              if (gyCanRampUp(concNow, concStart, okStreak, rampNeed, Date.now() - lastDownAt)) {
                const needUsed = rampNeed;
                concNow++;
                okStreak = 0;
                rampedUp = true;
                logLine(`  连续成功 ${needUsed} 条，并发试探回升至 ${concNow}`, '');
              }
            }
            logLine(`  ✓ 成功（${r.via || '秒传'}）${r.fileId || ''}`, 'ok');
            sum.details.push({ ok: true, name: it.name, via: r.via || '', reason: '' });
          } else {
            sum.fail++;
            if (!lastOversize) { streakFail++; okStreak = 0; } else streakFail = 0;   // 超限属预期内失败，不计入连续失败也不打断成功计数
            const reason = r ? (r.reason || '未知原因') : ('异常：' + (lastErr ? lastErr.message : '未知'));
            logLine('  ✗ ' + reason, 'bad');
            sum.details.push({ ok: false, name: it.name, reason });
            sum.failItems.push({ item: it, reason });   // 失败条目完整信息（供「下载失败 JSON」导出）
            failKeys.add(queueKey(it));
            if (streakFail >= 6) {
              GY.stopped = true;
              logLine(`连续失败 ${streakFail} 次，已自动停止（可能是被限流或登录态失效）。排查后可重新点「开始秒传」。`, 'bad');
              break;
            }
          }
          if (CONFIG.guangya.delayMs) await sleepJ(CONFIG.guangya.delayMs);
        }
      }
      await Promise.all(Array.from({ length: concStart }, (_, slot) => worker(slot)));
      GY.running = false; UI.start.disabled = false;
      logLine(`完成：成功 ${sum.ok} / 失败 ${sum.fail}`, sum.fail ? 'warnc' : 'ok');
      if (DIAG) {
        // 通道分布：能一眼看出这批是靠 gcid+cid 命中的，还是根本没走满血
        const via = {};
        sum.details.forEach(d => { if (d.ok) via[d.via || '未知'] = (via[d.via || '未知'] || 0) + 1; });
        const viaTxt = Object.entries(via).map(([k, v]) => `${k} ${v}`).join(' / ') || '无';
        // 失败分类：区分"库里确实没有""通道报错""缺 cid 没走满血""无指纹"
        const buckets = {
          '库里没有该文件': 0, '通道报错/未判定': 0, '缺 cid 只走兼容通道': 0, '无指纹': 0, '验证码/登录': 0, '其他': 0,
        };
        sum.details.filter(d => !d.ok).forEach(d => {
          const t = String(d.reason || '');
          if (/无指纹/.test(t)) buckets['无指纹']++;
          else if (/验证码|token|登录|401/.test(t)) buckets['验证码/登录']++;
          else if (/满血通道报错/.test(t)) buckets['通道报错/未判定']++;
          else if (/缺 cid/.test(t)) buckets['缺 cid 只走兼容通道']++;
          else if (/明确返回未命中/.test(t)) buckets['库里没有该文件']++;
          else buckets['其他']++;
        });
        const failTxt = Object.entries(buckets).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(' / ') || '无';
        logLine(`[诊断] 通道分布：${viaTxt}`, '');
        logLine(`[诊断] 失败分类：${failTxt}`, sum.fail ? 'warnc' : '');
        logLine('[诊断] ' + xlDiagLine(), '');
      }
      // 导入后核对：列一次目标目录，确认文件真的落在选的目录里
      if (sum.ok > 0 && GY.lastImportTarget && GY.lastImportTarget.pid) {
        try {
          const names = await gyListNames(GY.lastImportTarget.pid);
          if (names) {
            const okNames = sum.details.filter(d => d.ok).map(d => d.name);
            const landed = okNames.filter(n => names.has(n));
            logLine(`核对：目标目录「${GY.lastImportTarget.name}」里找到 ${landed.length}/${okNames.length} 个刚秒传的文件`,
              landed.length === okNames.length ? 'ok' : 'warnc');
            if (!landed.length) logLine('⚠ 目标目录里没找到刚秒传的文件——可能落到了别的目录，请确认「当前目标」选对后再试（或看 F12 的 Step1 请求体 parentId）', 'warnc');
          }
        } catch (e) { logLine('核对跳过：' + e.message, ''); }
      }
      const failed = sum.details.filter(d => !d.ok);
      if (failed.length) logLine(JSON.stringify(failed, null, 2), 'warnc');
      // 最近一批失败条目（完整字段 + 失败原因），供面板「下载失败 JSON」单独导出
      GY.lastFailed = sum.failItems.map(x => ({
        name: x.item.name, path: x.item.path || x.item.name, size: Number(x.item.size) || 0,
        md5: x.item.md5 || '', gcid: x.item.gcid || '', cid: x.item.cid || '',
        source: x.item.source || '', reason: x.reason || '',
      }));
      if (GY.lastFailed.length) logLine(`失败条目已记录：${GY.lastFailed.length} 条，可点「下载失败 JSON」单独导出`, '');
      // 批次结束处理队列：失败条目留在队列里，方便补跑（直接「读取队列 → 开始秒传」即可）。
      //   正常跑完：只保留本批失败的条目，其余清掉；
      //   中途停止：本批失败的 + 不在本批的条目留着，本批成功的清掉。
      const stillQ = loadQueue();
      const keep = gyQueueKeep(stillQ, items, failKeys, GY.stopped);
      const removed = stillQ.length - keep.length;
      if (removed > 0 || keep.length) saveQueue(keep);
      const keptFail = keep.filter(q => failKeys.has(queueKey(q))).length;
      if (keep.length) {
        logLine(`队列已更新：移除 ${removed} 条，保留 ${keep.length} 条${keptFail ? `（其中本批失败待补跑 ${keptFail} 条）` : ''}`, 'ok');
      } else if (removed > 0) {
        logLine(`已清空队列（${removed} 条）`, 'ok');
      }
      refreshQueue();
    };
    UI.stop.onclick = () => { GY.stopped = true; logLine('已请求停止…', 'warnc'); };
    UI.body.querySelector('#pfh-clear').onclick = () => { UI.log.textContent = ''; };
    setInterval(refreshGyAuth, 1500);
    refreshGyAuth();
    refreshQueue();
    watchQueue(refreshQueue);   // 迅雷页加队列后，本页条数自动更新
  }

  // ============================================================
  // 123 云盘面板
  // 依据：123 网页端 /b/api/file/upload_request + Reuse 判定
  // ============================================================
  const H3 = { items: [], checked: new Set(), busy: '', probe: null, loading: false, lastError: '', targetId: '', targetName: '', showAll: false, rowsOpen: false };

  function h3Token() { return String(localStorage.getItem('authorToken') || '').replace(/^Bearer\s+/i, ''); }
  function h3Uuid() { return String(localStorage.getItem('LoginUuid') || ''); }
  function h3Ready() { return !!(h3Token() && h3Uuid()); }
  function h3ParentId() {
    let hp = null;
    try {
      const raw = sessionStorage.getItem('filePath') || sessionStorage['filePath'];
      if (raw) { const d = typeof raw === 'string' ? parse(raw) : raw; if (d && Array.isArray(d.homeFilePath)) hp = d.homeFilePath; }
    } catch {}
    if (!hp) {
      const q = new URLSearchParams(location.search).get('homeFilePath');
      if (q) hp = q.split(',').filter(Boolean);
    }
    return String((hp && hp[hp.length - 1]) || 0);
  }
  function h3Headers() {
    return {
      'Content-Type': 'application/json;charset=UTF-8',
      Authorization: 'Bearer ' + h3Token(),
      platform: 'web', 'App-Version': '3', LoginUuid: h3Uuid(),
      Origin: location.origin, Referer: location.href,
    };
  }
  // ============================================================
  // 123 全局限速门（保守 AIMD + 60 秒滑动窗口）
  // ------------------------------------------------------------
  // 旧阈值约 15 QPS；2026-12-29 日志里间隔被自动降到 ~102ms（约 10 QPS）
  // 就触发 code 100011，说明 123 的阈值又收紧了，而且是账号级。
  // 同日边界诊断：并发 4、约 7.5 次/秒，第 150 次 / 20.3s 触发 100011（60s 窗口峰值 153 次）。
  // 2.4.37 起：所有请求共用一道闸门，起始 250ms、下限 200ms（≤5 QPS），
  // 每 20 次成功才 ×0.98；另加 60 秒最多 140 次请求的滑动窗口（贴近实测边界，留最小必要余量）。
  // 撞限流全局冷却（首次 120s 起、翻倍、封顶 5 分钟）并把间隔 ×1.8；之后靠持续成功缓慢回落。
  // ============================================================
  const H3G = {
    gap: 250, floor: 200, ceil: 2000,
    winMs: 60000, winMax: 140, recent: [],
    last: 0, cooldownUntil: 0, cooldownMs: 60000,
    okStreak: 0, hitWin: 0, hits: 0,
  };
  function h3RecentPrune(now) {
    const cut = now - H3G.winMs;
    while (H3G.recent.length && H3G.recent[0] <= cut) H3G.recent.shift();
  }
  async function h3Gate() {
    for (;;) {
      const now = Date.now();
      if (H3G.cooldownUntil > now) {
        const wait = H3G.cooldownUntil - now;
        logLine(`  123 冷却中，等 ${Math.ceil(wait / 1000)}s…`, 'warnc');
        await sleepJ(wait);
        continue;
      }
      const wait = H3G.last + H3G.gap - now;
      if (wait > 0) { await sleepJ(wait); continue; }
      h3RecentPrune(now);
      if (H3G.recent.length >= H3G.winMax) {
        const until = H3G.recent[H3G.recent.length - H3G.winMax] + H3G.winMs;
        const w = until - now;
        if (w > 0) {
          // 滑动窗口满后，每个槽位释放只差几百毫秒；这种短等待静默处理，避免日志刷屏
          if (w >= 2000) logLine(`  123 请求保护：60 秒内已发 ${H3G.recent.length} 次，等 ${Math.ceil(w / 1000)}s…`, 'warnc');
          await sleepJ(w);
          continue;
        }
      }
      H3G.last = now;
      H3G.recent.push(now);
      return;
    }
  }
  function h3RateLimited(r) {
    const code = String((r.json && r.json.code) ?? '');
    return r.status === 429 || code === '100011' || code === '429';
  }
  function h3Penalize(why) {
    const n = Date.now();
    if (n - H3G.hitWin > 60000) { H3G.hitWin = n; H3G.hits = 0; }
    H3G.hits++;
    // cooldownMs 初值 60000，首次翻倍后实际为 120s；之后 240s → 300s 封顶
    H3G.cooldownMs = Math.min(300000, Math.max(60000, H3G.cooldownMs * 2));
    H3G.cooldownUntil = n + H3G.cooldownMs;
    H3G.gap = Math.min(H3G.ceil, Math.max(H3G.floor, Math.round(H3G.gap * 1.8)));
    H3G.okStreak = 0;
    logLine(`  123 限流（${why}）→ 全局冷却 ${Math.round(H3G.cooldownMs / 1000)}s，间隔调到 ${H3G.gap}ms`, 'warnc');
    if (H3G.hits === 6) logLine('  60 秒内第 6 次撞限流：当前时段这个量级跑不动，建议少勾一些或换个时间', 'bad');
  }
  function h3Reward() {
    H3G.okStreak++;
    if (H3G.okStreak % 20 === 0) H3G.gap = Math.max(H3G.floor, Math.round(H3G.gap * 0.98));
    if (H3G.okStreak % 50 === 0 && H3G.cooldownMs > 120000) {
      H3G.cooldownMs = Math.max(120000, Math.round(H3G.cooldownMs * 0.9));
    }
  }
  // 123 的 fileId 是 19 位整数，超过 Number.MAX_SAFE_INTEGER。
  // JSON.parse 会先截断，之后 String() 也救不回来；这里只给裸长整数加引号，
  // 字符串内部不改，避免误伤文件名/哈希。16 位以上的 size 也会变字符串，
  // 下游统一 Number()，不影响大小判断。
  function h3Json(text) {
    const s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    let out = '', inStr = false, esc = false;
    for (let i = 0; i < s.length;) {
      const c = s[i];
      if (inStr) {
        out += c;
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        i++;
        continue;
      }
      if (c === '"') { inStr = true; out += c; i++; continue; }
      if (c === '-' || (c >= '0' && c <= '9')) {
        let j = i;
        if (s[j] === '-') j++;
        while (s[j] >= '0' && s[j] <= '9') j++;
        if (s[j] === '.') { j++; while (s[j] >= '0' && s[j] <= '9') j++; }
        if (s[j] === 'e' || s[j] === 'E') {
          j++;
          if (s[j] === '+' || s[j] === '-') j++;
          while (s[j] >= '0' && s[j] <= '9') j++;
        }
        const num = s.slice(i, j);
        out += /^-?\d{16,}$/.test(num) ? '"' + num + '"' : num;
        i = j;
        continue;
      }
      out += c;
      i++;
    }
    return JSON.parse(out);
  }
  // 根目录传数字 0；普通 ID 保持数字（兼容旧接口），
  // 只有超过 Number.MAX_SAFE_INTEGER 的长 ID 才原样传字符串，避免丢精度。
  function h3Id(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s || s === '0') return 0;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : s;
  }
  async function h3Fetch(path, opt) {
    opt = opt || {};
    const url = new URL(path, location.origin);
    if (opt.query) for (const [k, v] of Object.entries(opt.query)) url.searchParams.set(k, String(v));
    const method = opt.method || 'POST';
    const body = opt.body === undefined ? undefined : JSON.stringify(opt.body);
    let last = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      await h3Gate();
      try {
        const r = await fetch(url.toString(), { method, headers: h3Headers(), body });
        let j = {};
        try { j = h3Json(await r.text()); } catch {}
        last = { status: r.status, json: j };
        if (h3RateLimited(last)) {
          h3Penalize(`HTTP ${r.status}${j.code !== undefined ? ' code ' + j.code : ''}`);
          last.limited = true;
          continue;                       // 下一轮 h3Gate 会先等冷却结束
        }
        h3Reward();
        return last;
      } catch (e) {
        last = { status: 0, json: {} };
        if (attempt === 1) throw e;
        await sleepJ(1000);
      }
    }
    return last || { status: 429, json: {} };
  }
  async function h3ListAll(pid) {
    const out = [];
    const seen = new Set();
    const limit = 100;
    let next = '0';
    for (let page = 1; page <= 60; page++) {
      const r = await h3Fetch('/b/api/file/list/new', { method: 'GET', query: {
        driveId: '0', limit: String(limit), next: String(next), orderBy: 'file_name', orderDirection: 'asc',
        parentFileId: String(pid || 0), trashed: 'false', SearchData: '', Page: String(page),
        OnlyLookAbnormalFile: '0', event: 'homeListFile', operateType: '1', inDirectSpace: 'false',
      } });
      const j = r.json || {};
      if (j.code !== 0 && j.code !== undefined) {
        throw new Error(Number(j.code) === 100011
          ? '被限流（100011），隔一会儿再读取'
          : `list code ${j.code}: ${j.message || ''}`);
      }
      const d = j.data || {};
      const list = d.InfoList || [];
      // 按 FileId 去重：接口若忽略翻页参数、反复给第一页，这里能兜住，不会把同一批算成几倍
      let added = 0;
      for (const it of list) {
        const id = String(it.FileId ?? it.fileId ?? '');
        if (id && seen.has(id)) continue;
        if (id) seen.add(id);
        out.push(it);
        added++;
      }
      const total = Number(d.Total || 0);
      if (!added || list.length < limit) break;
      if (total && out.length >= total) break;
      const nx = String(d.Next ?? d.next ?? '');
      if (nx && nx !== '-1' && nx !== String(next)) next = nx;   // 接口给游标就用游标
    }
    return out;
  }
  // 只认 32 位 MD5（hex）。123 秒传接口要的就是它，不做其它编码的猜测。
  function h3Hash(v) {
    const t = String(v || '').trim();
    return /^[a-f0-9]{32}$/i.test(t) ? t.toLowerCase() : '';
  }

  // 123 的 etag 有两种写法：32 位 hex，或 Base62（约 22 字符，官方导出带
  // usesBase62EtagsInExport:true）。后者按 0-9a-zA-Z 字母表还原成 32 位 hex，
  // 与通用工具链的 optimized_etag_to_hex 一致：大端，不反转字节。
  function etagToHex(v, useBase62) {
    const t = String(v || '').trim();
    if (!t) return '';
    if (/^[a-f0-9]{32}$/i.test(t)) return t.toLowerCase();
    // 40 位 hex 是 SHA1 / 迅雷 GCID，不是 123 的 etag，不能被当 Base62 解
    if (/^[a-f0-9]{40}$/i.test(t)) return '';
    // 没声明是 Base62 时，只有长度像 Base62 的才当成 Base62 试（22 字符左右），
    // 40 位 SHA1、40 位 GCID 之类不会被误当 Base62
    if (!useBase62 && !/^[0-9A-Za-z]{20,24}$/.test(t)) return '';
    if (!/^[0-9A-Za-z]+$/.test(t)) return '';
    const alpha = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let num = 0n;
    for (const ch of t) {
      const d = alpha.indexOf(ch);
      if (d < 0) return '';
      num = num * 62n + BigInt(d);
    }
    let hex = num.toString(16);
    if (hex.length > 32) hex = hex.slice(-32);
    return hex.padStart(32, '0');
  }

  // 123 面板的条目：{ name, size, etag, path }，path 是相对当前目录的路径
  // 导入只吃两种：本脚本导出的 { files: [...] }，或裸数组 [{ name, size, md5 }]
  function h3Normalize(raw) {
    const arr = Array.isArray(raw) ? raw
      : (raw && Array.isArray(raw.files) ? raw.files : []);
    // 通用格式的公共前缀（第三方工具导出）：path 是相对短路径，导入时补回
    const cp = (!Array.isArray(raw) && raw && raw.commonPath)
      ? String(raw.commonPath).replace(/^\/+|\/+$/g, '') : '';
    // 官方导出的 etag 可能是 Base62，靠这个开关判断
    const useB62 = Boolean(!Array.isArray(raw) && raw && raw.usesBase62EtagsInExport === true);
    const out = [];
    for (const x of arr) {
      if (!x || typeof x !== 'object') continue;
      // 去掉前导斜杠，并剔除 "." / ".." 段：这两个会被当成目录名去建目录
      let path = String(x.path || x.name || '').replace(/^\/+/, '');
      if (cp && path && !path.startsWith(cp + '/')) path = cp + '/' + path;
      path = path.split('/').filter(p => p && p !== '.' && p !== '..').join('/');
      const size = Number(x.size || 0);
      if (!path || !size) continue;
      out.push({
        name: path.split('/').pop(),
        size,
        etag: etagToHex(x.etag || x.md5, useB62),
        path,
      });
    }
    return out;
  }

  // 按 path 逐级建目录，落点保持和导入时的层级一致
  async function h3EnsureDir(rootPid, relPath, cache) {
    const parts = String(relPath || '').split('/').filter(Boolean);
    parts.pop();                       // 最后一段是文件名
    let current = String(rootPid || 0);
    for (const part of parts) {
      const key = current + '|' + part;
      if (cache.has(key)) { current = cache.get(key); continue; }
      const r = await h3Mkdir(current, part);
      if (!r.ok) throw new Error(`建目录失败 ${part}: ${r.msg || '未知'}`);
      cache.set(key, r.id);
      current = r.id;
    }
    return current;
  }
  async function h3UploadReq(item, parentId) {
    const etag = h3Hash(item.etag);
    if (!etag) return { ok: false, code: 'no_etag', reuse: false, fileId: '', msg: '缺 32 位 MD5' };
    const r = await h3Fetch('/b/api/file/upload_request', { body: {
      driveId: 0, etag, fileName: item.name, parentFileId: h3Id(parentId),
      size: Number(item.size), type: 0, duplicate: 1,
      event: 'homeUploadFile', operateType: 1, RequestSource: null,
    } });
    const j = r.json || {};
    const d = j.data || {};
    return {
      ok: j.code === 0, code: j.code, limited: !!r.limited, reuse: !!(d.Reuse || d.reuse),
      fileId: String((d.Info && (d.Info.FileId || d.Info.fileId)) || d.FileId || ''),
      msg: String(j.message || ''),
    };
  }
  async function h3Mkdir(parentId, name) {
    const r = await h3Fetch('/b/api/file/upload_request', { body: {
      driveId: 0, duplicate: 1, etag: '', fileName: name, parentFileId: h3Id(parentId),
      size: 0, type: 1, NotReuse: true, event: 'newCreateFolder', operateType: 1, RequestSource: null,
    } });
    const d = (r.json && r.json.data) || {};
    const id = String(d.dirID || d.dirId || (d.Info && (d.Info.FileId || d.Info.fileId)) || '');
    return { ok: (r.json && r.json.code === 0 && !!id), id, msg: (r.json && r.json.message) || '' };
  }
  async function h3Trash(id, name, parentId) {
    if (!id) return { ok: false, msg: '缺目录 ID' };
    try {
      const r = await h3Fetch('/b/api/file/trash', { body: {
        driveId: 0,
        fileTrashInfoList: [{ fileId: h3Id(id), fileName: name, type: 1, size: 0, etag: '', s3KeyFlag: '', parentFileId: h3Id(parentId) }],
        operation: true, event: 'intoRecycle', operatePlace: 1, RequestSource: null, safeBox: false,
      } });
      const j = r.json || {};
      return { ok: j.code === 0, msg: String(j.message || '') };
    } catch (e) {
      return { ok: false, msg: e.message };
    }
  }
  function h3Selected() {
    return H3.items.filter((x, i) => H3.checked.has(i));
  }
  // 结果列表默认收起：几十上百条铺开会把下面的动作按钮（试探命中/存入队列/导出）挤到屏幕外
  function rowsToggleLink(attr, open) {
    return ` · <a href="#" ${attr}="1">${open ? '收起列表' : '展开列表'}</a>`;
  }
  function h3Render() {
    if (!UI.list) return;
    const n = H3.items.length;
    if (!n) {
      if (H3.loading) { UI.list.innerHTML = '<div class="hint">读取中…（大目录会慢，下面日志里有进度）</div>'; return; }
      if (H3.lastError) { UI.list.innerHTML = `<div class="hint bad">${esc(H3.lastError)}</div>`; return; }
      UI.list.innerHTML = '<div class="hint">点「读取勾选 / 当前目录」，或粘贴 JSON 后点「解析成列表」。</div>';
      return;
    }
    // 默认只列缺 etag 的：几十条全铺开会很难操作
    const nE = H3.items.filter(x => x.etag).length;
    const bad = H3.items.map((x, i) => ({ x, i })).filter(o => !o.x.etag);
    const rows = H3.showAll ? H3.items.map((x, i) => ({ x, i })) : (bad.length ? bad : H3.items.map((x, i) => ({ x, i })));
    const head = `<div class="hint" style="margin:2px 0 6px">${n} 个文件${H3.loading ? '（仍在读取…）' : ''} · 有 MD5 ${nE}`
      + (bad.length ? ` · <span class="bad">${bad.length} 个缺 MD5</span>` : ' · 全部可导出')
      + ` · <a href="#" data-h3-all="1">${H3.showAll ? '只看缺 MD5' : '显示全部'}</a>`
      + rowsToggleLink('data-h3-rows', H3.rowsOpen) + `</div>`;
    UI.list.innerHTML = head + (H3.rowsOpen ? `<div class="rows">${rows.map(({ x, i }) => `
      <label class="item">
        <input type="checkbox" data-h3-i="${i}" ${H3.checked.has(i) ? 'checked' : ''}>
        <span class="meta">
          <span class="nm">${esc(x.path || x.name)}</span>
          <span class="sub">${fmtSize(x.size)} · ${x.etag ? 'etag ' + esc(shortHash(x.etag)) : '<span class="bad">etag 缺</span>'}</span>
        </span>
      </label>`).join('')}</div>` : '');
    const toggle = UI.list.querySelector('[data-h3-all]');
    if (toggle) toggle.onclick = (ev) => { ev.preventDefault(); H3.showAll = !H3.showAll; H3.rowsOpen = true; h3Render(); };
    const rowsT = UI.list.querySelector('[data-h3-rows]');
    if (rowsT) rowsT.onclick = (ev) => { ev.preventDefault(); H3.rowsOpen = !H3.rowsOpen; h3Render(); };
    UI.list.querySelectorAll('input[data-h3-i]').forEach(cb => {
      cb.onchange = () => {
        const i = Number(cb.dataset.h3I);
        if (cb.checked) H3.checked.add(i); else H3.checked.delete(i);
      };
    });
  }
  // ---------- 页面勾选识别 ----------
  // 123 的行本身不带 selected 类（勾选态在 LABEL.mfy-checkbox-module__checked__* 上），
  // 但行里确实有 input[type=checkbox]:checked，两种写法都可能命中，所以两路都跑、合并结果。
  const H3_HEAD_WORDS = /^(名称|文件名|大小|类型|修改时间|上传时间|创建时间|操作|全选)$/;
  function domRowOf(el) {
    let node = el;
    for (let i = 0; i < 12 && node && node !== document.body; i++, node = node.parentElement) {
      if (node.tagName === 'TR') return node;
      const role = node.getAttribute && node.getAttribute('role');
      // 光鸭的行是 role="listitem"，123 的是 tr / role="row"
      if (role === 'row' || role === 'listitem') return node;
      if (node.getAttribute && node.getAttribute('data-state') === 'selected') return node;
      // 覆盖 table__row / file-item / listItem 这几种命名（允许多个下划线）
      if (/(file|list|table)[-_]{1,3}(item|row)|fileItem|listItem|tableRow|__row\b/i.test(String(node.className || ''))) return node;
    }
    return el.parentElement || el;
  }
  function domNameOf(row) {
    for (const el of row.querySelectorAll('[title]')) {
      const t = String(el.getAttribute('title') || '').trim();
      if (t && t.length < 300 && !H3_HEAD_WORDS.test(t)) return t;
    }
    const line = String(row.innerText || '').trim().split('\n').map(x => x.trim()).filter(Boolean)[0];
    if (line && line.length < 300 && !H3_HEAD_WORDS.test(line)) return line;
    return '';
  }
  function domEvidenceOf(via, el) {
    const chain = [];
    let n = el;
    for (let i = 0; i < 6 && n && n.nodeType === 1; i++, n = n.parentElement) {
      chain.push({
        tag: n.tagName ? n.tagName.toLowerCase() : '?',
        cls: String(n.className || '').replace(/\s+/g, '.').slice(0, 90),
        role: n.getAttribute && n.getAttribute('role'),
        state: n.getAttribute && n.getAttribute('data-state'),
        sel: n.getAttribute && (n.getAttribute('aria-selected') || n.getAttribute('aria-checked')),
      });
    }
    const r = (el && el.getBoundingClientRect) ? el.getBoundingClientRect() : {};
    return {
      via,
      chain,
      visible: !!(el && (el.offsetWidth || el.offsetHeight || (el.getClientRects && el.getClientRects().length))),
      x: Math.round(r.x || 0), y: Math.round(r.y || 0),
    };
  }
  function domEvidenceText(ev) {
    if (!ev) return '';
    const node = x => `${x.tag}${x.cls ? '.' + x.cls : ''}${x.role ? `[role=${x.role}]` : ''}${x.state ? `[data-state=${x.state}]` : ''}${x.sel ? `[aria=${x.sel}]` : ''}`;
    return `${ev.via} visible=${ev.visible}@${ev.x},${ev.y}：` + (ev.chain || []).map(node).join(' ← ');
  }
  function h3DomPickedNames() {
    const out = new Set();
    const sources = new Map();
    // 本脚本自己的面板也在文档里，且读完后默认全勾；不排除会把面板条目当成页面勾选。
    const inPanel = (el) => !!(el && el.closest && el.closest('#pfh'));
    const add = (name, via, el) => {
      if (!name) return;
      out.add(name);
      if (!sources.has(name)) sources.set(name, []);
      const arr = sources.get(name);
      if (arr.length < 3) arr.push(domEvidenceOf(via, el));
    };
    // 写法 0：光鸭的行直接挂 data-state="selected"（swangpan-file-list-table__row），最可靠
    document.querySelectorAll('[data-state="selected"]').forEach(row => {
      if (inPanel(row)) return;
      add(domNameOf(row), 'data-state=selected', row);
    });
    // 写法 A：先找处于勾选态的勾选框，再往上定位它所在的行
    document.querySelectorAll(
      'input[type="checkbox"]:checked, [class*="checkbox"][class*="checked"], [aria-checked="true"]'
    ).forEach(mark => {
      if (inPanel(mark)) return;
      const row = domRowOf(mark);
      add(domNameOf(row), 'checkbox', mark);
    });
    // 写法 B：扫行，行内带勾选框或有 selected 类都算
    document.querySelectorAll(
      '[class*="file-item"], [class*="fileItem"], [class*="list-item"], [class*="listItem"], [role="row"], [role="listitem"], tr'
    ).forEach(row => {
      if (inPanel(row)) return;
      let on = false;
      try {
        on = !!row.querySelector('input[type="checkbox"]:checked')
          || (row.matches && row.matches('[aria-selected="true"]'))
          || /(^|[\s_-])(selected|checked|is-selected|is-checked)([\s_-]|$)/i.test(String(row.className || ''));
      } catch {}
      if (!on) return;
      add(domNameOf(row), 'row-class', row);
    });
    out.sources = sources;
    return out;
  }
  // 页面上的名字会带不可见字符（零宽空格/BOM）、NBSP，也可能被界面截断。
  // 只做 trim/完全比对会出现「目录里明明有、脚本说匹配 0 项」，所以统一归一化后再比。
  function pickNorm(s) {
    return String(s == null ? '' : s).normalize('NFKC')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  function pickedHit(set, name) {
    const n = pickNorm(name);
    if (!n) return false;
    for (const cand of set) {
      const c = pickNorm(cand);
      if (!c) continue;
      if (c === n) return true;
      // 中部/尾部省略号：按片段顺序找，别整串 startsWith
      const parts = c.split(/[…]|\.{3,}/).map(x => x.trim()).filter(Boolean);
      if (parts.length > 1) {
        let at = 0;
        let ok = true;
        for (const p of parts) {
          const i = n.indexOf(p, at);
          if (i < 0) { ok = false; break; }
          at = i + p.length;
        }
        if (ok) return true;
        continue;
      }
      if (n.startsWith(c) || c.startsWith(n)) return true;
      // DOM 里可能拼了「文件夹」等尾注，或反过来只给了名字的一部分
      if (c.length >= 6 && (n.includes(c) || c.includes(n))) return true;
      const a = c.replace(/\.[^.]+$/, '');
      const b = n.replace(/\.[^.]+$/, '');
      if (a && a === b) return true;
    }
    return false;
  }

  async function h3ListDirs(pid) {
    const raw = await h3ListAll(pid);
    return raw.filter(x => Number(x.Type ?? x.type ?? 0) === 1)
      .map(x => ({ id: String(x.FileId || x.fileId || ''), name: String(x.FileName || x.fileName || '') }))
      .filter(x => x.id && x.name);
  }
  async function h3ReadTree(pid, picked, onLog, onFiles) {
    const out = [];
    // 只做防失控的兜底，不再限制正常的几千个目录；碰到上限必须明确提示，不能静默截断。
    const LIMIT_FILES = 200000, LIMIT_DIRS = 20000, MAX_DEPTH = 32;
    let dirs = 0, cut = '';
    const walk = async (id, prefix, depth) => {
      if (depth > MAX_DEPTH) { cut = cut || `目录嵌套超过 ${MAX_DEPTH} 层`; return; }
      if (dirs >= LIMIT_DIRS) { cut = cut || `目录数达到 ${LIMIT_DIRS}`; return; }
      if (out.length >= LIMIT_FILES) { cut = cut || `文件数达到 ${LIMIT_FILES}`; return; }
      dirs++;
      const raw = await h3ListAll(id);
      for (const x of raw) {
        const name = String(x.FileName || x.fileName || '');
        if (!name) continue;
        // 顶层按页面勾选过滤；勾了文件夹就整棵收进来
        if (depth === 0 && picked && picked.size && !pickedHit(picked, name)) continue;
        if (Number(x.Type ?? x.type ?? 0) === 1) {
          // 没勾选就只看当前层；勾了文件夹才往里走
          if (!picked || !picked.size) continue;
          await walk(String(x.FileId || x.fileId || ''), prefix ? prefix + '/' + name : name, depth + 1);
          continue;
        }
        const size = Number(x.Size || x.size || 0);
        if (!size) continue;
        out.push({
          name,
          size,
          etag: h3Hash(x.Etag || x.etag),
          path: prefix ? prefix + '/' + name : name,
        });
        if (out.length % 20 === 0) {
          if (onLog) onLog(`  已读到 ${out.length} 个文件（已查 ${dirs} 个目录）…`);
          if (onFiles) onFiles(out.slice());
        }
      }
    };
    await walk(pid, '', 0);
    if (cut && onLog) onLog(`注意：读取未完成（${cut}），结果被截断，请反馈或分批勾选`, 'warnc');
    if (onFiles) onFiles(out.slice());
    return out;
  }
  async function h3CopyText(text) {
    try { if (typeof GM_setClipboard === 'function') { GM_setClipboard(text, 'text'); return true; } } catch {}
    try {
      if (!navigator.clipboard) return false;
      await navigator.clipboard.writeText(text);   // 必须 await，否则失败也会被当成成功
      return true;
    } catch { return false; }
  }

  function init123Panel() {
    buildShell('123 云盘 · 秒传', `
      <div class="row">
        <button class="act" id="pfh-h3-read" style="flex:1">读取勾选 / 当前目录</button>
      </div>
      <div class="hint">勾选文件或文件夹后点读取，文件夹会展开；没勾选就读当前目录这一层。</div>
      <div id="pfh-list"></div>
      <div class="row">
        <button class="gh" id="pfh-h3-export">导出 JSON</button>
        <button class="gh" id="pfh-h3-copy">复制 JSON</button>
        <button class="gh" id="pfh-h3-enqueue">存入队列</button>
        <button class="gh" id="pfh-h3-importq">读取队列</button>
        <button class="gh" id="pfh-h3-clearq">清空队列</button>
      </div>
      <div class="hint">存入队列 = 把勾选条目放进队列；读取队列 = 从队列取带 MD5、且不是 123 自己存的条目（迅雷不提供 MD5，迅雷文件永远进不来）。</div>
      <div class="stat" id="pfh-h3-queue">队列：加载中…</div>
      <details class="adv">
        <summary>导入 JSON（粘贴或选文件）</summary>
        <textarea id="pfh-h3-json" rows="4" placeholder='{"files":[{"etag":"32位md5","size":123,"path":"a.mp4"}]}'></textarea>
        <div class="row">
          <button class="gh" id="pfh-h3-file">选择 JSON 文件</button>
          <button class="gh" id="pfh-h3-import">解析成列表</button>
        </div>
      </details>
      <input id="pfh-h3-fileinput" type="file" accept=".json,.txt" style="display:none">
      <div class="stat" id="pfh-h3-target">存放位置：页面当前目录</div>
      <div class="row">
        <button class="gh" id="pfh-h3-pick">选择目标文件夹</button>
        <button class="gh" id="pfh-h3-reset">取消选择</button>
      </div>
      <div id="pfh-h3-dirs" style="display:none;border:1px solid #313244;border-radius:8px;padding:6px;max-height:190px;overflow:auto;margin:6px 0"></div>
      <div class="row">
        <button class="act" id="pfh-h3-direct">开始秒传</button>
      </div>
      <div class="row">
        <button class="act" id="pfh-h3-probe">先试探</button>
        <button class="act" id="pfh-h3-run">只对命中项秒传</button>
      </div>
      <div class="row">
        <button class="gh" id="pfh-h3-miss">下载未命中清单</button>
      </div>
      <div class="log" id="pfh-log"></div>
    `);
    UI.list = UI.body.querySelector('#pfh-list');
    UI.h3Target = UI.body.querySelector('#pfh-h3-target');
    UI.h3Dirs = UI.body.querySelector('#pfh-h3-dirs');
    UI.h3Queue = UI.body.querySelector('#pfh-h3-queue');
    UI.log = UI.body.querySelector('#pfh-log');

    const refreshH3Queue = () => {
      const all = loadQueue();
      const usable = queueFilterFor('pan123', all, true).length;
      UI.h3Queue.textContent = `队列：${all.length} 条${all.length ? `（可导入 ${usable} 条）` : ''}`;
    };

    const setItems = (items) => {
      H3.items = items;
      H3.checked = new Set(items.map((x, i) => i));
      H3.probe = null;
      H3.rowsOpen = false;   // 新一批结果默认收起，面板不被撑长
      h3Render();
    };

    const h3b = { stack: [] };
    const h3TargetLabel = () => {
      UI.h3Target.textContent = H3.targetId
        ? `存放位置：${H3.targetName || H3.targetId} · ID ${H3.targetId}`
        : `存放位置：页面当前目录 · ID ${h3ParentId()}`;
    };
    const h3RenderDirs = (dirs) => {
      const box = UI.h3Dirs;
      const top = h3b.stack[h3b.stack.length - 1] || { id: '', name: '' };
      const crumbs = h3b.stack.map((s, i) => `<a href="#" data-h3b="${i}">${esc(s.name)}</a>`).join(' / ');
      box.innerHTML = `<div class="hint" style="margin:0 0 6px">${crumbs}</div>`
        + (dirs.length ? dirs.map(d => `
          <div class="row" style="margin:3px 0;align-items:center;gap:6px">
            <span style="flex:1;word-break:break-all">${esc(d.name)}</span>
            <button class="gh" data-h3b-in="${esc(d.id)}">进入</button>
            <button class="gh" data-h3b-sel="${esc(d.id)}" data-h3b-name="${esc(d.name)}">选为目标</button>
          </div>`).join('')
          : '<div class="hint">这个目录下没有子文件夹</div>')
        + `<div class="row" style="margin-top:6px"><button class="act" id="pfh-h3b-here">把「${esc(top.name)}」设为目标</button></div>`;
      box.querySelectorAll('[data-h3b]').forEach(a => { a.onclick = (ev) => {
        ev.preventDefault();
        h3b.stack = h3b.stack.slice(0, Number(a.dataset.h3b) + 1);
        const t = h3b.stack[h3b.stack.length - 1];
        h3LoadDirs(t.id);
      }; });
      box.querySelectorAll('[data-h3b-in]').forEach(b => { b.onclick = () => {
        const d = dirs.find(x => x.id === b.dataset.h3bIn);
        if (!d) return;
        h3b.stack.push(d);
        h3LoadDirs(d.id);
      }; });
      box.querySelectorAll('[data-h3b-sel]').forEach(b => { b.onclick = () => {
        H3.targetId = b.dataset.h3bSel;
        H3.targetName = b.dataset.h3bName || '';
        h3TargetLabel(); box.style.display = 'none'; h3b.stack = [];
        logLine(`目标目录已设为：${H3.targetName}`, 'ok');
      }; });
      const here = box.querySelector('#pfh-h3b-here');
      if (here) here.onclick = () => {
        H3.targetId = top.id; H3.targetName = top.name;
        h3TargetLabel(); box.style.display = 'none'; h3b.stack = [];
        logLine(`目标目录已设为：${H3.targetName}`, 'ok');
      };
    };
    const h3LoadDirs = async (id) => {
      UI.h3Dirs.style.display = 'block';
      UI.h3Dirs.innerHTML = '<div class="hint">读取中…</div>';
      try { h3RenderDirs(await h3ListDirs(id)); }
      catch (e) { UI.h3Dirs.innerHTML = `<div class="hint bad">列目录失败：${esc(e.message)}</div>`; }
    };
    UI.body.querySelector('#pfh-h3-pick').onclick = () => {
      const pid = String(h3ParentId() || '0');
      h3b.stack = [{ id: '0', name: '全部文件' }];
      if (pid !== '0' && pid !== '') h3b.stack.push({ id: pid, name: '当前目录' });
      h3LoadDirs(pid);
    };
    UI.body.querySelector('#pfh-h3-reset').onclick = () => {
      H3.targetId = ''; H3.targetName = '';
      h3TargetLabel(); UI.h3Dirs.style.display = 'none'; h3b.stack = [];
      logLine('目标已恢复为页面当前目录', 'ok');
    };
    h3TargetLabel();
    // 跟随 SPA 切目录：优先用 Tampermonkey 的 urlchange（覆盖 pushState/replaceState/popstate），
    // 管理器不支持时退回拦截 history，不做定时轮询
    let h3LastPid = String(h3ParentId());
    const h3WatchUrl = () => {
      const pid = String(h3ParentId());
      if (pid === h3LastPid) return;
      h3LastPid = pid;
      h3TargetLabel();
      if (UI.h3Dirs) UI.h3Dirs.style.display = 'none';   // 换了目录，旧的选择列表作废
      h3b.stack = [];
    };
    window.addEventListener('hashchange', h3WatchUrl);   // urlchange 不覆盖 hash 路由
    window.addEventListener('pageshow', h3WatchUrl);
    if (window.onurlchange === null) {
      window.addEventListener('urlchange', h3WatchUrl);
    } else {
      const h3Push = history.pushState;
      const h3Replace = history.replaceState;
      history.pushState = function () { h3Push.apply(this, arguments); h3WatchUrl(); };
      history.replaceState = function () { h3Replace.apply(this, arguments); h3WatchUrl(); };
      window.addEventListener('popstate', h3WatchUrl);
    }

    UI.body.querySelector('#pfh-h3-read').onclick = async (e) => {
      if (H3.busy) { logLine(`正在「${H3.busy}」中，稍等`, 'warnc'); return; }
      if (!h3Ready()) { logLine('未登录 123：请先登录后再打开文件列表页', 'bad'); return; }
      H3.busy = '读取'; H3.loading = true; H3.lastError = '';
      H3.items = []; H3.checked = new Set(); h3Render();     // 先清空，避免旧结果留着像累加
      e.target.disabled = true;
      try {
        const pid = h3ParentId();
        const picked = h3DomPickedNames();
        if (picked.size) logLine(`页面勾选了 ${picked.size} 项，只读这些（文件夹会展开）`);
        else logLine('页面没有勾选，读取当前目录（不递归子目录）');
        const files = await h3ReadTree(pid, picked, (m, c) => logLine(m, c), live => setItems(live));
        if (!files.length && picked.size) logLine('勾选项里没读到文件（可能是空文件夹）', 'warnc');
        if (!files.length) {
          H3.lastError = '这个目录下没有可读的文件（空目录，或全是文件夹）';
          logLine(H3.lastError, 'warnc');
          return;
        }
        setItems(files);
        const nE = files.filter(x => x.etag).length;
        logLine(`读取完成：${files.length} 个文件，${nE} 个有 MD5${nE < files.length ? `，${files.length - nE} 个缺` : ''}`, nE ? 'ok' : 'warnc');
      } catch (err) {
        H3.lastError = '读取失败：' + err.message;
        logLine('读取失败：' + err.message, 'bad');
      } finally { H3.busy = ''; H3.loading = false; h3Render(); e.target.disabled = false; }
    };

    // 开始秒传：跳过试探，直接对勾选条目打 upload_request。
    // 命中就落盘；未命中服务端只回上传参数，我们不传字节，不会留下空文件。
    UI.body.querySelector('#pfh-h3-direct').onclick = async (e) => {
      if (H3.busy) { logLine(`正在「${H3.busy}」中，稍等`, 'warnc'); return; }
      if (H3.probe && H3.probe.executed && H3.probe.direct
          && !confirm('这批已经秒传过一轮。再跑一次可能产生重复副本（123 会重命名成 xxx(1).mp4）。继续？')) return;
      // 列表还空着但文本框里有内容：先自动解析一遍，省一次点击
      if (!H3.items.length) {
        const txt = (UI.body.querySelector('#pfh-h3-json').value || '').trim();
        if (txt) { logLine('列表为空，先解析文本框里的内容…'); applyImport(txt); }
      }
      const picked = h3Selected();
      if (!picked.length) { logLine('没有勾选条目：先「读取勾选 / 当前目录」，或在列表上打勾', 'warnc'); return; }
      const sel = picked.filter(x => h3Hash(x.etag));
      if (!sel.length) { logLine(`勾选的 ${picked.length} 条都没有 32 位 MD5，123 只认 MD5，没法秒传`, 'bad'); return; }
      if (sel.length < picked.length) logLine(`跳过 ${picked.length - sel.length} 条缺 MD5 的，只秒传 ${sel.length} 条`, 'warnc');

      const pid = H3.targetId || h3ParentId();
      const targetName = H3.targetName || '页面当前目录';
      H3.busy = '秒传'; e.target.disabled = true;
      const res = { hits: [], misses: [], errors: [] };
      const dirCache = new Map();
      let limited = false;
      try {
        logLine(`开始秒传 ${sel.length} 条 → ${targetName}（直接打上传判重，不走试探）`);
        for (let i = 0; i < sel.length; i++) {
          const it = sel[i];
          const label = `[${i + 1}/${sel.length}] ${it.path || it.name}`;
          try {
            let target = pid;
            if (it.path && it.path.includes('/')) target = await h3EnsureDir(pid, it.path, dirCache);
            const r = await h3UploadReq(it, target);
            if (r.limited) { limited = true; logLine(`  第 ${i + 1} 条撞限流，本轮中止（已处理 ${i} 条）`, 'bad'); break; }
            if (!r.ok) {
              res.errors.push({ ...it, code: r.code, msg: r.msg });
              logLine(`${label} → ❌ ${r.msg || r.code}`, 'bad');
            } else if (r.reuse) {
              res.hits.push(it);
              logLine(`${label} → ✅ 已秒传`, 'ok');
            } else {
              res.misses.push(it);
              logLine(`${label} → ⚠ 云端没有同 MD5 副本，未创建（需真实上传）`, 'warnc');
            }
          } catch (err) {
            res.errors.push({ ...it, msg: err.message });
            logLine(`${label} → 失败：${err.message}`, 'bad');
          }
        }
        // 结果回填给「下载未命中清单」；executed 置位，避免再点「只对命中项秒传」重复跑
        H3.probe = { hits: res.hits, misses: res.misses, errors: res.errors, executed: true, direct: true };
        logLine(`秒传${limited ? '中止' : '完成'}：成功 ${res.hits.length} · 未命中 ${res.misses.length} · 错误 ${res.errors.length} · 间隔 ${H3G.gap}ms`,
          res.hits.length && !limited ? 'ok' : 'warnc');
        if (res.misses.length) logLine(`未命中 ${res.misses.length} 条：123 云端没有同 MD5 副本，只能真实上传；可点「下载未命中清单」留档`, 'warnc');
      } finally {
        H3.busy = ''; e.target.disabled = false;
      }
    };

    UI.body.querySelector('#pfh-h3-probe').onclick = async (e) => {
      if (H3.busy) { logLine(`正在「${H3.busy}」中，稍等`, 'warnc'); return; }
      const picked = h3Selected();
      const sel = picked.filter(x => x.etag);
      if (!picked.length) { logLine('没有勾选条目', 'warnc'); return; }
      if (!sel.length) { logLine(`勾选的 ${picked.length} 条都没有 MD5，没法试探`, 'warnc'); return; }
      if (sel.length < picked.length) logLine(`跳过 ${picked.length - sel.length} 条缺 MD5 的，只测有指纹的 ${sel.length} 条`, 'warnc');
      H3.busy = '试探'; e.target.disabled = true;
      const pid = H3.targetId || h3ParentId();
      const name = '_probe_' + Date.now();
      const res = { hits: [], misses: [], errors: [] };
      let hitLimit = false;
      let folder = null;
      try {
        folder = await h3Mkdir(pid, name);
        if (!folder.ok) { logLine('建临时目录失败：' + folder.msg, 'bad'); return; }
        logLine(`试探 ${sel.length} 条（临时目录 ${name}）…`);
        for (let i = 0; i < sel.length; i++) {
          const r = await h3UploadReq(sel[i], folder.id);
          if (r.limited) { hitLimit = true; logLine(`  第 ${i + 1} 条撞限流，本轮试探中止（已测 ${i} 条）`, 'bad'); break; }
          if (!r.ok) res.errors.push({ ...sel[i], code: r.code, msg: r.msg });
          else if (r.reuse) res.hits.push(sel[i]);
          else res.misses.push(sel[i]);
          if ((i + 1) % 10 === 0 || i === sel.length - 1) logLine(`  试探 ${i + 1}/${sel.length} · 命中 ${res.hits.length}`);
        }
        H3.probe = res;
        logLine(`试探${hitLimit ? '中止' : '完成'}：可秒传 ${res.hits.length} · 未命中 ${res.misses.length} · 错误 ${res.errors.length} · 间隔 ${H3G.gap}ms`, res.hits.length && !hitLimit ? 'ok' : 'warnc');
      } catch (err) {
        logLine('试探中断：' + err.message, 'bad');
        H3.probe = null;
      } finally {
        // 临时目录必须清理：正常结束、限流中止、异常、用户切走都要清。
        // 命中项在临时目录里留的是真实副本，删目录时一并进回收站。
        if (folder && folder.ok) {
          try {
            const t = await h3Trash(folder.id, name, pid);
            logLine(t.ok
              ? `临时目录已移入回收站（里面 ${res.hits.length} 个探测副本会随目录一起进回收站）`
              : `临时目录清理失败：${t.msg}，请到「${name}」手动删除`, t.ok ? '' : 'warnc');
          } catch (err) {
            logLine(`临时目录清理失败：${err.message}，请到「${name}」手动删除`, 'warnc');
          }
        }
        H3.busy = ''; e.target.disabled = false;
      }
    };

    UI.body.querySelector('#pfh-h3-run').onclick = async (e) => {
      if (H3.busy) { logLine(`正在「${H3.busy}」中，稍等`, 'warnc'); return; }
      if (!H3.probe || !H3.probe.hits.length) { logLine('还没有试探结果，或没有命中项', 'warnc'); return; }
      if (H3.probe.executed) { logLine('这批命中项已经执行过了；要重跑请重新试探或重新导入列表', 'warnc'); return; }
      H3.busy = '执行'; H3.probe.executed = true; e.target.disabled = true;
      const pid = H3.targetId || h3ParentId();
      const dirCache = new Map();
      let ok = 0;
      try {
        for (let i = 0; i < H3.probe.hits.length; i++) {
          const it = H3.probe.hits[i];
          let target = pid;
          try {
            if (it.path && it.path.includes('/')) target = await h3EnsureDir(pid, it.path, dirCache);
            const r = await h3UploadReq(it, target);
            if (r.limited) { logLine(`  第 ${i + 1} 条撞限流，本轮中止（已成功 ${ok} 条）`, 'bad'); break; }
            if (r.reuse) ok++;
            logLine(`[${i + 1}/${H3.probe.hits.length}] ${it.path || it.name} → ${r.reuse ? '✅ 已秒传' : '❌ ' + (r.msg || r.code)}`, r.reuse ? 'ok' : 'warnc');
          } catch (err) {
            logLine(`[${i + 1}/${H3.probe.hits.length}] ${it.path || it.name} → 失败：${err.message}`, 'bad');
          }
        }
        logLine(`执行完成：成功 ${ok}/${H3.probe.hits.length} · 间隔 ${H3G.gap}ms`, 'ok');
      } finally {
        H3.busy = ''; e.target.disabled = false;
      }
    };

    UI.body.querySelector('#pfh-h3-miss').onclick = () => {
      if (!H3.probe) { logLine('还没有试探结果', 'warnc'); return; }
      // 用和「导出 JSON」同一套 files 结构：补完文件后可原样再导入，不用手工改格式
      const files = H3.probe.misses
        .map(x => ({ path: x.path || x.name, etag: h3Hash(x.etag), size: Number(x.size) }))
        .filter(x => x.etag);
      const out = portableJson(files, {
        note: '目标 123 云端没有同 etag 副本；补齐文件后可直接再导入本脚本',
        errors: H3.probe.errors,
      });
      downloadJsonFile(buildJsonFilename('123未命中', files.length), JSON.stringify(out, null, 2));
      logLine(`已导出未命中 ${files.length} 条（与导出的 JSON 同格式，可再导入）`, 'ok');
    };

    // 面板勾选 → 导出用的 files[]；顺手把缺 MD5 的挑出来
    const buildExport = () => {
      const picked = h3Selected();
      const files = [];
      const skipped = [];
      for (const x of picked) {
        const etag = h3Hash(x.etag);
        if (!etag) { skipped.push(x); continue; }
        files.push({ path: x.path || x.name, etag, size: Number(x.size) });
      }
      return { picked, files, skipped };
    };
    const exportText = () => {
      const { files } = buildExport();
      if (!files.length) return '';
      return JSON.stringify(portableJson(files), null, 2);
    };

    UI.body.querySelector('#pfh-h3-export').onclick = () => {
      if (!H3.items.length) { logLine('列表是空的：先点「读取勾选 / 当前目录」，或「读取队列」/ 粘贴导入', 'warnc'); return; }
      const { picked, files, skipped } = buildExport();
      if (!picked.length) { logLine('面板里没有勾选条目，先在列表上打勾', 'warnc'); return; }
      if (!files.length) { logLine(`勾选的 ${picked.length} 条都没有 32 位 MD5，导不出可用的秒传 JSON`, 'bad'); return; }
      const name = buildJsonFilename('123秒传', files.length);
      const ok = downloadJsonFile(name, exportText());
      logLine(ok ? `已导出 ${files.length} 条 → ${name}` : '导出被浏览器拦了，改用「复制 JSON」', ok ? 'ok' : 'warnc');
      if (skipped.length) logLine(`跳过 ${skipped.length} 条：没有 32 位 MD5（123 只认 MD5）`, 'warnc');
    };

    UI.body.querySelector('#pfh-h3-copy').onclick = async () => {
      const { files } = buildExport();
      if (!files.length) { logLine('没有可复制的条目：列表为空，或勾选项都缺 MD5', 'warnc'); return; }
      const ok = await h3CopyText(exportText());
      logLine(ok ? `已复制 ${files.length} 条 JSON 到剪贴板` : '复制失败：浏览器不允许写剪贴板，改用「导出 JSON」', ok ? 'ok' : 'bad');
    };

    UI.body.querySelector('#pfh-h3-enqueue').onclick = () => {
      const { files, picked } = buildExport();
      if (!picked.length) { logLine('面板里没有勾选条目', 'warnc'); return; }
      if (!files.length) { logLine('勾选的条目都缺 MD5，入队也没用（光鸭拿不到指纹）', 'bad'); return; }
      const q = loadQueue();
      const seen = new Set(q.map(queueKey));
      let added = 0;
      for (const f of files) {
        const nm = String(f.path || '').split('/').pop();
        const key = queueKey({ name: nm, path: f.path, size: f.size });
        if (!nm || seen.has(key)) continue;
        seen.add(key);
        q.push({ name: nm, path: f.path || nm, size: Number(f.size) || 0, md5: f.etag, gcid: '', cid: '', source: 'pan123', addedAt: new Date().toISOString() });
        added++;
      }
      if (!added) { logLine('队列里已有这些条目，没有重复添加', ''); return; }
      saveQueue(q);
      logLine(`已入队 ${added} 条（队列共 ${q.length} 条）：到光鸭面板点「读取队列」即可秒传`, 'ok');
    };

    const applyImport = (text) => {
      if (!text) { logLine('先粘贴 JSON，或用「选择 JSON 文件」', 'warnc'); return []; }
      try {
        // 秒传链接文本（123FSLinkV1/V2$…）：不是 JSON，parse 只会原样返回字符串，必须单独走
        const linkRows = parseFsLinkText(text);
        if (linkRows) {
          if (!linkRows.length) {
            throw new Error('识别到秒传链接，但取不出 32 位 hex 指纹：V2 若为 Base62 编码本脚本不解码，请改用 JSON');
          }
          const items = h3Normalize(linkRows);
          if (!items.length) throw new Error('秒传链接里没有可用条目（需要 32 位 MD5 + 非零大小）');
          setItems(items);
          const nE = items.filter(x => x.etag).length;
          logLine(`从秒传链接导入 ${items.length} 条${nE < items.length ? `（${items.length - nE} 条缺 MD5）` : ''}`,
            nE === items.length ? 'ok' : 'warnc');
          return items;
        }
        const obj = parse(text);
        const items = h3Normalize(obj);
        if (!items.length) throw new Error('没有解析到文件条目（要 files[] 或数组，每条有 size 和 etag/md5）');
        setItems(items);
        const nE = items.filter(x => x.etag).length;
        logLine(`导入 ${items.length} 条 · 有 MD5 ${nE} 条${nE < items.length ? ` · 缺 ${items.length - nE} 条` : ''}`, nE === items.length ? 'ok' : 'warnc');
        if (nE < items.length) logLine('缺 MD5 的条目只能列出来，无法参与秒传或导出', 'warnc');
        return items;
      } catch (err) { logLine('导入失败：' + err.message, 'bad'); return []; }
    };

    UI.body.querySelector('#pfh-h3-clearq').onclick = () => {
      const q = loadQueue();
      if (!q.length) { logLine('队列已经是空的', ''); return; }
      if (!confirm(`清空队列里的 ${q.length} 条？\n只清队列，不动网盘上的文件。`)) return;
      saveQueue([]);
      logLine(`已清空队列（${q.length} 条）`, 'ok');
    };

    UI.body.querySelector('#pfh-h3-import').onclick = () => {
      applyImport(UI.body.querySelector('#pfh-h3-json').value.trim());
    };

    const h3FileInput = UI.body.querySelector('#pfh-h3-fileinput');
    UI.body.querySelector('#pfh-h3-file').onclick = () => h3FileInput.click();
    h3FileInput.onchange = async () => {
      const f = h3FileInput.files && h3FileInput.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        UI.body.querySelector('#pfh-h3-json').value = text;
        applyImport(text);
      } catch (err) { logLine('读文件失败：' + err.message, 'bad'); }
      finally { h3FileInput.value = ''; }
    };

    UI.body.querySelector('#pfh-h3-importq').onclick = () => {
      const all = loadQueue();
      const q = queueFilterFor('pan123', all, true);
      if (!all.length) { logLine('队列是空的：在光鸭或 123 面板点「存入队列」', 'warnc'); return; }
      if (!q.length) {
        const self = all.filter(x => String(x.source || '') === 'pan123').length;
        if (self === all.length) logLine(`队列里 ${all.length} 条都是 123 自己存的，已跳过；请从光鸭 / 迅雷存入后再读取`, 'warnc');
        else logLine(`队列里有 ${all.length} 条，但没有可导入的：需要带 MD5 且不是 123 自己存的（迅雷不提供 MD5，迅雷条目会被挡掉）`, 'warnc');
        return;
      }
      const items = q.map(x => ({ name: x.name, size: Number(x.size) || 0, etag: h3Hash(x.md5), path: x.path || x.name }))
        .filter(x => x.name && x.size > 0 && x.etag);
      if (!items.length) { logLine('队列里带 MD5 的条目没有可用的大小', 'warnc'); return; }
      setItems(items);
      logLine(`从队列取 ${items.length} 条（只取带 MD5 且非 123 自存的，队列共 ${all.length} 条）`, 'ok');
    };

    h3Render();
    refreshH3Queue();
    watchQueue(refreshH3Queue);
    logLine(`123 模式就绪：登录态 ${h3Ready() ? '✓' : '✗'} · 目录 ID ${h3ParentId()}`, h3Ready() ? 'ok' : 'warnc');
    if (!h3Ready()) logLine('未检测到登录态：请登录 123 云盘并刷新页面', 'warnc');
  }

  // ============================================================
  // 启动
  // ============================================================
  if (SITE === 'xunlei') initXunleiPanel();
  else if (SITE === 'guangya') initGuangyaPanel();
  else if (SITE === 'pan123') init123Panel();
  else log('当前站点不在支持列表（迅雷云盘 / 光鸭云盘 / 123 云盘）');
  log('已注入，站点=' + SITE + '，队列条数=' + loadQueue().length);
})();
