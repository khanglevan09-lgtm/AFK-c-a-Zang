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
const dnsCache = new Map(); // Cache phân giải SRV/Host trong 5 phút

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
    msg.includes('socket closed')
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

function isSessionOrServerBusyKick(reason) {
  const raw = String(reason || '').toLowerCase();
  const norm = normalizeText(reason);
  return (
    raw.includes('ᴄùɴɢ ɪᴘ') ||
    raw.includes('ɴɢườɪ ᴋʜáᴄ') ||
    norm.includes('cung ip') ||
    norm.includes('nguoi khac') ||
    norm.includes('already') ||
    norm.includes('luu du lieu') ||
    norm.includes('dang tat') ||
    norm.includes('bao tri') ||
    norm.includes('restarting') ||
    norm.includes('closed')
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

async function resolveMinecraftEndpoint(host, portNum) {
  const cleanHost = (host || '').trim();
  const fallbackPort = parseInt(portNum, 10) || 25565;
  const cacheKey = `${cleanHost}:${fallbackPort}`;

  const cached = dnsCache.get(cacheKey);
  if (cached && cached.expireAt > Date.now()) {
    return cached.value;
  }

  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanHost) || cleanHost.includes(':');
  let resolved = { host: cleanHost, port: fallbackPort };

  if (!isIp && cleanHost) {
    try {
      const srvRecords = await dns.resolveSrv(`_minecraft._tcp.${cleanHost}`);
      if (Array.isArray(srvRecords) && srvRecords.length > 0) {
        srvRecords.sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
        const best = srvRecords[0];
        resolved = {
          host: best.name.replace(/\.$/, ''),
          port: parseInt(best.port, 10) || fallbackPort
        };
      }
    } catch (e) {}
  }

  dnsCache.set(cacheKey, {
    value: resolved,
    expireAt: Date.now() + 5 * 60 * 1000
  });
  return resolved;
}

// ============================================================================
// LỚP QUẢN LÝ BOT DUY NHẤT (TỐI ƯU ỔN ĐỊNH & BÁM SERVER LIÊN TỤC)
// ============================================================================
class SingleBotManager {
  constructor(config = {}) {
    this.username = config.username || '_Zang_';
    this.password = config.password || 'YourPasswordHere';
    this.host = config.host || 'vangioinetwork.xyz';
    this.port = parseInt(config.port, 10) || 25565;
    this.proxy = config.proxy || '';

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

    this.reconnectAttempts = 0;
    this.nextActionTimestamp = 0;

    this.priorityQueue = [];
    this.autoQueue = [];
    this.isProcessingQueue = false;
    this.lastCommandDispatchTime = 0;
    this._lastErrorSignature = '';
    this._lastErrorTime = 0;

    this.timers = {
      reconnect: null,
      action: null,
      entityTrim: null,
      posCheck: null,
      watchdog: null,
      ping: null,
      login1: null,
      login2: null,
      respawn: null,
      queue: null
    };

    this.intervals = {
      attackLeft: null,
      attackRight: null,
      skillMaster: null,
      hotbar: null
    };

    this.currentCoords = 'Đang xác định...';
    this.currentPing = 0;
    this.lastPacketReceivedTime = Date.now();
    this.lastActionTime = Date.now();

    this.chatLogs = [];
    this.errorLogs = [];
    this.mentionLogs = [];
  }

  getConnectionModeText() {
    return this.proxy ? `SOCKS5: ${this.proxy}` : 'Trực tiếp (Direct TCP)';
  }

  isPlayable() {
    return Boolean(
      this.bot &&
      this.bot._client &&
      this.bot._client.state === 'play' &&
      !this.isManualStopped &&
      (!this.bot._client.socket || this.bot._client.socket.writable)
    );
  }

  addChatLog(msg) {
    const clean = String(msg || '').trim();
    if (!clean) return;
    this.chatLogs.unshift(`[${getVNTime()}] ${clean}`);
    if (this.chatLogs.length > 45) this.chatLogs.pop();
  }

  addErrorLog(type, details) {
    const detailStr = String(details);
    const sig = `${type}|${detailStr}`;
    const now = Date.now();
    if (sig === this._lastErrorSignature && now - this._lastErrorTime < 3000) {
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
      proxy: this.getConnectionModeText()
    });
    if (this.errorLogs.length > 40) this.errorLogs.pop();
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
    if (!msg || !this.isPlayable()) return;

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
    const minGap = isManual ? 250 : 950;
    const waitMs = Math.max(isManual ? 120 : 500, this.lastCommandDispatchTime + minGap - now);
    this.lastCommandDispatchTime = now + waitMs;

    this.timers.queue = setTimeout(() => {
      this.isProcessingQueue = false;
      if (this.isPlayable()) {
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
    if (!this.isPlayable() || !this.bot.entity) return;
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
    if (!this.isPlayable() || !this.bot.entity) return;

    this.syncSneakState();

    if (this.toggles.attackLeft) {
      const safeLeft = Math.max(450, this.attackLeftIntervalMs);
      this.intervals.attackLeft = setInterval(() => {
        if (this.isPlayable() && this.bot.entity) {
          try { this.bot.swingArm('right'); } catch (e) {}
        }
      }, safeLeft);
    }

    if (this.toggles.attackRight) {
      const safeRight = Math.max(450, this.attackRightIntervalMs);
      this.intervals.attackRight = setInterval(() => {
        if (this.isPlayable() && this.bot.entity) {
          try { this.bot.activateItem(); } catch (e) {}
        }
      }, safeRight);
    }

    const hasAnySkill =
      this.toggles.skill1 || this.toggles.skill2 || this.toggles.skill3 ||
      this.toggles.fightSkill1 || this.toggles.fightSkill2 || this.toggles.fightSkill3;

    if (hasAnySkill) {
      this.intervals.skillMaster = setInterval(() => {
        if (!this.isPlayable()) return;
        if (this.toggles.skill1) this.enqueueChat('/kinang_1', true);
        if (this.toggles.skill2) this.enqueueChat('/kinang_2', true);
        if (this.toggles.skill3) this.enqueueChat('/kinang_3', true);
        if (this.toggles.fightSkill1) this.enqueueChat('/fightingskill_1', true);
        if (this.toggles.fightSkill2) this.enqueueChat('/fightingskill_2', true);
        if (this.toggles.fightSkill3) this.enqueueChat('/fightingskill_3', true);
      }, 12500);
    }

    const activeSlots = this.hotbarEnabled.map((enabled, idx) => (enabled ? idx : -1)).filter((idx) => idx !== -1);
    if (activeSlots.length === 1) {
      try { this.bot.setQuickBarSlot(activeSlots[0]); } catch (e) {}
    } else if (activeSlots.length > 1) {
      this.intervals.hotbar = setInterval(() => {
        if (this.isPlayable() && this.bot.entity) {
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

    const timerKeysToClear = ['action', 'entityTrim', 'posCheck', 'watchdog', 'ping', 'login1', 'login2', 'respawn', 'queue'];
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
          oldBot._client.removeAllListeners('packet');
          oldBot._client.end();
        }
        oldBot.end();
      } catch (e) {}
    }
  }

  fullStop(reasonText = 'ĐÃ TẮT THỦ CÔNG') {
    this.isManualStopped = true;
    this.isConnecting = false;
    this.statusType = 'pause';
    this.statusText = reasonText;
    this.nextActionTimestamp = 0;
    if (this.timers.reconnect) {
      clearTimeout(this.timers.reconnect);
      this.timers.reconnect = null;
    }
    this.cleanupSocketOnly();
  }

  scheduleNextAction() {
    if (this.timers.action) clearTimeout(this.timers.action);
    if (!this.isPlayable() || !this.bot.entity) return;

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
    if (!this.isPlayable() || !this.bot.entity) return;

    if (this.toggles.thien) this.enqueueChat('/thien', true);
    if (this.toggles.skill1) this.enqueueChat('/kinang_1', true);
    if (this.toggles.skill2) this.enqueueChat('/kinang_2', true);
    if (this.toggles.skill3) this.enqueueChat('/kinang_3', true);
    if (this.toggles.fightSkill1) this.enqueueChat('/fightingskill_1', true);
    if (this.toggles.fightSkill2) this.enqueueChat('/fightingskill_2', true);
    if (this.toggles.fightSkill3) this.enqueueChat('/fightingskill_3', true);

    this.restartLoops();
  }

  async connect() {
    if (this.isManualStopped || this.isConnecting) return;
    if (this.timers.reconnect) {
      clearTimeout(this.timers.reconnect);
      this.timers.reconnect = null;
    }

    this.isConnecting = true;
    this.cleanupSocketOnly();
    this.isFirstSpawn = true;
    this.lastPacketReceivedTime = Date.now();
    this.statusType = 'off';
    this.statusText = this.reconnectAttempts > 0
      ? `ĐANG KẾT NỐI LẠI (Lần ${this.reconnectAttempts})...`
      : 'ĐANG KẾT NỐI...';

    const endpoint = await resolveMinecraftEndpoint(this.host, this.port);
    if (this.isManualStopped) {
      this.isConnecting = false;
      return;
    }

    const parsedProxy = parseProxyString(this.proxy);

    const attachSocketGuards = (sock) => {
      if (!sock) return;
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 10000);
      sock.on('data', () => {
        this.lastPacketReceivedTime = Date.now();
      });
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
      checkTimeoutInterval: 60 * 1000,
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
            timeout: 12000
          },
          (err, info) => {
            if (err) {
              if (!isIgnorableSocketError(err)) {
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
        socket.setTimeout(12000);
        attachSocketGuards(socket);
        socket.on('timeout', () => {
          socket.destroy();
          if (client && typeof client.emit === 'function') {
            client.emit('error', new Error('Kết nối tới server quá hạn (Server có thể đang tắt)'));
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
        this.bot._client.on('packet', () => {
          this.lastPacketReceivedTime = Date.now();
        });
        this.bot._client.on('error', (err) => {
          if (!isIgnorableSocketError(err)) {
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
      this.statusText = 'ONLINE (ĐANG BÁM SERVER)';
      this.reconnectAttempts = 0;
      this.nextActionTimestamp = 0;
      this.lastPacketReceivedTime = Date.now();
      this.addChatLog(`Đã vào server ổn định! (${this.getConnectionModeText()})`);

      if (this.isFirstSpawn) {
        this.isFirstSpawn = false;

        this.timers.login1 = setTimeout(() => {
          if (this.bot && this.bot._client && !this.isManualStopped) {
            this.enqueueChat(`/l ${this.password}`, false);
          }
        }, 2500);

        this.timers.login2 = setTimeout(() => {
          if (this.isPlayable() && this.bot.entity) {
            this.executeActiveFeaturesOnSpawn();
            this.scheduleNextAction();
          }
        }, 5500);

        // Giữ bộ nhớ nhẹ bằng cách dọn các entity ở xa (> 3 block)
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
        }, 20000);

        // Chỉ đọc ping để hiển thị, KHÔNG tự ngắt kết nối khi ping cao
        this.timers.ping = setInterval(() => {
          if (this.bot && this.bot.player) {
            this.currentPing = this.bot.player.ping || 0;
          }
        }, 5000);

        this.timers.posCheck = setInterval(() => {
          if (this.bot && this.bot.entity && this.bot.entity.position) {
            const pos = this.bot.entity.position;
            this.currentCoords = `X:${pos.x.toFixed(0)} Y:${pos.y.toFixed(0)} Z:${pos.z.toFixed(0)}`;
          }
        }, 10000);

        // Watchdog: chỉ can thiệp khi kết nối thực sự chết hẳn (không nhận bất kỳ packet TCP/MC nào > 75s)
        this.timers.watchdog = setInterval(() => {
          if (!this.bot || this.isManualStopped) return;
          if (Date.now() - this.lastActionTime > 35000) this.scheduleNextAction();

          if (Date.now() - this.lastPacketReceivedTime > 75000) {
            this.addErrorLog('Mất Tín Hiệu Server', 'Không nhận dữ liệu từ server > 75s (Server tắt hoặc rớt mạng). Đang kết nối lại...');
            this.handleReconnect('Mất tín hiệu server > 75s');
          }
        }, 15000);
      }
    });

    this.bot.on('death', () => {
      this.addChatLog('Nhân vật tử vong! Đang tự động hồi sinh...');
      this.timers.respawn = setTimeout(() => {
        if (this.bot && this.bot._client && !this.isManualStopped) {
          try { this.bot.respawn(); } catch (e) {}
        }
        setTimeout(() => {
          if (this.isPlayable() && this.bot.entity) {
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
        this.addErrorLog('Sai Mật Khẩu', 'Mật khẩu /l không đúng. Đã tạm dừng kết nối lại để tránh khóa tài khoản.');
        this.fullStop('SAI MẬT KHẨU - TẠM DỪNG');
        return;
      }
      this.addErrorLog('Bị Server Kick', reasonStr);
      this.handleReconnect(reasonStr);
    });

    this.bot.on('end', (reason) => {
      const reasonStr = String(reason || 'Socket đóng / Server tắt');
      this.addErrorLog('Mất Kết Nối Server', `Lý do: ${reasonStr}`);
      this.handleReconnect(reasonStr);
    });
  }

  handleReconnect(reason = '') {
    if (this.isManualStopped) return;
    if (this.timers.reconnect) return;

    this.isConnecting = false;
    this.cleanupSocketOnly();
    this.reconnectAttempts += 1;

    // Tính thời gian chờ thông minh:
    // - Nếu kẹt session/trùng IP/server đang tắt: chờ 35s-60s để server xả session hoặc khởi động xong
    // - Nếu rớt mạng thông thường: thử lại sau 10s -> 20s -> 30s -> tối đa 60s (không bao giờ bỏ cuộc)
    let waitMs;
    if (isSessionOrServerBusyKick(reason)) {
      waitMs = this.reconnectAttempts <= 2 ? 40000 : 60000;
    } else {
      waitMs = Math.min(60000, 8000 + (this.reconnectAttempts * 4000));
    }

    this.statusType = 'off';
    this.statusText = `CHỜ VÀO LẠI (Lần ${this.reconnectAttempts})`;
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
      username: this.username,
      password: this.password,
      host: this.host,
      port: this.port,
      proxy: this.proxy,
      connectionMode: this.getConnectionModeText(),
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

const hostRaw = process.env.BOT_HOST || 'vangioinetwork.xyz';
let defaultHost = hostRaw;
let defaultPort = parseInt(process.env.BOT_PORT, 10) || 25565;
if (hostRaw.includes(':')) {
  const parts = hostRaw.split(':');
  defaultHost = parts[0];
  defaultPort = parseInt(parts[1], 10) || 25565;
}

const mainBot = new SingleBotManager({
  username: process.env.BOT_USERNAME || '_Zang_',
  password: process.env.BOT_PASSWORD || 'YourPasswordHere',
  host: defaultHost,
  port: defaultPort,
  proxy: process.env.BOT_PROXY || ''
});

mainBot.connect();

// ============================================================================
// REST API (ĐƠN BOT)
// ============================================================================
function buildFullState() {
  const uptimeMin = Math.floor((Date.now() - systemStartTime) / 60000);
  const ramMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  return { uptimeMin, ramMb, bot: mainBot.toJSON() };
}

app.get('/api/ping', (req, res) => res.send('PONG_OK'));
app.get('/api/state', (req, res) => res.json(buildFullState()));

app.post('/api/bot/config', (req, res) => {
  const { username, password, host, proxy } = req.body;
  if (username && username.trim()) mainBot.username = username.trim();
  if (password && password.trim()) mainBot.password = password.trim();
  if (proxy !== undefined) mainBot.proxy = proxy.trim();

  if (host && host.trim()) {
    const cleanHost = host.trim();
    if (cleanHost.includes(':')) {
      const parts = cleanHost.split(':');
      mainBot.host = parts[0];
      mainBot.port = parseInt(parts[1], 10) || 25565;
    } else {
      mainBot.host = cleanHost;
      mainBot.port = 25565;
    }
  }

  dnsCache.clear();
  mainBot.addErrorLog('CẤU HÌNH', `Đã lưu cấu hình [${mainBot.username}] (${mainBot.getConnectionModeText()}).`);
  mainBot.isManualStopped = false;
  mainBot.reconnectAttempts = 0;
  mainBot.connect();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/toggle/:feature', (req, res) => {
  const feat = req.params.feature;
  if (!mainBot.toggles.hasOwnProperty(feat)) return res.status(404).json({ error: 'Invalid feature' });

  mainBot.toggles[feat] = !mainBot.toggles[feat];
  const stateVal = mainBot.toggles[feat];

  if (mainBot.isPlayable() && mainBot.bot.entity) {
    if (feat === 'thien') mainBot.enqueueChat('/thien', false);
    if (feat === 'skill1' && stateVal) mainBot.enqueueChat('/kinang_1', false);
    if (feat === 'skill2' && stateVal) mainBot.enqueueChat('/kinang_2', false);
    if (feat === 'skill3' && stateVal) mainBot.enqueueChat('/kinang_3', false);
    if (feat === 'fightSkill1' && stateVal) mainBot.enqueueChat('/fightingskill_1', false);
    if (feat === 'fightSkill2' && stateVal) mainBot.enqueueChat('/fightingskill_2', false);
    if (feat === 'fightSkill3' && stateVal) mainBot.enqueueChat('/fightingskill_3', false);

    mainBot.restartLoops();
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/command', (req, res) => {
  const { command } = req.body;
  if (command && !mainBot.isManualStopped) {
    mainBot.enqueueChat(command, false);
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/hotbar', (req, res) => {
  const { duration, slots } = req.body;
  if (duration && parseInt(duration, 10) >= 1) mainBot.hotbarHoldDurationSec = parseInt(duration, 10);
  if (Array.isArray(slots) && slots.length === 9) {
    mainBot.hotbarEnabled = slots.map(Boolean);
  }
  mainBot.restartLoops();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/click-speed', (req, res) => {
  const left = parseFloat(req.body.leftSpeed);
  const right = parseFloat(req.body.rightSpeed);
  if (!isNaN(left) && left >= 0.4) mainBot.attackLeftIntervalMs = Math.round(left * 1000);
  if (!isNaN(right) && right >= 0.4) mainBot.attackRightIntervalMs = Math.round(right * 1000);
  mainBot.restartLoops();
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/power', (req, res) => {
  if (mainBot.isManualStopped) {
    mainBot.isManualStopped = false;
    mainBot.reconnectAttempts = 0;
    mainBot.addErrorLog('THỦ CÔNG', 'Đã BẬT lại Bot.');
    mainBot.connect();
  } else {
    mainBot.addErrorLog('THỦ CÔNG', 'Đã TẮT Bot thủ công.');
    mainBot.fullStop('ĐÃ TẮT THỦ CÔNG');
  }
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/bot/clear-logs', (req, res) => {
  if (req.body.type === 'error') mainBot.errorLogs.length = 0;
  if (req.body.type === 'mention') mainBot.mentionLogs.length = 0;
  if (req.body.type === 'chat') mainBot.chatLogs.length = 0;
  res.json({ ok: true, state: buildFullState() });
});

app.post('/api/hard-restart', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => process.exit(1), 500);
});

// ============================================================================
// GIAO DIỆN _Zang_ (ĐƠN BOT GỌN NHẸ)
// ============================================================================
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>_Zang_ — Single Bot</title>
  <link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800&family=Plus+Jakarta+Sans:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --card-bg: rgba(13, 19, 36, 0.94);
      --header-bg: rgba(30, 41, 59, 0.95);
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
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    .top-bar {
      height: 48px;
      background: rgba(15, 23, 42, 0.95);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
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
    .main-wrap {
      flex: 1;
      display: flex;
      justify-content: center;
      align-items: flex-start;
      padding: 16px;
    }
    .bot-panel {
      width: 760px;
      max-width: 100%;
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 14px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.75);
      overflow: hidden;
    }
    .panel-header {
      height: 44px;
      background: var(--header-bg);
      border-bottom: 1px solid rgba(255,255,255,0.1);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
    }
    .win-title { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 0.9rem; }
    .dot-status { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
    .dot-on { background: #4ade80; box-shadow: 0 0 8px #4ade80; }
    .dot-off { background: #f43f5e; box-shadow: 0 0 8px #f43f5e; }
    .dot-pause { background: #fbbf24; }
    .win-tabs { display: flex; background: rgba(2, 6, 23, 0.7); border-bottom: 1px solid rgba(255,255,255,0.08); padding: 0 8px; overflow-x: auto; }
    .tab-btn { padding: 10px 14px; font-size: 0.8rem; font-weight: 700; color: #94a3b8; background: transparent; border: none; border-bottom: 2px solid transparent; cursor: pointer; white-space: nowrap; }
    .tab-btn.active { color: #38bdf8; border-bottom-color: #38bdf8; background: rgba(56, 189, 248, 0.08); }
    .win-body { padding: 14px; font-size: 0.84rem; }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }
    .telemetry-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px; }
    .tele-box { background: rgba(0,0,0,0.45); border: 1px solid rgba(255,255,255,0.08); padding: 8px 10px; border-radius: 8px; }
    .tele-lbl { font-size: 0.66rem; color: #94a3b8; text-transform: uppercase; font-weight: 700; }
    .tele-val { font-size: 0.82rem; font-weight: 700; color: #f8fafc; margin-top: 2px; word-break: break-all; }
    .section-box { background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 10px; margin-bottom: 10px; }
    .section-title { font-size: 0.76rem; font-weight: 800; color: var(--cyan); margin-bottom: 8px; text-transform: uppercase; }
    .btn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(145px, 1fr)); gap: 6px; }
    .act-btn { padding: 8px 10px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.15); font-weight: 700; font-size: 0.78rem; cursor: pointer; color: #fff; text-align: center; transition: transform 0.06s ease; }
    .act-btn:active { transform: scale(0.96); }
    .btn-on { background: linear-gradient(135deg, #16a34a, #15803d); border-color: #4ade80; }
    .btn-off { background: linear-gradient(135deg, #334155, #1e293b); color: #cbd5e1; }
    .btn-danger { background: linear-gradient(135deg, #dc2626, #991b1b); }
    .btn-primary { background: linear-gradient(135deg, #0284c7, #0369a1); }
    .btn-purple { background: linear-gradient(135deg, #9333ea, #6b21a8); }
    .input-row { display: flex; gap: 6px; margin-bottom: 10px; }
    .form-2col { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 8px; }
    input[type="text"], input[type="password"], input[type="number"] {
      width: 100%; padding: 8px 10px; border-radius: 6px;
      border: 1px solid rgba(255,255,255,0.18); background: rgba(0,0,0,0.65);
      color: #fff; font-size: 0.82rem; outline: none;
    }
    label { display: block; font-size: 0.74rem; color: #94a3b8; margin-bottom: 3px; font-weight: 600; }
    .hotbar-row { display: grid; grid-template-columns: repeat(9, 1fr); gap: 4px; margin: 6px 0 8px; }
    .hb-cell { background: rgba(0,0,0,0.55); border: 1px solid rgba(255,255,255,0.12); border-radius: 6px; padding: 5px 2px; text-align: center; font-size: 0.72rem; }
    .log-box { background: rgba(0,0,0,0.75); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 8px; padding: 8px; height: 150px; overflow-y: auto; font-family: monospace; font-size: 0.76rem; color: #38bdf8; }
    .log-box.err { color: #f87171; border-color: rgba(244, 63, 94, 0.3); height: 165px; }
    .log-box.mention { color: #facc15; border-color: rgba(250, 204, 21, 0.35); height: 105px; }
    .err-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 4px 0; border-bottom: 1px dashed rgba(248, 113, 113, 0.15); }
    .copy-mini { background: rgba(56, 189, 248, 0.18); border: 1px solid rgba(56, 189, 248, 0.4); color: #e0f2fe; border-radius: 4px; padding: 2px 6px; font-size: 0.68rem; cursor: pointer; font-weight: 700; white-space: nowrap; }
    .copy-mini:hover { background: rgba(56, 189, 248, 0.35); }
    @media (max-width: 600px) {
      .telemetry-grid, .form-2col { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>

  <div class="top-bar">
    <div class="brand">_Zang_</div>
    <div class="sys-stats">
      <div class="sys-pill">Uptime: <b id="sys-uptime" style="color:#38bdf8;">0p</b></div>
      <div class="sys-pill">RAM: <b id="sys-ram" style="color:#4ade80;">0 MB</b></div>
      <button class="act-btn btn-danger" style="padding:6px 10px;" onclick="hardRestart()">Reset App</button>
    </div>
  </div>

  <div class="main-wrap">
    <div class="bot-panel">
      <div class="panel-header">
        <div class="win-title">
          <span class="dot-status dot-off" id="dot-status"></span>
          <span id="wtitle">Đang tải...</span>
        </div>
      </div>

      <div class="win-tabs">
        <button class="tab-btn active" data-tab="control" onclick="switchTab('control')">Điều Khiển & Skill</button>
        <button class="tab-btn" data-tab="hotbar" onclick="switchTab('hotbar')">Ô Công Cụ & Click</button>
        <button class="tab-btn" data-tab="logs" onclick="switchTab('logs')">Chat, Nhắc Tên & Lỗi</button>
        <button class="tab-btn" data-tab="config" onclick="switchTab('config')">Cấu Hình Kết Nối</button>
      </div>

      <div class="win-body">
        <div class="tab-pane active" data-pane="control">
          <div class="telemetry-grid">
            <div class="tele-box"><div class="tele-lbl">Server</div><div class="tele-val" id="tele-srv">-</div></div>
            <div class="tele-box"><div class="tele-lbl">Đường Truyền</div><div class="tele-val" style="color:#fbbf24;" id="tele-prx">-</div></div>
            <div class="tele-box"><div class="tele-lbl">Ping / Tọa Độ</div><div class="tele-val" style="color:#38bdf8;" id="tele-pos">-</div></div>
          </div>

          <div class="input-row">
            <input type="text" id="cmd-input" placeholder="Gửi chat hoặc lệnh ưu tiên vào server..." onkeydown="if(event.key==='Enter') sendChat()">
            <button class="act-btn btn-primary" onclick="sendChat()">Gửi Ngay</button>
          </div>

          <div class="section-box">
            <div class="section-title">Thao Tác Nhanh & Trạng Thái</div>
            <div class="btn-grid">
              <button class="act-btn" id="btn-pwr" onclick="togglePower()"></button>
              <button class="act-btn" id="btn-thien" onclick="toggleFeature('thien')"></button>
              <button class="act-btn" id="btn-ngoi" onclick="toggleFeature('ngoi')"></button>
              <button class="act-btn btn-purple" onclick="quickCmd('[inv]')">Túi Đồ [inv]</button>
              <button class="act-btn btn-danger" onclick="quickCmd('/tusat')">Tự Sát (/tusat)</button>
            </div>
          </div>

          <div class="section-box">
            <div class="section-title">Kỹ Năng Cơ Bản (Lặp 12.5s)</div>
            <div class="btn-grid">
              <button class="act-btn" id="btn-sk1" onclick="toggleFeature('skill1')"></button>
              <button class="act-btn" id="btn-sk2" onclick="toggleFeature('skill2')"></button>
              <button class="act-btn" id="btn-sk3" onclick="toggleFeature('skill3')"></button>
            </div>
          </div>

          <div class="section-box">
            <div class="section-title">Fighting Skill Tự Động (/fightingskill_1..3 — Lặp 12.5s)</div>
            <div class="btn-grid">
              <button class="act-btn" id="btn-fsk1" onclick="toggleFeature('fightSkill1')"></button>
              <button class="act-btn" id="btn-fsk2" onclick="toggleFeature('fightSkill2')"></button>
              <button class="act-btn" id="btn-fsk3" onclick="toggleFeature('fightSkill3')"></button>
            </div>
          </div>
        </div>

        <div class="tab-pane" data-pane="hotbar">
          <div class="section-box">
            <div class="section-title">Đánh Liên Tục (Click Mouse)</div>
            <div class="btn-grid" style="margin-bottom:8px;">
              <button class="act-btn" id="btn-al" onclick="toggleFeature('attackLeft')"></button>
              <button class="act-btn" id="btn-ar" onclick="toggleFeature('attackRight')"></button>
            </div>
            <div class="form-2col">
              <div><label>Tốc độ Trái (giây, tối thiểu 0.4):</label><input type="number" step="0.1" min="0.4" id="spd-l" value="0.8"></div>
              <div><label>Tốc độ Phải (giây, tối thiểu 0.4):</label><input type="number" step="0.1" min="0.4" id="spd-r" value="0.8"></div>
            </div>
            <button class="act-btn btn-primary" style="width:100%;" onclick="saveClickSpeed()">Lưu Tốc Độ Click</button>
          </div>

          <div class="section-box">
            <div class="section-title">Luân Chuyển Ô Công Cụ (Hotbar 1 ➔ 9)</div>
            <div class="tele-lbl" style="margin-bottom:6px;">Đang cầm: <span style="color:#fbbf24;" id="tele-item">-</span></div>
            <label>Thời gian cầm mỗi ô (giây):</label>
            <input type="number" min="1" id="hb-dur" value="5">
            <div class="hotbar-row" id="hotbar-grid"></div>
            <button class="act-btn btn-primary" style="width:100%;" onclick="saveHotbar()">Lưu Thiết Lập Ô Cầm</button>
          </div>
        </div>

        <div class="tab-pane" data-pane="logs">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
            <div class="section-title" style="margin:0;">Chat Server (Realtime)</div>
            <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs('chat')">Xóa Chat</button>
          </div>
          <div class="log-box" id="chat-log"></div>

          <div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 6px;">
            <div class="section-title" style="margin:0; color:#facc15;">Nhật Ký Nhắc Tên</div>
            <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs('mention')">Xóa Mention</button>
          </div>
          <div class="log-box mention" id="mention-log"></div>

          <div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 6px;">
            <div class="section-title" style="margin:0; color:#f87171;">Nhật Ký Kết Nối & Sự Cố</div>
            <div style="display:flex; gap:6px;">
              <button class="act-btn btn-primary" style="padding:3px 8px; font-size:0.7rem;" onclick="copyAllErrors()">Copy Log</button>
              <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs('error')">Xóa Log</button>
            </div>
          </div>
          <div class="log-box err" id="err-log"></div>
        </div>

        <div class="tab-pane" data-pane="config">
          <div class="section-box">
            <div class="section-title">Tài Khoản, Server & SOCKS5 Proxy (Tùy Chọn)</div>
            <div class="form-2col">
              <div><label>Tên Nhân Vật:</label><input type="text" id="cfg-user"></div>
              <div><label>Mật Khẩu (/l):</label><input type="password" id="cfg-pass"></div>
            </div>
            <div style="margin-bottom:8px;">
              <label>IP Server (Host:Port):</label>
              <input type="text" id="cfg-host">
            </div>
            <div style="margin-bottom:10px;">
              <label>SOCKS5 Proxy IP (Để trống = Kết nối trực tiếp):</label>
              <input type="text" id="cfg-proxy" placeholder="ip:port hoặc user:pass@ip:port">
            </div>
            <button class="act-btn btn-primary" style="width:100%;" onclick="saveConfig()">Lưu & Kết Nối Lại</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script>
    let latestBotData = null;
    let configInitialized = false;

    document.getElementById('hotbar-grid').innerHTML = [0,1,2,3,4,5,6,7,8].map(i => \`
      <div class="hb-cell">
        <div>Ô \${i+1}</div>
        <input type="checkbox" id="hb-\${i}">
      </div>
    \`).join('');

    function switchTab(tabName) {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.dataset.pane === tabName));
    }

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
      return \`[\${e.time}] [Bot: \${e.bot || '-'}] [Srv: \${e.target || '-'}] [\${e.proxy || '-'}] [\${e.type}]: \${e.details}\`;
    }

    function copyAllErrors() {
      if (!latestBotData || !latestBotData.errorLogs || !latestBotData.errorLogs.length) return alert('Không có log nào để copy!');
      const text = latestBotData.errorLogs.map(formatSingleError).join('\\n');
      copyTextToClipboard(text, \`Đã copy \${latestBotData.errorLogs.length} dòng log!\`);
    }

    function copySingleError(idx) {
      if (!latestBotData || !latestBotData.errorLogs || !latestBotData.errorLogs[idx]) return;
      copyTextToClipboard(formatSingleError(latestBotData.errorLogs[idx]), 'Đã copy dòng log!');
    }

    function applyStateFromServer(data) {
      if (!data || !data.bot) return;
      document.getElementById('sys-uptime').textContent = data.uptimeMin + ' phút';
      document.getElementById('sys-ram').textContent = data.ramMb + ' MB';

      const b = data.bot;
      latestBotData = b;

      if (!configInitialized) {
        configInitialized = true;
        document.getElementById('cfg-user').value = b.username;
        document.getElementById('cfg-pass').value = b.password;
        document.getElementById('cfg-host').value = b.host + (b.port !== 25565 ? ':' + b.port : '');
        document.getElementById('cfg-proxy').value = b.proxy || '';
        document.getElementById('spd-l').value = (b.attackLeftIntervalMs / 1000).toFixed(1);
        document.getElementById('spd-r').value = (b.attackRightIntervalMs / 1000).toFixed(1);
        document.getElementById('hb-dur').value = b.hotbarHoldDurationSec;
        for (let i = 0; i < 9; i++) {
          document.getElementById('hb-' + i).checked = Boolean(b.hotbarEnabled[i]);
        }
      }

      document.getElementById('dot-status').className = 'dot-status dot-' + b.statusType;
      document.getElementById('wtitle').textContent = \`\${b.username} — \${b.statusText}\`;
      document.getElementById('tele-srv').textContent = \`\${b.host}:\${b.port}\`;
      document.getElementById('tele-prx').textContent = b.connectionMode;
      document.getElementById('tele-pos').textContent = \`\${b.currentPing}ms | \${b.currentCoords}\`;
      document.getElementById('tele-item').textContent = b.heldItem;

      const pwrBtn = document.getElementById('btn-pwr');
      pwrBtn.className = 'act-btn ' + (b.isManualStopped ? 'btn-on' : 'btn-danger');
      pwrBtn.textContent = b.isManualStopped ? '▶ BẬT BOT' : '■ TẮT BOT';

      const setToggleUI = (elId, isOn, label) => {
        const el = document.getElementById(elId);
        el.className = 'act-btn ' + (isOn ? 'btn-on' : 'btn-off');
        el.textContent = \`\${label}: \${isOn ? 'BẬT' : 'TẮT'}\`;
      };

      setToggleUI('btn-thien', b.toggles.thien, 'Thiền (/thien)');
      setToggleUI('btn-ngoi', b.toggles.ngoi, 'Ngồi / Rón Rén');
      setToggleUI('btn-sk1', b.toggles.skill1, 'Kỹ Năng 1');
      setToggleUI('btn-sk2', b.toggles.skill2, 'Kỹ Năng 2');
      setToggleUI('btn-sk3', b.toggles.skill3, 'Kỹ Năng 3');
      setToggleUI('btn-fsk1', b.toggles.fightSkill1, 'Fighting Skill 1');
      setToggleUI('btn-fsk2', b.toggles.fightSkill2, 'Fighting Skill 2');
      setToggleUI('btn-fsk3', b.toggles.fightSkill3, 'Fighting Skill 3');
      setToggleUI('btn-al', b.toggles.attackLeft, 'Đánh Trái');
      setToggleUI('btn-ar', b.toggles.attackRight, 'Đánh Phải');

      document.getElementById('chat-log').innerHTML = b.chatLogs.length
        ? b.chatLogs.map(l => \`<div>\${l}</div>\`).join('')
        : '<i>Chưa có tin nhắn...</i>';

      document.getElementById('mention-log').innerHTML = b.mentionLogs.length
        ? b.mentionLogs.map(m => \`<div>[\${m.time}] \${m.text}</div>\`).join('')
        : '<i>Chưa có tin nhắn nhắc tên nào...</i>';

      document.getElementById('err-log').innerHTML = b.errorLogs.length
        ? b.errorLogs.map((e, idx) => \`
            <div class="err-row">
              <div>[\${e.time}] <b>[\${e.type}]</b>: \${e.details}</div>
              <button class="copy-mini" onclick="copySingleError(\${idx})">Copy</button>
            </div>
          \`).join('')
        : '<span style="color:#4ade80;">Đang bám server ổn định, chưa ghi nhận sự cố!</span>';
    }

    async function toggleFeature(feat) {
      if (latestBotData && latestBotData.toggles) {
        latestBotData.toggles[feat] = !latestBotData.toggles[feat];
        applyStateFromServer({
          uptimeMin: parseInt(document.getElementById('sys-uptime').textContent) || 0,
          ramMb: parseFloat(document.getElementById('sys-ram').textContent) || 0,
          bot: latestBotData
        });
      }
      const res = await fetch('/api/bot/toggle/' + feat, { method: 'POST' });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function togglePower() {
      const res = await fetch('/api/bot/power', { method: 'POST' });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function sendChat() {
      const input = document.getElementById('cmd-input');
      const cmd = input.value.trim();
      if (!cmd) return;
      input.value = '';
      const res = await fetch('/api/bot/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function quickCmd(cmd) {
      const res = await fetch('/api/bot/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function saveConfig() {
      const username = document.getElementById('cfg-user').value;
      const password = document.getElementById('cfg-pass').value;
      const host = document.getElementById('cfg-host').value;
      const proxy = document.getElementById('cfg-proxy').value;
      const res = await fetch('/api/bot/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, host, proxy })
      });
      const data = await res.json();
      configInitialized = false;
      applyStateFromServer(data);
    }

    async function saveHotbar() {
      const duration = document.getElementById('hb-dur').value;
      const slots = [];
      for (let i = 0; i < 9; i++) slots.push(document.getElementById('hb-' + i).checked);
      const res = await fetch('/api/bot/hotbar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ duration, slots })
      });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function saveClickSpeed() {
      const leftSpeed = document.getElementById('spd-l').value;
      const rightSpeed = document.getElementById('spd-r').value;
      const res = await fetch('/api/bot/click-speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leftSpeed, rightSpeed })
      });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function clearLogs(type) {
      const res = await fetch('/api/bot/clear-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type })
      });
      const data = await res.json();
      applyStateFromServer(data);
    }

    async function hardRestart() {
      if (!confirm('Khởi động lại toàn bộ ứng dụng?')) return;
      await fetch('/api/hard-restart', { method: 'POST' });
    }

    async function fetchState() {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        applyStateFromServer(data);
      } catch (e) {}
    }

    fetchState();
    setInterval(fetchState, 3500);
  </script>
</body>
</html>
  `);
});

app.listen(port, () => console.log(`[HTTP SERVER] _Zang_ Single-Bot running on port ${port}`));

process.on('uncaughtException', (err) => {
  if (isIgnorableSocketError(err)) return;
  console.error('[Uncaught Exception]', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', String(reason));
});
