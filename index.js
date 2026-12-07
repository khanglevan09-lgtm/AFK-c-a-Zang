const mineflayer = require('mineflayer');
const express = require('express');
const net = require('net');
const dns = require('dns').promises;
const { SocksClient } = require('socks');

const app = express();
const port = process.env.PORT || 10000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// ÉP MÚI GIỜ VIỆT NAM TOÀN HỆ THỐNG
process.env.TZ = 'Asia/Ho_Chi_Minh';

const systemStartTime = Date.now();
const botsMap = new Map();
let botIdCounter = 1;
let lastBot1JoinTime = 0;
let lastCommandDispatchTime = 0;

// Kho proxy dự phòng riêng cho Bot 2+ (không bao giờ dùng cho Bot 1)
let autoProxyPool = [];
let lastProxyFetchTime = 0;
let isFetchingProxyPool = false;
const badProxies = new Map(); // proxy -> expireTimestamp

function getVNTime() {
  return new Date().toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

function isIgnorableSocketError(err) {
  const code = err && err.code;
  const msg = String((err && err.message) || '').toLowerCase();
  return (
    code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ERR_STREAM_WRITE_AFTER_END' ||
    msg.includes('epipe') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('timed out') ||
    msg.includes('socket closed') ||
    msg.includes('proxy')
  );
}

function isWrongPasswordKick(reason) {
  const raw = String(reason || '').toLowerCase();
  const norm = normalizeText(reason);
  return (
    raw.includes('sᴀɪ ᴍậᴛ ᴋʜẩᴜ') ||
    norm.includes('sai mat khau') ||
    norm.includes('wrong password') ||
    norm.includes('invalid password')
  );
}

function isDuplicateIpKick(reason) {
  const raw = String(reason || '').toLowerCase();
  const norm = normalizeText(reason);
  return (
    raw.includes('ᴄùɴɢ ɪᴘ') ||
    raw.includes('ɴɢườɪ ᴋʜáᴄ') ||
    norm.includes('cung ip') ||
    norm.includes('nguoi khac') ||
    norm.includes('already') ||
    norm.includes('same ip') ||
    norm.includes('max player') ||
    norm.includes('too many')
  );
}

function parseProxyString(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let host = trimmed;
  let portNum = 1080;
  let userId = undefined;
  let password = undefined;

  if (trimmed.includes('@')) {
    const atIdx = trimmed.lastIndexOf('@');
    const authPart = trimmed.slice(0, atIdx);
    const addrPart = trimmed.slice(atIdx + 1);

    const colonAuth = authPart.indexOf(':');
    if (colonAuth !== -1) {
      userId = authPart.slice(0, colonAuth);
      password = authPart.slice(colonAuth + 1);
    }

    const colonAddr = addrPart.lastIndexOf(':');
    if (colonAddr !== -1) {
      host = addrPart.slice(0, colonAddr);
      portNum = parseInt(addrPart.slice(colonAddr + 1), 10) || 1080;
    } else {
      host = addrPart;
    }
  } else {
    const colonAddr = trimmed.lastIndexOf(':');
    if (colonAddr !== -1) {
      host = trimmed.slice(0, colonAddr);
      portNum = parseInt(trimmed.slice(colonAddr + 1), 10) || 1080;
    }
  }

  if (!host) return null;
  return {
    raw: trimmed,
    host,
    port: portNum,
    type: 5,
    userId,
    password
  };
}

// Kiểm tra proxy có mở cổng TCP/SOCKS5 thật không (nhanh, ít bị kẹt lâu)
function checkProxyReachable(proxyStr, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const parsed = parseProxyString(proxyStr);
    if (!parsed) return resolve(false);

    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      resolve(ok);
    };

    const sock = net.connect({ host: parsed.host, port: parsed.port });
    sock.setTimeout(timeoutMs);

    sock.on('connect', () => {
      // Thử bắt tay SOCKS5 greeting cơ bản (0x05, 1 method: 0x00 no-auth)
      try {
        sock.write(Buffer.from([0x05, 0x01, 0x00]));
      } catch (e) {
        sock.destroy();
        finish(false);
        return;
      }
      sock.once('data', (chunk) => {
        sock.destroy();
        finish(Boolean(chunk && chunk.length >= 2 && chunk[0] === 0x05));
      });
    });

    sock.on('timeout', () => {
      sock.destroy();
      finish(false);
    });

    sock.on('error', () => {
      sock.destroy();
      finish(false);
    });
  });
}

// Nạp danh sách proxy dự phòng (ưu tiên BACKUP_PROXIES trong ENV, sau đó mới lấy nguồn SOCKS5 công cộng)
async function refreshAutoProxyPool(force = false) {
  const now = Date.now();
  if (!force && autoProxyPool.length >= 5 && now - lastProxyFetchTime < 8 * 60 * 1000) {
    return autoProxyPool;
  }
  if (isFetchingProxyPool) {
    return autoProxyPool;
  }

  isFetchingProxyPool = true;
  lastProxyFetchTime = now;

  try {
    const list = [];
    if (process.env.BACKUP_PROXIES) {
      process.env.BACKUP_PROXIES.split(/[\s,;]+/).forEach((p) => {
        if (p && p.includes(':')) list.push(p.trim());
      });
    }

    const sources = [
      'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
      'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt',
      'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
      'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=4000&country=all'
    ];

    for (const url of sources) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4500);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          const text = await res.text();
          text.split(/\r?\n/).forEach((line) => {
            const clean = line.trim();
            if (/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(clean)) {
              list.push(clean);
            }
          });
        }
      } catch (e) {}
    }

    // Giữ BACKUP_PROXIES lên đầu, phần còn lại trộn ngẫu nhiên
    const envSet = new Set(
      (process.env.BACKUP_PROXIES || '')
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const envList = list.filter((p) => envSet.has(p));
    const pubList = Array.from(new Set(list.filter((p) => !envSet.has(p))));

    for (let i = pubList.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pubList[i], pubList[j]] = [pubList[j], pubList[i]];
    }

    autoProxyPool = Array.from(new Set([...envList, ...pubList])).slice(0, 300);
    return autoProxyPool;
  } finally {
    isFetchingProxyPool = false;
  }
}

async function pickNextCandidateProxy(usedProxiesSet) {
  let pool = await refreshAutoProxyPool(false);
  if (pool.length === 0) {
    pool = await refreshAutoProxyPool(true);
  }

  const now = Date.now();
  for (const [k, exp] of badProxies.entries()) {
    if (exp <= now) badProxies.delete(k);
  }

  const candidates = pool.filter((p) => !badProxies.has(p) && !usedProxiesSet.has(p)).slice(0, 30);
  for (let i = 0; i < candidates.length; i += 6) {
    const batch = candidates.slice(i, i + 6);
    const checks = await Promise.all(
      batch.map(async (p) => ((await checkProxyReachable(p, 2400)) ? p : null))
    );
    const alive = checks.find(Boolean);
    if (alive) return alive;
    batch.forEach((p) => badProxies.set(p, Date.now() + 12 * 60 * 1000));
  }

  // Nếu toàn bộ danh sách tạm thời bị đánh dấu xấu, thử lại 1 vài proxy cũ chưa dùng
  const fallbackList = pool.filter((p) => !usedProxiesSet.has(p)).slice(0, 8);
  for (const p of fallbackList) {
    if (await checkProxyReachable(p, 2600)) return p;
  }

  return null;
}

async function resolveMinecraftEndpoint(host, portNum) {
  const cleanHost = (host || '').trim();
  const fallbackPort = parseInt(portNum, 10) || 25565;

  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanHost) || cleanHost.includes(':');
  if (!isIp && cleanHost) {
    try {
      const srvRecords = await dns.resolveSrv(`_minecraft._tcp.${cleanHost}`);
      if (Array.isArray(srvRecords) && srvRecords.length > 0) {
        srvRecords.sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
        const best = srvRecords[0];
        return {
          host: best.name.replace(/\.$/, ''),
          port: parseInt(best.port, 10) || fallbackPort
        };
      }
    } catch (e) {}
  }

  return {
    host: cleanHost,
    port: fallbackPort
  };
}

// ============================================================================
// LỚP QUẢN LÝ TỪNG BOT ĐỘC LẬP
// - Bot 1 (id === 1): Luôn kết nối mặc định (trực tiếp hoặc proxy tay nếu tự điền)
// - Bot 2+ (id > 1): Tự dò mọi cách kết nối độc lập, không ảnh hưởng Bot 1
// ============================================================================
class BotInstance {
  constructor(id, config = {}) {
    this.id = id;
    this.isPrimaryBot = id === 1;
    this.username = config.username || `Bot_${id}`;
    this.password = config.password || 'YourPasswordHere';
    this.host = config.host || 'vangioinetwork.xyz';
    this.port = parseInt(config.port, 10) || 25565;
    this.proxy = config.proxy || ''; // Proxy người dùng nhập tay
    this.activeAutoProxy = ''; // Proxy tự động cấp cho Bot 2+

    this.toggles = {
      thien: false,
      ngoi: false,
      attackLeft: false,
      attackRight: false,
      skill1: false,
      skill2: false,
      skill3: false,
      fightSkill1: false,
      fightSkill2: false,
      fightSkill3: false
    };

    this.attackLeftIntervalMs = 800;
    this.attackRightIntervalMs = 800;
    this.hotbarEnabled = [false, false, false, false, false, false, false, false, false];
    this.hotbarHoldDurationSec = 5;
    this.currentHotbarCycleIndex = 0;

    this.bot = null;
    this.isManualStopped = false;
    this.isConnecting = false;
    this.isFirstSpawn = true;
    this.statusText = 'KHỞI TẠO';
    this.statusType = 'off';

    this.reconnectStage = 1;
    this.stage1Attempts = 0;
    this.stage2Attempts = 0;
    this.disconnectStartTime = null;
    this.nextActionTimestamp = 0;
    this.preferDirectFallbackForBot2 = false;

    this.priorityQueue = [];
    this.autoQueue = [];
    this.isProcessingQueue = false;
    this._lastErrorSignature = '';
    this._lastErrorTime = 0;
    this.highPingCount = 0;

    this.timers = {
      reconnect: null,
      sleep2Min: null,
      action: null,
      entityTrim: null,
      posCheck: null,
      watchdog: null,
      ping: null,
      login1: null,
      login2: null,
      respawn: null,
      queue: null,
      stagger: null
    };

    this.intervals = {
      attackLeft: null,
      attackRight: null,
      skillMaster: null,
      hotbar: null
    };

    this.currentCoords = 'Đang xác định...';
    this.currentPing = 0;
    this.lastTimeAge = 0;
    this.lastTimeAgeUpdate = Date.now();
    this.lastActionTime = Date.now();

    this.chatLogs = [];
    this.errorLogs = [];
    this.mentionLogs = [];
  }

  getEffectiveProxyDisplay() {
    if (this.proxy) return this.proxy;
    if (this.isPrimaryBot) return 'Mặc định (Trực tiếp)';
    if (this.activeAutoProxy) return `Auto SOCKS5: ${this.activeAutoProxy}`;
    return this.preferDirectFallbackForBot2 ? 'Dự phòng (Trực tiếp)' : 'Auto SOCKS5 (Đang dò)';
  }

  addChatLog(msg) {
    const clean = String(msg || '').trim();
    if (!clean) return;
    this.chatLogs.unshift(`[${getVNTime()}] ${clean}`);
    if (this.chatLogs.length > 40) this.chatLogs.pop();
  }

  addErrorLog(type, details, extra = {}) {
    const detailStr = String(details);
    const sig = `${type}|${detailStr}`;
    const now = Date.now();
    if (sig === this._lastErrorSignature && now - this._lastErrorTime < 2500) {
      return;
    }
    this._lastErrorSignature = sig;
    this._lastErrorTime = now;

    this.errorLogs.unshift({
      time: getVNTime(),
      type,
      details: detailStr,
      bot: this.username,
      target: `${this.host}:${this.port}`,
      proxy: this.getEffectiveProxyDisplay(),
      stage: extra.stage !== undefined ? extra.stage : this.reconnectStage
    });
    if (this.errorLogs.length > 35) this.errorLogs.pop();
  }

  addMentionLog(msg) {
    this.mentionLogs.unshift({ time: getVNTime(), text: msg });
    if (this.mentionLogs.length > 25) this.mentionLogs.pop();
  }

  getHeldItemName() {
    if (!this.bot || !this.bot.heldItem) return 'Tay không';
    const item = this.bot.heldItem;
    return item.customName || item.displayName || item.name || 'Vật phẩm';
  }

  enqueueChat(msg, isSystemAuto = true) {
    if (!msg || this.isManualStopped) return;
    if (!this.bot || !this.bot._client || this.bot._client.state !== 'play') return;

    const cleanMsg = String(msg).trim();
    if (!cleanMsg) return;

    if (!isSystemAuto) {
      this.priorityQueue.push(cleanMsg);
    } else if (this.autoQueue.length < 4) {
      if (!this.autoQueue.includes(cleanMsg)) {
        this.autoQueue.push(cleanMsg);
      }
    }
    this.processCommandQueue();
  }

  processCommandQueue() {
    if (this.isProcessingQueue) return;

    let nextMsg = null;
    let isManual = false;

    if (this.priorityQueue.length > 0) {
      nextMsg = this.priorityQueue.shift();
      isManual = true;
    } else if (this.autoQueue.length > 0) {
      nextMsg = this.autoQueue.shift();
      isManual = false;
    }

    if (!nextMsg) return;

    this.isProcessingQueue = true;

    const now = Date.now();
    const globalMinGap = isManual ? 250 : 950;
    const waitMs = Math.max(isManual ? 150 : 550, lastCommandDispatchTime + globalMinGap - now);
    lastCommandDispatchTime = now + waitMs;

    this.timers.queue = setTimeout(() => {
      this.isProcessingQueue = false;
      if (this.bot && this.bot._client && this.bot._client.state === 'play' && !this.isManualStopped) {
        try {
          this.bot.chat(nextMsg);
        } catch (e) {
          if (!isIgnorableSocketError(e)) {
            this.addErrorLog('Lỗi Gửi Lệnh', e.message);
          }
        }
      }
      this.processCommandQueue();
    }, waitMs);
  }

  syncSneakState() {
    if (!this.bot || !this.bot.entity || !this.bot._client || this.bot._client.state !== 'play') return;
    try {
      this.bot.setControlState('sneak', Boolean(this.toggles.ngoi));
    } catch (e) {}
  }

  stopFeatureLoops() {
    Object.keys(this.intervals).forEach((k) => {
      if (this.intervals[k]) {
        clearInterval(this.intervals[k]);
        this.intervals[k] = null;
      }
    });
  }

  restartLoops() {
    this.stopFeatureLoops();
    if (!this.bot || !this.bot.entity || !this.bot._client || this.bot._client.state !== 'play' || this.isManualStopped) {
      return;
    }

    this.syncSneakState();

    if (this.toggles.attackLeft) {
      const safeLeft = Math.max(450, this.attackLeftIntervalMs);
      this.intervals.attackLeft = setInterval(() => {
        if (this.bot && this.bot.entity && this.bot._client?.state === 'play' && !this.isManualStopped) {
          try { this.bot.swingArm('right'); } catch (e) {}
        }
      }, safeLeft);
    }

    if (this.toggles.attackRight) {
      const safeRight = Math.max(450, this.attackRightIntervalMs);
      this.intervals.attackRight = setInterval(() => {
        if (this.bot && this.bot.entity && this.bot._client?.state === 'play' && !this.isManualStopped) {
          try { this.bot.activateItem(); } catch (e) {}
        }
      }, safeRight);
    }

    const hasAnySkill =
      this.toggles.skill1 || this.toggles.skill2 || this.toggles.skill3 ||
      this.toggles.fightSkill1 || this.toggles.fightSkill2 || this.toggles.fightSkill3;

    if (hasAnySkill) {
      const skillIntervalMs = 12000 + ((this.id - 1) * 1800);
      this.intervals.skillMaster = setInterval(() => {
        if (!this.bot || this.bot._client?.state !== 'play' || this.isManualStopped) return;
        if (this.toggles.skill1) this.enqueueChat('/kinang_1', true);
        if (this.toggles.skill2) this.enqueueChat('/kinang_2', true);
        if (this.toggles.skill3) this.enqueueChat('/kinang_3', true);
        if (this.toggles.fightSkill1) this.enqueueChat('/fightingskill_1', true);
        if (this.toggles.fightSkill2) this.enqueueChat('/fightingskill_2', true);
        if (this.toggles.fightSkill3) this.enqueueChat('/fightingskill_3', true);
      }, skillIntervalMs);
    }

    const activeSlots = this.hotbarEnabled.map((enabled, idx) => (enabled ? idx : -1)).filter((idx) => idx !== -1);
    if (activeSlots.length === 1) {
      try { this.bot.setQuickBarSlot(activeSlots[0]); } catch (e) {}
    } else if (activeSlots.length > 1) {
      this.intervals.hotbar = setInterval(() => {
        if (this.bot && this.bot.entity && this.bot._client?.state === 'play' && !this.isManualStopped) {
          this.currentHotbarCycleIndex = (this.currentHotbarCycleIndex + 1) % activeSlots.length;
          try { this.bot.setQuickBarSlot(activeSlots[this.currentHotbarCycleIndex]); } catch (e) {}
        }
      }, this.hotbarHoldDurationSec * 1000);
    }
  }

  cleanupSocketOnly() {
    this.stopFeatureLoops();
    this.priorityQueue = [];
    this.autoQueue = [];
    this.isProcessingQueue = false;
    this.currentCoords = 'Đang xác định...';
    this.currentPing = 0;
    this.highPingCount = 0;

    const timerKeysToClear = ['action', 'entityTrim', 'posCheck', 'watchdog', 'ping', 'login1', 'login2', 'respawn', 'queue', 'stagger'];
    timerKeysToClear.forEach((k) => {
      if (this.timers[k]) {
        clearTimeout(this.timers[k]);
        clearInterval(this.timers[k]);
        this.timers[k] = null;
      }
    });

    if (this.bot) {
      const oldBot = this.bot;
      this.bot = null;
      try {
        oldBot.removeAllListeners();
        if (oldBot._client) {
          oldBot._client.on('error', () => {});
          oldBot._client.removeAllListeners('kicked');
          oldBot._client.removeAllListeners('end');
          oldBot._client.end();
        }
        oldBot.end();
      } catch (e) {}
    }

    if (global.gc) {
      try { global.gc(); } catch (e) {}
    }
  }

  fullStop(reasonText = 'ĐÃ TẮT THỦ CÔNG') {
    this.isManualStopped = true;
    this.isConnecting = false;
    this.statusType = 'pause';
    this.statusText = reasonText;
    this.nextActionTimestamp = 0;
    if (this.timers.reconnect) { clearTimeout(this.timers.reconnect); this.timers.reconnect = null; }
    if (this.timers.sleep2Min) { clearTimeout(this.timers.sleep2Min); this.timers.sleep2Min = null; }
    this.cleanupSocketOnly();
  }

  scheduleNextAction() {
    if (this.timers.action) clearTimeout(this.timers.action);
    if (this.isManualStopped || !this.bot || !this.bot.entity || !this.bot._client) return;

    this.lastActionTime = Date.now();
    try {
      if (!this.toggles.attackLeft && !this.toggles.attackRight) {
        this.bot.swingArm('right');
      }
      this.syncSneakState();
    } catch (e) {}

    this.timers.action = setTimeout(() => this.scheduleNextAction(), 25000);
  }

  executeActiveFeaturesOnSpawn() {
    if (!this.bot || !this.bot.entity || !this.bot._client || this.isManualStopped) return;

    if (this.toggles.thien) this.enqueueChat('/thien', true);
    if (this.toggles.skill1) this.enqueueChat('/kinang_1', true);
    if (this.toggles.skill2) this.enqueueChat('/kinang_2', true);
    if (this.toggles.skill3) this.enqueueChat('/kinang_3', true);
    if (this.toggles.fightSkill1) this.enqueueChat('/fightingskill_1', true);
    if (this.toggles.fightSkill2) this.enqueueChat('/fightingskill_2', true);
    if (this.toggles.fightSkill3) this.enqueueChat('/fightingskill_3', true);

    this.restartLoops();
  }

  // Chọn đường kết nối cho Bot hiện tại:
  // - Bot 1: Luôn giữ kết nối mặc định (hoặc proxy nếu tự nhập tay)
  // - Bot 2+: Ưu tiên proxy tay (nếu có), nếu không thì tự dò SOCKS5 sống, luân phiên thử đường dự phòng khi cần
  async selectConnectionPlanForBot(endpoint) {
    if (this.proxy) {
      return { mode: 'manual_proxy', proxyStr: this.proxy };
    }

    if (this.isPrimaryBot) {
      return { mode: 'default_direct', proxyStr: '' };
    }

    // Với Bot 2+: luân phiên giữa dò SOCKS5 proxy và thử đường trực tiếp dự phòng để không bị kẹt ở 1 hướng
    if (this.preferDirectFallbackForBot2) {
      this.preferDirectFallbackForBot2 = false;
      return { mode: 'bot2_direct_fallback', proxyStr: '' };
    }

    this.statusText = 'ĐANG DÒ PROXY CHO BOT 2+...';
    const used = new Set();
    for (const b of botsMap.values()) {
      if (b.id === this.id) continue;
      if (b.proxy) used.add(b.proxy);
      if (b.activeAutoProxy) used.add(b.activeAutoProxy);
    }

    const foundProxy = await pickNextCandidateProxy(used);
    if (foundProxy) {
      this.activeAutoProxy = foundProxy;
      this.preferDirectFallbackForBot2 = true;
      return { mode: 'auto_socks5', proxyStr: foundProxy };
    }

    this.activeAutoProxy = '';
    this.preferDirectFallbackForBot2 = false;
    return { mode: 'bot2_direct_fallback', proxyStr: '' };
  }

  async connect() {
    if (this.isManualStopped || this.isConnecting) return;
    if (this.timers.reconnect) { clearTimeout(this.timers.reconnect); this.timers.reconnect = null; }
    if (this.timers.sleep2Min) { clearTimeout(this.timers.sleep2Min); this.timers.sleep2Min = null; }

    this.isConnecting = true;
    this.cleanupSocketOnly();
    this.isFirstSpawn = true;
    this.lastTimeAge = 0;
    this.lastTimeAgeUpdate = Date.now();
    this.statusType = 'off';
    this.statusText = `ĐANG KẾT NỐI (Tầng ${this.reconnectStage})...`;

    // Chỉ giãn cách nhẹ cho Bot 1 để giữ ổn định; Bot 2+ tự chạy độc lập, không chặn Bot 1
    if (this.isPrimaryBot) {
      const now = Date.now();
      const gap = Math.max(0, lastBot1JoinTime + 3000 - now);
      lastBot1JoinTime = now + gap;
      if (gap > 0) {
        await new Promise((resolve) => {
          this.timers.stagger = setTimeout(resolve, gap);
        });
      }
    } else {
      await new Promise((resolve) => {
        this.timers.stagger = setTimeout(resolve, 1500);
      });
    }

    if (this.isManualStopped) {
      this.isConnecting = false;
      return;
    }

    const endpoint = await resolveMinecraftEndpoint(this.host, this.port);
    if (this.isManualStopped) {
      this.isConnecting = false;
      return;
    }

    const plan = await this.selectConnectionPlanForBot(endpoint);
    if (this.isManualStopped) {
      this.isConnecting = false;
      return;
    }

    const parsedProxy = parseProxyString(plan.proxyStr);

    const attachSocketGuards = (sock) => {
      if (!sock) return;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 10000);
      sock.on('error', (err) => {
        if (!isIgnorableSocketError(err)) {
          this.addErrorLog('Socket Error', `${err.message || 'Lỗi TCP'} (code=${err.code || 'NONE'})`);
        }
      });
    };

    const options = {
      host: endpoint.host,
      port: endpoint.port,
      username: this.username,
      hideErrors: true,
      checkTimeoutInterval: 50 * 1000,
      keepAlive: true,
      physicsEnabled: false,
      viewDistance: 'tiny',
      plugins: {
        bed: false,
        title: false,
        villager: false,
        anvil: false,
        enchanting_table: false,
        painting: false,
        scoreboard: false,
        boss_bar: false,
        particle: false,
        sound: false,
        rain: false
      }
    };

    if (parsedProxy) {
      options.connect = (client) => {
        SocksClient.createConnection(
          {
            proxy: {
              host: parsedProxy.host,
              port: parsedProxy.port,
              type: 5,
              userId: parsedProxy.userId,
              password: parsedProxy.password
            },
            command: 'connect',
            destination: { host: endpoint.host, port: endpoint.port },
            timeout: 8000
          },
          (err, info) => {
            if (err) {
              if (!this.proxy && this.activeAutoProxy) {
                badProxies.set(this.activeAutoProxy, Date.now() + 15 * 60 * 1000);
                this.activeAutoProxy = '';
              }
              if (this.isPrimaryBot && !isIgnorableSocketError(err)) {
                this.addErrorLog('Proxy Error', `${err.message} (code=${err.code || 'NONE'})`);
              }
              if (client && typeof client.emit === 'function') {
                client.emit('error', err);
              }
              return;
            }
            attachSocketGuards(info.socket);
            client.setSocket(info.socket);
            client.emit('connect');
          }
        );
      };
    } else {
      options.connect = (client) => {
        const socket = net.connect({ host: endpoint.host, port: endpoint.port });
        socket.setTimeout(10000);
        attachSocketGuards(socket);
        socket.on('timeout', () => {
          socket.destroy();
          if (client && typeof client.emit === 'function') {
            client.emit('error', new Error('Kết nối tới server quá hạn'));
          }
        });
        socket.on('connect', () => {
          socket.setTimeout(0);
          client.setSocket(socket);
          client.emit('connect');
        });
      };
    }

    try {
      this.bot = mineflayer.createBot(options);
      this.bot.setMaxListeners(25);

      if (this.bot._client) {
        this.bot._client.setMaxListeners(25);
        this.bot._client.on('error', (err) => {
          if (isIgnorableSocketError(err)) return;
          if (this.isPrimaryBot) {
            this.addErrorLog('Socket Error', `${err.message || 'Lỗi TCP'} (code=${err.code || 'NONE'})`);
          }
        });
      }
    } catch (err) {
      this.isConnecting = false;
      this.addErrorLog('Khởi Tạo Lỗi', `${err.message} (code=${err.code || 'NONE'})`);
      this.handleReconnect('Lỗi khởi tạo client');
      return;
    }

    this.isConnecting = false;

    this.bot.on('spawn', () => {
      this.statusType = 'on';
      this.statusText = 'ONLINE';
      this.reconnectStage = 1;
      this.stage1Attempts = 0;
      this.stage2Attempts = 0;
      this.disconnectStartTime = null;
      this.nextActionTimestamp = 0;
      this.highPingCount = 0;

      if (this.isFirstSpawn) {
        this.isFirstSpawn = false;
        const extraDelay = this.isPrimaryBot ? 0 : 1200;

        this.timers.login1 = setTimeout(() => {
          if (this.bot && this.bot._client && !this.isManualStopped) {
            this.enqueueChat(`/l ${this.password}`, false);
          }
        }, 2500 + extraDelay);

        this.timers.login2 = setTimeout(() => {
          if (this.bot && this.bot.entity && this.bot._client && !this.isManualStopped) {
            this.executeActiveFeaturesOnSpawn();
            this.scheduleNextAction();
          }
        }, 5800 + extraDelay);

        this.timers.entityTrim = setInterval(() => {
          if (!this.bot || !this.bot.entities || !this.bot.entity) return;
          const myId = this.bot.entity.id;
          const myPos = this.bot.entity.position;
          const keys = Object.keys(this.bot.entities);
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const ent = this.bot.entities[k];
            if (!ent || ent.id === myId) continue;
            if (!myPos || !ent.position || ent.position.distanceTo(myPos) > 3) {
              delete this.bot.entities[k];
            }
          }
        }, 18000);

        this.timers.ping = setInterval(() => {
          if (this.bot && this.bot.player) {
            const p = this.bot.player.ping || 0;
            this.currentPing = p;
            if (p > 2500) {
              this.highPingCount += 1;
              if (this.highPingCount >= 12) {
                this.addErrorLog('Ping Cao Kéo Dài', `Ping ${p}ms kéo dài, đang làm mới kết nối...`);
                this.handleReconnect('high_ping_reset');
              }
            } else {
              this.highPingCount = 0;
            }
          }
        }, 5000);

        this.timers.posCheck = setInterval(() => {
          if (this.bot && this.bot.entity && this.bot.entity.position) {
            const pos = this.bot.entity.position;
            this.currentCoords = `X:${pos.x.toFixed(0)} Y:${pos.y.toFixed(0)} Z:${pos.z.toFixed(0)}`;
          }
        }, 10000);

        this.timers.watchdog = setInterval(() => {
          if (!this.bot || this.isManualStopped) return;
          if (Date.now() - this.lastActionTime > 35000) this.scheduleNextAction();

          if (this.bot.time) {
            if (this.bot.time.age === this.lastTimeAge) {
              if (Date.now() - this.lastTimeAgeUpdate > 45000) {
                this.addErrorLog('Watchdog', 'Kẹt packet > 45s. Đang ngắt kết nối...');
                this.handleReconnect('Kẹt packet');
              }
            } else {
              this.lastTimeAge = this.bot.time.age;
              this.lastTimeAgeUpdate = Date.now();
            }
          }
        }, 15000);
      }
    });

    this.bot.on('death', () => {
      this.timers.respawn = setTimeout(() => {
        if (this.bot && this.bot._client && !this.isManualStopped) {
          try { this.bot.respawn(); } catch (e) {}
        }
        setTimeout(() => {
          if (this.bot && this.bot.entity && !this.isManualStopped) {
            this.executeActiveFeaturesOnSpawn();
            this.scheduleNextAction();
          }
        }, 4000);
      }, 3000);
    });

    this.bot.on('message', (message) => {
      try {
        const text = message.toString().trim();
        if (!text) return;
        const lowerText = text.toLowerCase();

        const aliases = [this.username.toLowerCase(), 'zang', 'kiru'].filter(Boolean);
        if (aliases.some((alias) => lowerText.includes(alias))) {
          this.addMentionLog(text);
        }

        if (text.includes('█') || lowerText.includes('hồi chiêu') || lowerText.includes('cooldown')) return;
        this.addChatLog(text);
      } catch (e) {}
    });

    this.bot.on('kicked', (reason) => {
      const reasonStr = typeof reason === 'string' ? reason : JSON.stringify(reason);
      if (isWrongPasswordKick(reasonStr)) {
        this.addErrorLog('Sai Mật Khẩu', 'Mật khẩu /l không đúng. Đã tạm dừng reconnect cho bot này.');
        this.fullStop('SAI MẬT KHẨU - TẠM DỪNG');
        return;
      }
      this.addErrorLog('Bị Kick', reasonStr);
      this.handleReconnect(reasonStr);
    });

    this.bot.on('end', (reason) => {
      const reasonStr = String(reason || 'Socket đóng');
      if (this.isPrimaryBot && !isIgnorableSocketError({ message: reasonStr })) {
        this.addErrorLog('Ngắt Kết Nối', `Lý do: ${reasonStr}`);
      }
      this.handleReconnect(reasonStr);
    });
  }

  handleReconnect(reason = '') {
    if (this.isManualStopped) return;
    if (this.timers.reconnect || this.timers.sleep2Min) return;

    this.isConnecting = false;
    this.cleanupSocketOnly();

    if (!this.disconnectStartTime) {
      this.disconnectStartTime = Date.now();
    }

    const elapsedSinceDisconnect = Date.now() - this.disconnectStartTime;
    const reasonLower = String(reason).toLowerCase();

    if (!this.isPrimaryBot && !this.proxy && isDuplicateIpKick(reason)) {
      if (this.activeAutoProxy) {
        badProxies.set(this.activeAutoProxy, Date.now() + 20 * 60 * 1000);
        this.activeAutoProxy = '';
      }
    }

    const isSessionStuck =
      reasonLower.includes('lưu dữ liệu') ||
      reasonLower.includes('packet') ||
      reasonLower.includes('time out') ||
      reasonLower.includes('socket') ||
      reasonLower.includes('econnreset');

    // Giãn thời gian nghỉ khi lỗi kéo dài để tránh ra vào liên tục
    if (elapsedSinceDisconnect >= 120000 || (this.reconnectStage === 2 && this.stage2Attempts >= 2)) {
      this.reconnectStage = 3;
      this.statusType = 'sleep';
      this.statusText = 'TẦNG 3: NGHỈ GIÃN CÁCH 2 PHÚT';
      this.nextActionTimestamp = Date.now() + 120000;
      this.addErrorLog('Reconnect Tầng 3', 'Tạm nghỉ 2 phút để tránh ra vào liên tục, sau đó tự thử lại...', { stage: 3 });

      this.timers.sleep2Min = setTimeout(() => {
        this.timers.sleep2Min = null;
        if (this.isManualStopped) return;

        this.disconnectStartTime = Date.now();
        this.stage1Attempts = 0;
        this.stage2Attempts = 0;
        this.reconnectStage = 1;
        this.connect();
      }, 120000);
      return;
    }

    if (isSessionStuck || this.stage1Attempts >= 3) {
      this.reconnectStage = 2;
      this.stage2Attempts++;
      const waitMs = this.isPrimaryBot ? 48000 : 30000;
      this.statusType = 'off';
      this.statusText = `TẦNG 2: CHỜ GIÃN NHỊP (${Math.round(waitMs / 1000)}s)`;
      this.nextActionTimestamp = Date.now() + waitMs;
      this.addErrorLog('Reconnect Tầng 2', `Chờ ${Math.round(waitMs / 1000)}s trước khi thử đường tiếp theo (Lần ${this.stage2Attempts})...`, { stage: 2 });

      this.timers.reconnect = setTimeout(() => {
        this.timers.reconnect = null;
        this.connect();
      }, waitMs);
      return;
    }

    this.reconnectStage = 1;
    this.stage1Attempts++;
    const waitMs = this.isPrimaryBot ? (9000 + (this.stage1Attempts * 3000)) : (14000 + (this.stage1Attempts * 4000));
    this.statusType = 'off';
    this.statusText = `TẦNG 1: DÒ KẾT NỐI (${Math.round(waitMs / 1000)}s)`;
    this.nextActionTimestamp = Date.now() + waitMs;

    this.timers.reconnect = setTimeout(() => {
      this.timers.reconnect = null;
      this.connect();
    }, waitMs);
  }

  toJSON() {
    const remainSec = this.nextActionTimestamp > Date.now()
      ? Math.ceil((this.nextActionTimestamp - Date.now()) / 1000)
      : 0;

    return {
      id: this.id,
      isPrimaryBot: this.isPrimaryBot,
      username: this.username,
      password: this.password,
      host: this.host,
      port: this.port,
      proxy: this.proxy,
      effectiveProxy: this.getEffectiveProxyDisplay(),
      toggles: this.toggles,
      attackLeftIntervalMs: this.attackLeftIntervalMs,
      attackRightIntervalMs: this.attackRightIntervalMs,
      hotbarEnabled: this.hotbarEnabled,
      hotbarHoldDurationSec: this.hotbarHoldDurationSec,
      isManualStopped: this.isManualStopped,
      statusType: this.statusType,
      statusText: remainSec > 0 ? `${this.statusText} [${remainSec}s]` : this.statusText,
      currentCoords: this.currentCoords,
      currentPing: this.currentPing,
      heldItem: this.getHeldItemName(),
      chatLogs: this.chatLogs,
      errorLogs: this.errorLogs,
      mentionLogs: this.mentionLogs
    };
  }
}

function initDefaultBot() {
  const hostRaw = process.env.BOT_HOST || 'vangioinetwork.xyz';
  let h = hostRaw;
  let p = parseInt(process.env.BOT_PORT, 10) || 25565;
  if (hostRaw.includes(':')) {
    const parts = hostRaw.split(':');
    h = parts[0];
    p = parseInt(parts[1], 10) || 25565;
  }

  const firstBot = new BotInstance(botIdCounter++, {
    username: process.env.BOT_USERNAME || '_Zang_',
    password: process.env.BOT_PASSWORD || 'YourPasswordHere',
    host: h,
    port: p,
    proxy: process.env.BOT_PROXY || ''
  });
  botsMap.set(firstBot.id, firstBot);
  firstBot.connect();
}

initDefaultBot();

// ============================================================================
// REST API
// ============================================================================
function buildFullState() {
  const uptimeMin = Math.floor((Date.now() - systemStartTime) / 60000);
  const ramMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  const bots = Array.from(botsMap.values()).map((b) => b.toJSON());
  return { uptimeMin, ramMb, bots };
}

app.get('/api/ping', (req, res) => res.send('PONG_OK'));
app.get('/api/state', (req, res) => res.json(buildFullState()));

app.post('/api/bots/create', (req, res) => {
  const { username, password, host, proxy } = req.body;
  let cleanHost = (host || 'vangioinetwork.xyz').trim();
  let cleanPort = 25565;
  if (cleanHost.includes(':')) {
    const parts = cleanHost.split(':');
    cleanHost = parts[0];
    cleanPort = parseInt(parts[1], 10) || 25565;
  }

  const newBot = new BotInstance(botIdCounter++, {
    username: (username || `Bot_${botIdCounter}`).trim(),
    password: (password || '123456').trim(),
    host: cleanHost,
    port: cleanPort,
    proxy: (proxy || '').trim()
  });
  botsMap.set(newBot.id, newBot);
  newBot.connect();
  res.json({ ok: true, bot: newBot.toJSON(), state: buildFullState() });
});

app.delete('/api/bots/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const instance = botsMap.get(id);
  if (instance) {
    instance.fullStop('ĐÃ XÓA');
    botsMap.delete(id);
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/config', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const instance = botsMap.get(id);
  if (!instance) return res.status(404).json({ error: 'Không tìm thấy bot' });

  const { username, password, host, proxy } = req.body;
  if (username && username.trim()) instance.username = username.trim();
  if (password && password.trim()) instance.password = password.trim();
  if (proxy !== undefined) {
    instance.proxy = proxy.trim();
    instance.activeAutoProxy = '';
    instance.preferDirectFallbackForBot2 = false;
  }

  if (host && host.trim()) {
    const cleanHost = host.trim();
    if (cleanHost.includes(':')) {
      const parts = cleanHost.split(':');
      instance.host = parts[0];
      instance.port = parseInt(parts[1], 10) || 25565;
    } else {
      instance.host = cleanHost;
      instance.port = 25565;
    }
  }

  instance.addErrorLog('CẤU HÌNH', `Đã lưu cấu hình [${instance.username}] (Proxy: ${instance.proxy || (instance.isPrimaryBot ? 'Mặc định' : 'Auto Bot 2+')}).`);
  instance.isManualStopped = false;
  instance.reconnectStage = 1;
  instance.stage1Attempts = 0;
  instance.stage2Attempts = 0;
  instance.disconnectStartTime = null;
  instance.connect();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/toggle/:feature', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  const feat = req.params.feature;
  if (!instance || !instance.toggles.hasOwnProperty(feat)) return res.status(404).json({ error: 'Invalid' });

  instance.toggles[feat] = !instance.toggles[feat];
  const stateVal = instance.toggles[feat];

  if (instance.bot && instance.bot.entity && instance.bot._client?.state === 'play' && !instance.isManualStopped) {
    if (feat === 'thien') instance.enqueueChat('/thien', false);
    if (feat === 'skill1' && stateVal) instance.enqueueChat('/kinang_1', false);
    if (feat === 'skill2' && stateVal) instance.enqueueChat('/kinang_2', false);
    if (feat === 'skill3' && stateVal) instance.enqueueChat('/kinang_3', false);
    if (feat === 'fightSkill1' && stateVal) instance.enqueueChat('/fightingskill_1', false);
    if (feat === 'fightSkill2' && stateVal) instance.enqueueChat('/fightingskill_2', false);
    if (feat === 'fightSkill3' && stateVal) instance.enqueueChat('/fightingskill_3', false);

    instance.restartLoops();
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/command', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const { command } = req.body;
  if (command && !instance.isManualStopped) {
    instance.enqueueChat(command, false);
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/hotbar', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const { duration, slots } = req.body;
  if (duration && parseInt(duration, 10) >= 1) instance.hotbarHoldDurationSec = parseInt(duration, 10);
  if (Array.isArray(slots) && slots.length === 9) {
    instance.hotbarEnabled = slots.map(Boolean);
  }
  instance.restartLoops();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/click-speed', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const left = parseFloat(req.body.leftSpeed);
  const right = parseFloat(req.body.rightSpeed);
  if (!isNaN(left) && left >= 0.4) instance.attackLeftIntervalMs = Math.round(left * 1000);
  if (!isNaN(right) && right >= 0.4) instance.attackRightIntervalMs = Math.round(right * 1000);
  instance.restartLoops();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/power', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  if (instance.isManualStopped) {
    instance.isManualStopped = false;
    instance.reconnectStage = 1;
    instance.stage1Attempts = 0;
    instance.stage2Attempts = 0;
    instance.disconnectStartTime = null;
    instance.addErrorLog('THỦ CÔNG', 'Đã BẬT lại Bot.');
    instance.connect();
  } else {
    instance.addErrorLog('THỦ CÔNG', 'Đã TẮT Bot.');
    instance.fullStop('ĐÃ TẮT THỦ CÔNG');
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bots/:id/clear-logs', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id, 10));
  if (instance) {
    if (req.body.type === 'error') instance.errorLogs.length = 0;
    if (req.body.type === 'mention') instance.mentionLogs.length = 0;
    if (req.body.type === 'chat') instance.chatLogs.length = 0;
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/hard-restart', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => process.exit(1), 500);
});

// ============================================================================
// GIAO DIỆN _Zang_ ĐA CỬA SỔ + COPY LỖI CHI TIẾT
// ============================================================================
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>_Zang_</title>
  <link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800&family=Plus+Jakarta+Sans:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --win-bg: rgba(13, 19, 36, 0.94);
      --win-header: rgba(30, 41, 59, 0.95);
      --cyan: #38bdf8;
      --border: rgba(56, 189, 248, 0.35);
    }
    * { box-sizing: border-box; user-select: none; }
    input, textarea, code, .log-box { user-select: text; }
    body {
      margin: 0; padding: 0;
      font-family: 'Plus Jakarta Sans', sans-serif;
      background: radial-gradient(circle at 20% 20%, #0f172a 0%, #020617 100%);
      color: #f8fafc;
      height: 100vh;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .top-bar {
      height: 46px;
      background: rgba(15, 23, 42, 0.92);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      z-index: 9999;
    }
    .brand {
      font-family: 'Orbitron', sans-serif;
      font-weight: 800;
      font-size: 1.15rem;
      background: linear-gradient(90deg, #38bdf8, #f43f5e, #c084fc);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .sys-stats { display: flex; gap: 10px; align-items: center; font-size: 0.8rem; color: #94a3b8; }
    .sys-pill { background: rgba(0,0,0,0.45); padding: 4px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.1); }
    .btn-add-bot {
      background: linear-gradient(135deg, #0284c7, #2563eb);
      color: #fff; border: 1px solid #38bdf8; padding: 6px 14px;
      border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 0.82rem;
    }
    #desktop {
      flex: 1;
      position: relative;
      overflow: hidden;
      background-image: radial-gradient(rgba(56, 189, 248, 0.08) 1px, transparent 1px);
      background-size: 28px 28px;
    }
    .bot-window {
      position: absolute;
      width: 690px;
      max-width: 96vw;
      height: 580px;
      max-height: calc(100vh - 105px);
      background: var(--win-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: 0 18px 45px rgba(0, 0, 0, 0.75);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .bot-window.active-win { border-color: #38bdf8; box-shadow: 0 22px 55px rgba(0,0,0,0.85), 0 0 22px rgba(56,189,248,0.3); }
    .bot-window.maximized { top: 4px !important; left: 4px !important; width: calc(100vw - 8px) !important; height: calc(100vh - 96px) !important; }
    .bot-window.minimized { display: none !important; }
    .win-titlebar {
      height: 38px; background: var(--win-header); border-bottom: 1px solid rgba(255,255,255,0.1);
      display: flex; align-items: center; justify-content: space-between; padding: 0 12px; cursor: grab;
    }
    .win-titlebar:active { cursor: grabbing; }
    .win-title { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 0.85rem; }
    .dot-status { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
    .dot-on { background: #4ade80; box-shadow: 0 0 8px #4ade80; }
    .dot-off { background: #f43f5e; box-shadow: 0 0 8px #f43f5e; }
    .dot-pause { background: #fbbf24; }
    .dot-sleep { background: #c084fc; box-shadow: 0 0 8px #c084fc; }
    .win-controls { display: flex; gap: 6px; }
    .win-btn {
      width: 26px; height: 24px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.15);
      background: rgba(15, 23, 42, 0.8); color: #e2e8f0; cursor: pointer;
      display: flex; align-items: center; justify-content: center; font-size: 0.75rem; font-weight: bold;
    }
    .win-btn.close:hover { background: #dc2626; color: #fff; }
    .win-tabs { display: flex; background: rgba(2, 6, 23, 0.7); border-bottom: 1px solid rgba(255,255,255,0.08); padding: 0 8px; }
    .tab-btn { padding: 8px 14px; font-size: 0.78rem; font-weight: 700; color: #94a3b8; background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer; }
    .tab-btn.active { color: #38bdf8; border-bottom-color: #38bdf8; background: rgba(56, 189, 248, 0.08); }
    .win-body { flex: 1; overflow-y: auto; padding: 12px; font-size: 0.82rem; }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }
    .telemetry-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }
    .tele-box { background: rgba(0,0,0,0.45); border: 1px solid rgba(255,255,255,0.08); padding: 6px 10px; border-radius: 8px; }
    .tele-lbl { font-size: 0.65rem; color: #94a3b8; text-transform: uppercase; font-weight: 700; }
    .tele-val { font-size: 0.8rem; font-weight: 700; color: #f8fafc; margin-top: 2px; word-break: break-all; }
    .section-box { background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 10px; margin-bottom: 10px; }
    .section-title { font-size: 0.76rem; font-weight: 800; color: var(--cyan); margin-bottom: 8px; text-transform: uppercase; }
    .btn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 6px; }
    .act-btn { padding: 8px 10px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.15); font-weight: 700; font-size: 0.76rem; cursor: pointer; color: #fff; text-align: center; transition: transform 0.06s ease; }
    .act-btn:active { transform: scale(0.95); }
    .btn-on { background: linear-gradient(135deg, #16a34a, #15803d); border-color: #4ade80; }
    .btn-off { background: linear-gradient(135deg, #334155, #1e293b); color: #cbd5e1; }
    .btn-danger { background: linear-gradient(135deg, #dc2626, #991b1b); }
    .btn-primary { background: linear-gradient(135deg, #0284c7, #0369a1); }
    .btn-purple { background: linear-gradient(135deg, #9333ea, #6b21a8); }
    .input-row { display: flex; gap: 6px; margin-bottom: 8px; }
    .form-2col { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
    input[type="text"], input[type="password"], input[type="number"] {
      width: 100%; padding: 7px 10px; border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.18); background: rgba(0,0,0,0.65);
      color: #fff; font-size: 0.8rem; outline: none;
    }
    label { display: block; font-size: 0.72rem; color: #94a3b8; margin-bottom: 3px; font-weight: 600; }
    .hotbar-row { display: grid; grid-template-columns: repeat(9, 1fr); gap: 4px; margin: 6px 0 8px; }
    .hb-cell { background: rgba(0,0,0,0.55); border: 1px solid rgba(255,255,255,0.12); border-radius: 6px; padding: 5px 2px; text-align: center; font-size: 0.7rem; }
    .log-box { background: rgba(0,0,0,0.75); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 8px; padding: 8px; height: 135px; overflow-y: auto; font-family: monospace; font-size: 0.75rem; color: #38bdf8; }
    .log-box.err { color: #f87171; border-color: rgba(244, 63, 94, 0.3); height: 150px; }
    .log-box.mention { color: #facc15; border-color: rgba(250, 204, 21, 0.35); height: 100px; }
    .err-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 4px 0; border-bottom: 1px dashed rgba(248, 113, 113, 0.15); }
    .copy-mini { background: rgba(56, 189, 248, 0.18); border: 1px solid rgba(56, 189, 248, 0.4); color: #e0f2fe; border-radius: 4px; padding: 2px 6px; font-size: 0.68rem; cursor: pointer; font-weight: 700; white-space: nowrap; }
    .copy-mini:hover { background: rgba(56, 189, 248, 0.35); }
    .taskbar { height: 44px; background: rgba(10, 15, 28, 0.96); border-top: 1px solid var(--border); display: flex; align-items: center; padding: 0 10px; gap: 8px; overflow-x: auto; z-index: 9999; }
    .task-item { display: flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 7px; background: rgba(30, 41, 59, 0.75); border: 1px solid rgba(255,255,255,0.12); color: #e2e8f0; font-size: 0.78rem; font-weight: 700; cursor: pointer; white-space: nowrap; }
    .task-item.active { background: rgba(56, 189, 248, 0.22); border-color: #38bdf8; color: #fff; }
    .modal-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.75); display: none; align-items: center; justify-content: center; z-index: 10000; }
    .modal-card { width: 430px; max-width: 92vw; background: #0f172a; border: 1px solid #38bdf8; border-radius: 12px; padding: 18px; }
  </style>
</head>
<body>

  <div class="top-bar">
    <div class="brand">_Zang_</div>
    <div class="sys-stats">
      <div class="sys-pill">Uptime: <b id="sys-uptime" style="color:#38bdf8;">0p</b></div>
      <div class="sys-pill">RAM: <b id="sys-ram" style="color:#4ade80;">0 MB</b></div>
      <button class="btn-add-bot" onclick="openCreateModal()">+ Tạo Bot Mới</button>
      <button class="act-btn btn-danger" style="padding:6px 10px;" onclick="hardRestart()">Reset App</button>
    </div>
  </div>

  <div id="desktop"></div>
  <div class="taskbar" id="taskbar"></div>

  <div class="modal-backdrop" id="create-modal">
    <div class="modal-card">
      <h3 style="margin:0 0 12px; color:#38bdf8; font-size:1rem;">+ Thêm Tài Khoản Bot Mới</h3>
      <div class="form-2col">
        <div><label>Tên Nhân Vật:</label><input type="text" id="new-user" placeholder="VD: thiendia"></div>
        <div><label>Mật Khẩu (/l):</label><input type="password" id="new-pass" placeholder="Mật khẩu server"></div>
      </div>
      <div style="margin-bottom:8px;">
        <label>IP Server (Host:Port):</label>
        <input type="text" id="new-host" value="vangioinetwork.xyz" placeholder="VD: vangioinetwork.xyz">
      </div>
      <div style="margin-bottom:14px;">
        <label>SOCKS5 Proxy (Bỏ trống = Bot 1 mặc định, Bot 2+ tự dò đa hướng):</label>
        <input type="text" id="new-proxy" placeholder="VD: ip:port hoặc user:pass@ip:port">
      </div>
      <div style="display:flex; gap:8px; justify-content:flex-end;">
        <button class="act-btn btn-off" onclick="closeCreateModal()">Hủy</button>
        <button class="act-btn btn-primary" onclick="submitCreateBot()">Khởi Tạo & Kết Nối</button>
      </div>
    </div>
  </div>

  <script>
    let zIndexCounter = 100;
    let activeWinId = null;
    const windowStates = {};
    let latestBotsData = [];

    function openCreateModal() { document.getElementById('create-modal').style.display = 'flex'; }
    function closeCreateModal() { document.getElementById('create-modal').style.display = 'none'; }

    function copyTextToClipboard(text, notifyMsg) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => alert(notifyMsg || 'Đã copy!')).catch(() => fallbackCopy(text, notifyMsg));
      } else {
        fallbackCopy(text, notifyMsg);
      }
    }

    function fallbackCopy(text, notifyMsg) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      alert(notifyMsg || 'Đã copy!');
    }

    function formatSingleError(e) {
      return \`[\${e.time}] [Bot: \${e.bot || '-'}] [Srv: \${e.target || '-'}] [Proxy: \${e.proxy || '-'}] [Tầng \${e.stage || 1}] [\${e.type}]: \${e.details}\`;
    }

    function copyAllBotErrors(id) {
      const b = latestBotsData.find(x => x.id === id);
      if (!b || !b.errorLogs || !b.errorLogs.length) return alert('Không có lỗi nào để copy!');
      const text = b.errorLogs.map(formatSingleError).join('\\n');
      copyTextToClipboard(text, \`Đã copy \${b.errorLogs.length} dòng lỗi của \${b.username}!\`);
    }

    function copySingleError(id, idx) {
      const b = latestBotsData.find(x => x.id === id);
      if (!b || !b.errorLogs || !b.errorLogs[idx]) return;
      copyTextToClipboard(formatSingleError(b.errorLogs[idx]), 'Đã copy dòng lỗi!');
    }

    function applyStateFromServer(data) {
      if (!data) return;
      document.getElementById('sys-uptime').textContent = data.uptimeMin + ' phút';
      document.getElementById('sys-ram').textContent = data.ramMb + ' MB';
      latestBotsData = data.bots;
      data.bots.forEach(b => updateWindowData(b));
      renderTaskbarOnly();
    }

    async function submitCreateBot() {
      const username = document.getElementById('new-user').value.trim();
      const password = document.getElementById('new-pass').value.trim();
      const host = document.getElementById('new-host').value.trim();
      const proxy = document.getElementById('new-proxy').value.trim();
      if (!username || !host) return alert('Vui lòng nhập Tên nhân vật và IP Server!');

      closeCreateModal();
      const res = await fetch('/api/bots/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, host, proxy })
      });
      const data = await res.json();
      if (data.ok && data.bot) activeWinId = data.bot.id;
      if (data.state) applyStateFromServer(data.state);
    }

    async function deleteBot(id) {
      if (!confirm('Xóa hẳn cửa sổ Bot này và ngắt kết nối?')) return;
      const el = document.getElementById('win-' + id);
      if (el) el.remove();
      delete windowStates[id];
      const res = await fetch('/api/bots/' + id, { method: 'DELETE' });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function toggleFeature(id, feat) {
      const botObj = latestBotsData.find(x => x.id === id);
      if (botObj && botObj.toggles) {
        botObj.toggles[feat] = !botObj.toggles[feat];
        updateWindowData(botObj);
      }
      const res = await fetch('/api/bots/' + id + '/toggle/' + feat, { method: 'POST' });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function togglePower(id) {
      const botObj = latestBotsData.find(x => x.id === id);
      if (botObj) {
        botObj.isManualStopped = !botObj.isManualStopped;
        updateWindowData(botObj);
      }
      const res = await fetch('/api/bots/' + id + '/power', { method: 'POST' });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function sendChat(id) {
      const input = document.getElementById('cmd-input-' + id);
      const cmd = input.value.trim();
      if (!cmd) return;
      input.value = '';
      const res = await fetch('/api/bots/' + id + '/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function quickCmd(id, cmd) {
      const res = await fetch('/api/bots/' + id + '/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function saveConfig(id) {
      const username = document.getElementById('cfg-user-' + id).value;
      const password = document.getElementById('cfg-pass-' + id).value;
      const host = document.getElementById('cfg-host-' + id).value;
      const proxy = document.getElementById('cfg-proxy-' + id).value;
      const res = await fetch('/api/bots/' + id + '/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, host, proxy })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function saveHotbar(id) {
      const duration = document.getElementById('hb-dur-' + id).value;
      const slots = [];
      for (let i = 0; i < 9; i++) slots.push(document.getElementById('hb-' + id + '-' + i).checked);
      const res = await fetch('/api/bots/' + id + '/hotbar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ duration, slots })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function saveClickSpeed(id) {
      const leftSpeed = document.getElementById('spd-l-' + id).value;
      const rightSpeed = document.getElementById('spd-r-' + id).value;
      const res = await fetch('/api/bots/' + id + '/click-speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leftSpeed, rightSpeed })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function clearLogs(id, type) {
      const res = await fetch('/api/bots/' + id + '/clear-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type })
      });
      const data = await res.json();
      if (data.state) applyStateFromServer(data.state);
    }

    async function hardRestart() {
      if (!confirm('Khởi động lại toàn bộ ứng dụng?')) return;
      await fetch('/api/hard-restart', { method: 'POST' });
    }

    function focusWindow(id) {
      activeWinId = id;
      zIndexCounter++;
      document.querySelectorAll('.bot-window').forEach(w => w.classList.remove('active-win'));
      const win = document.getElementById('win-' + id);
      if (win) {
        win.classList.remove('minimized');
        win.classList.add('active-win');
        win.style.zIndex = zIndexCounter;
        if (windowStates[id]) windowStates[id].minimized = false;
      }
      renderTaskbarOnly();
    }

    function toggleMinimize(id, e) {
      if (e) e.stopPropagation();
      const win = document.getElementById('win-' + id);
      if (!win) return;
      const st = windowStates[id];
      st.minimized = !st.minimized;
      if (st.minimized) {
        win.classList.add('minimized');
        if (activeWinId === id) activeWinId = null;
      } else {
        focusWindow(id);
      }
      renderTaskbarOnly();
    }

    function toggleMaximize(id, e) {
      if (e) e.stopPropagation();
      const win = document.getElementById('win-' + id);
      if (!win) return;
      const st = windowStates[id];
      st.maximized = !st.maximized;
      win.classList.toggle('maximized', st.maximized);
      focusWindow(id);
    }

    function switchTab(id, tabName) {
      windowStates[id].tab = tabName;
      const win = document.getElementById('win-' + id);
      if (!win) return;
      win.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
      win.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === tabName));
    }

    function makeDraggable(winEl, titlebarEl, id) {
      let isDragging = false, startX, startY, origLeft, origTop;
      titlebarEl.addEventListener('mousedown', (e) => {
        if (e.target.closest('.win-controls')) return;
        focusWindow(id);
        if (windowStates[id].maximized) return;
        isDragging = true;
        startX = e.clientX;
        startY = e.clientY;
        origLeft = winEl.offsetLeft;
        origTop = winEl.offsetTop;
      });
      window.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const newLeft = Math.max(0, origLeft + (e.clientX - startX));
        const newTop = Math.max(0, origTop + (e.clientY - startY));
        winEl.style.left = newLeft + 'px';
        winEl.style.top = newTop + 'px';
        windowStates[id].left = newLeft;
        windowStates[id].top = newTop;
      });
      window.addEventListener('mouseup', () => { isDragging = false; });
    }

    function renderTaskbarOnly() {
      const tb = document.getElementById('taskbar');
      tb.innerHTML = latestBotsData.map(b => {
        const isAct = activeWinId === b.id && !windowStates[b.id]?.minimized;
        return \`
          <div class="task-item \${isAct ? 'active' : ''}" onclick="focusWindow(\${b.id})">
            <span class="dot-status dot-\${b.statusType}"></span>
            <span>\${b.username}</span>
          </div>
        \`;
      }).join('');
    }

    function buildWindowDOM(b) {
      const offset = ((b.id - 1) % 6) * 32;
      windowStates[b.id] = { left: 24 + offset, top: 18 + offset, tab: 'control', minimized: false, maximized: false };
      if (!activeWinId) activeWinId = b.id;

      const win = document.createElement('div');
      win.id = 'win-' + b.id;
      win.className = 'bot-window' + (activeWinId === b.id ? ' active-win' : '');
      win.style.left = windowStates[b.id].left + 'px';
      win.style.top = windowStates[b.id].top + 'px';
      win.style.zIndex = ++zIndexCounter;
      win.addEventListener('mousedown', () => focusWindow(b.id));

      win.innerHTML = \`
        <div class="win-titlebar" id="tb-\${b.id}">
          <div class="win-title">
            <span class="dot-status dot-\${b.statusType}" id="dot-\${b.id}"></span>
            <span id="wtitle-\${b.id}">\${b.username} — \${b.statusText}</span>
          </div>
          <div class="win-controls">
            <button class="win-btn" title="Thu nhỏ" onclick="toggleMinimize(\${b.id}, event)">_</button>
            <button class="win-btn" title="Phóng to" onclick="toggleMaximize(\${b.id}, event)">□</button>
            <button class="win-btn close" title="Xóa Bot" onclick="deleteBot(\${b.id})">✕</button>
          </div>
        </div>
        <div class="win-tabs">
          <button class="tab-btn active" data-tab="control" onclick="switchTab(\${b.id}, 'control')">Điều Khiển & Skill</button>
          <button class="tab-btn" data-tab="hotbar" onclick="switchTab(\${b.id}, 'hotbar')">Ô Công Cụ & Click</button>
          <button class="tab-btn" data-tab="logs" onclick="switchTab(\${b.id}, 'logs')">Chat, Nhắc Tên & Lỗi</button>
          <button class="tab-btn" data-tab="config" onclick="switchTab(\${b.id}, 'config')">Cấu Hình & Proxy IP</button>
        </div>
        <div class="win-body">
          <div class="tab-pane active" data-pane="control">
            <div class="telemetry-grid">
              <div class="tele-box"><div class="tele-lbl">Server</div><div class="tele-val" id="tele-srv-\${b.id}"></div></div>
              <div class="tele-box"><div class="tele-lbl">Proxy IP</div><div class="tele-val" style="color:#fbbf24;" id="tele-prx-\${b.id}"></div></div>
              <div class="tele-box"><div class="tele-lbl">Ping / Tọa Độ</div><div class="tele-val" style="color:#38bdf8;" id="tele-pos-\${b.id}"></div></div>
            </div>

            <div class="input-row">
              <input type="text" id="cmd-input-\${b.id}" placeholder="Gửi chat hoặc lệnh ưu tiên vào server..." onkeydown="if(event.key==='Enter') sendChat(\${b.id})">
              <button class="act-btn btn-primary" onclick="sendChat(\${b.id})">Gửi Ngay</button>
            </div>

            <div class="section-box">
              <div class="section-title">Thao Tác Nhanh & Trạng Thái</div>
              <div class="btn-grid">
                <button class="act-btn" id="btn-pwr-\${b.id}" onclick="togglePower(\${b.id})"></button>
                <button class="act-btn" id="btn-thien-\${b.id}" onclick="toggleFeature(\${b.id}, 'thien')"></button>
                <button class="act-btn" id="btn-ngoi-\${b.id}" onclick="toggleFeature(\${b.id}, 'ngoi')"></button>
                <button class="act-btn btn-purple" onclick="quickCmd(\${b.id}, '[inv]')">Túi Đồ [inv]</button>
                <button class="act-btn btn-danger" onclick="quickCmd(\${b.id}, '/tusat')">Tự Sát (/tusat)</button>
              </div>
            </div>

            <div class="section-box">
              <div class="section-title">Kỹ Năng Cơ Bản (Lặp 12s+)</div>
              <div class="btn-grid">
                <button class="act-btn" id="btn-sk1-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill1')"></button>
                <button class="act-btn" id="btn-sk2-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill2')"></button>
                <button class="act-btn" id="btn-sk3-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill3')"></button>
              </div>
            </div>

            <div class="section-box">
              <div class="section-title">Fighting Skill Tự Động (/fightingskill_1..3 — Lặp 12s+)</div>
              <div class="btn-grid">
                <button class="act-btn" id="btn-fsk1-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill1')"></button>
                <button class="act-btn" id="btn-fsk2-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill2')"></button>
                <button class="act-btn" id="btn-fsk3-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill3')"></button>
              </div>
            </div>
          </div>

          <div class="tab-pane" data-pane="hotbar">
            <div class="section-box">
              <div class="section-title">Đánh Liên Tục (Click Mouse)</div>
              <div class="btn-grid" style="margin-bottom:8px;">
                <button class="act-btn" id="btn-al-\${b.id}" onclick="toggleFeature(\${b.id}, 'attackLeft')"></button>
                <button class="act-btn" id="btn-ar-\${b.id}" onclick="toggleFeature(\${b.id}, 'attackRight')"></button>
              </div>
              <div class="form-2col">
                <div><label>Tốc độ Trái (giây, tối thiểu 0.4):</label><input type="number" step="0.1" min="0.4" id="spd-l-\${b.id}" value="\${(b.attackLeftIntervalMs/1000).toFixed(1)}"></div>
                <div><label>Tốc độ Phải (giây, tối thiểu 0.4):</label><input type="number" step="0.1" min="0.4" id="spd-r-\${b.id}" value="\${(b.attackRightIntervalMs/1000).toFixed(1)}"></div>
              </div>
              <button class="act-btn btn-primary" style="width:100%;" onclick="saveClickSpeed(\${b.id})">Lưu Tốc Độ Click</button>
            </div>

            <div class="section-box">
              <div class="section-title">Luân Chuyển Ô Công Cụ (Hotbar 1 ➔ 9)</div>
              <div class="tele-lbl" style="margin-bottom:6px;">Đang cầm: <span style="color:#fbbf24;" id="tele-item-\${b.id}"></span></div>
              <label>Thời gian cầm mỗi ô (giây):</label>
              <input type="number" min="1" id="hb-dur-\${b.id}" value="\${b.hotbarHoldDurationSec}">
              <div class="hotbar-row">
                \${[0,1,2,3,4,5,6,7,8].map(i => \`
                  <div class="hb-cell">
                    <div>Ô \${i+1}</div>
                    <input type="checkbox" id="hb-\${b.id}-\${i}" \${b.hotbarEnabled[i] ? 'checked' : ''}>
                  </div>
                \`).join('')}
              </div>
              <button class="act-btn btn-primary" style="width:100%;" onclick="saveHotbar(\${b.id})">Lưu Thiết Lập Ô Cầm</button>
            </div>
          </div>

          <div class="tab-pane" data-pane="logs">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
              <div class="section-title" style="margin:0;">Chat Server (Realtime)</div>
              <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs(\${b.id}, 'chat')">Xóa Chat</button>
            </div>
            <div class="log-box" id="chat-log-\${b.id}"></div>

            <div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 6px;">
              <div class="section-title" style="margin:0; color:#facc15;">Nhật Ký Nhắc Tên</div>
              <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs(\${b.id}, 'mention')">Xóa Mention</button>
            </div>
            <div class="log-box mention" id="mention-log-\${b.id}"></div>

            <div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 6px;">
              <div class="section-title" style="margin:0; color:#f87171;">Hệ Thống Báo Lỗi Chi Tiết</div>
              <div style="display:flex; gap:6px;">
                <button class="act-btn btn-primary" style="padding:3px 8px; font-size:0.7rem;" onclick="copyAllBotErrors(\${b.id})">Copy Lỗi</button>
                <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs(\${b.id}, 'error')">Xóa Lỗi</button>
              </div>
            </div>
            <div class="log-box err" id="err-log-\${b.id}"></div>
          </div>

          <div class="tab-pane" data-pane="config">
            <div class="section-box">
              <div class="section-title">Tài Khoản, Server & SOCKS5 Proxy</div>
              <div class="form-2col">
                <div><label>Tên Nhân Vật:</label><input type="text" id="cfg-user-\${b.id}" value="\${b.username}"></div>
                <div><label>Mật Khẩu (/l):</label><input type="password" id="cfg-pass-\${b.id}" value="\${b.password}"></div>
              </div>
              <div style="margin-bottom:8px;">
                <label>IP Server (Host:Port):</label>
                <input type="text" id="cfg-host-\${b.id}" value="\${b.host}\${b.port !== 25565 ? ':' + b.port : ''}">
              </div>
              <div style="margin-bottom:10px;">
                <label>SOCKS5 Proxy IP (Để trống = Bot 1 mặc định, Bot 2+ tự dò đa hướng):</label>
                <input type="text" id="cfg-proxy-\${b.id}" value="\${b.proxy}" placeholder="ip:port hoặc user:pass@ip:port">
              </div>
              <button class="act-btn btn-primary" style="width:100%;" onclick="saveConfig(\${b.id})">Lưu & Kết Nối Lại</button>
            </div>
          </div>
        </div>
      \`;

      document.getElementById('desktop').appendChild(win);
      makeDraggable(win, document.getElementById('tb-' + b.id), b.id);
    }

    function updateWindowData(b) {
      if (!document.getElementById('win-' + b.id)) buildWindowDOM(b);

      document.getElementById('dot-' + b.id).className = 'dot-status dot-' + b.statusType;
      document.getElementById('wtitle-' + b.id).textContent = \`\${b.username} — \${b.statusText}\`;
      document.getElementById('tele-srv-' + b.id).textContent = \`\${b.host}:\${b.port}\`;
      document.getElementById('tele-prx-' + b.id).textContent = b.effectiveProxy || b.proxy || 'Mặc định';
      document.getElementById('tele-pos-' + b.id).textContent = \`\${b.currentPing}ms | \${b.currentCoords}\`;
      document.getElementById('tele-item-' + b.id).textContent = b.heldItem;

      const pwrBtn = document.getElementById('btn-pwr-' + b.id);
      pwrBtn.className = 'act-btn ' + (b.isManualStopped ? 'btn-on' : 'btn-danger');
      pwrBtn.textContent = b.isManualStopped ? '▶ BẬT BOT' : '■ TẮT BOT';

      const setToggleUI = (elId, isOn, label) => {
        const el = document.getElementById(elId);
        el.className = 'act-btn ' + (isOn ? 'btn-on' : 'btn-off');
        el.textContent = \`\${label}: \${isOn ? 'BẬT' : 'TẮT'}\`;
      };

      setToggleUI('btn-thien-' + b.id, b.toggles.thien, 'Thiền (/thien)');
      setToggleUI('btn-ngoi-' + b.id, b.toggles.ngoi, 'Ngồi / Rón Rén');
      setToggleUI('btn-sk1-' + b.id, b.toggles.skill1, 'Kỹ Năng 1');
      setToggleUI('btn-sk2-' + b.id, b.toggles.skill2, 'Kỹ Năng 2');
      setToggleUI('btn-sk3-' + b.id, b.toggles.skill3, 'Kỹ Năng 3');
      setToggleUI('btn-fsk1-' + b.id, b.toggles.fightSkill1, 'Fighting Skill 1');
      setToggleUI('btn-fsk2-' + b.id, b.toggles.fightSkill2, 'Fighting Skill 2');
      setToggleUI('btn-fsk3-' + b.id, b.toggles.fightSkill3, 'Fighting Skill 3');
      setToggleUI('btn-al-' + b.id, b.toggles.attackLeft, 'Đánh Trái');
      setToggleUI('btn-ar-' + b.id, b.toggles.attackRight, 'Đánh Phải');

      document.getElementById('chat-log-' + b.id).innerHTML = b.chatLogs.length
        ? b.chatLogs.map(l => \`<div>\${l}</div>\`).join('')
        : '<i>Chưa có tin nhắn...</i>';

      document.getElementById('mention-log-' + b.id).innerHTML = b.mentionLogs.length
        ? b.mentionLogs.map(m => \`<div>[\${m.time}] \${m.text}</div>\`).join('')
        : '<i>Chưa có tin nhắn nhắc tên nào...</i>';

      document.getElementById('err-log-' + b.id).innerHTML = b.errorLogs.length
        ? b.errorLogs.map((e, idx) => \`
            <div class="err-row">
              <div>[\${e.time}] <b>[\${e.type}]</b> (Tầng \${e.stage || 1} | Proxy: \${e.proxy || '-'}): \${e.details}</div>
              <button class="copy-mini" onclick="copySingleError(\${b.id}, \${idx})">Copy</button>
            </div>
          \`).join('')
        : '<span style="color:#4ade80;">Hoạt động ổn định, không có lỗi!</span>';
    }

    async function fetchState() {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        applyStateFromServer(data);
      } catch (e) {}
    }

    fetchState();
    setInterval(fetchState, 3000);
  </script>
</body>
</html>
  `);
});

app.listen(port, () => console.log(`[HTTP SERVER] _Zang_ running on port ${port}`));

process.on('uncaughtException', (err) => {
  if (isIgnorableSocketError(err)) return;
  console.error('[Uncaught Exception]', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', String(reason));
});
