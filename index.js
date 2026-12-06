const mineflayer = require('mineflayer');
const express = require('express');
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

function getVNTime() {
  return new Date().toLocaleTimeString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

// ============================================================================
// LỚP QUẢN LÝ TỪNG BOT ĐỘC LẬP (BOT INSTANCE)
// ============================================================================
class BotInstance {
  constructor(id, config = {}) {
    this.id = id;
    this.username = config.username || `Bot_${id}`;
    this.password = config.password || 'YourPasswordHere';
    this.host = config.host || 'vangioinetwork.xyz';
    this.port = parseInt(config.port) || 25565;
    this.proxy = config.proxy || ''; // ip:port hoặc user:pass@ip:port (SOCKS5)

    // Trạng thái các công tắc điều khiển (Đã xóa afkmode, quylay, dinhthan, quanghao)
    this.toggles = {
      thien: false,
      ngoi: false,          // Ngồi / Rón rén (Sneak chuẩn xác)
      attackLeft: false,
      attackRight: false,
      skill1: false,        // /kinang_1 (lặp 10s)
      skill2: false,        // /kinang_2 (lặp 10s)
      skill3: false,        // /kinang_3 (lặp 10s)
      fightSkill1: false,   // /fightingskill_1 (lặp 10s)
      fightSkill2: false,   // /fightingskill_2 (lặp 10s)
      fightSkill3: false    // /fightingskill_3 (lặp 10s)
    };

    // Cấu hình tốc độ & Hotbar
    this.attackLeftIntervalMs = 500;
    this.attackRightIntervalMs = 500;
    this.hotbarEnabled = [false, false, false, false, false, false, false, false, false];
    this.hotbarHoldDurationSec = 5;
    this.currentHotbarCycleIndex = 0;

    // Trạng thái kết nối & Reconnect 3 tầng
    this.bot = null;
    this.isManualStopped = false;
    this.isFirstSpawn = true;
    this.statusText = 'KHỞI TẠO';
    this.statusType = 'off'; // 'on', 'off', 'pause', 'sleep'

    // Biến theo dõi Reconnect 3 tầng
    this.reconnectStage = 1;         // 1: Nhanh, 2: Vượt kẹt 45s, 3: Nghỉ 2 phút
    this.stage1Attempts = 0;
    this.stage2Attempts = 0;
    this.disconnectStartTime = null;
    this.nextActionTimestamp = 0;

    // Hàng đợi gửi lệnh chống nghẽn packet
    this.commandQueue = [];
    this.isProcessingQueue = false;

    this.timers = {
      reconnect: null,
      sleep2Min: null,
      action: null,
      antiAfk: null,
      ramGc: null,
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
      skill1: null,
      skill2: null,
      skill3: null,
      fightSkill1: null,
      fightSkill2: null,
      fightSkill3: null,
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

  addChatLog(msg) {
    this.chatLogs.unshift(`[${getVNTime()}] ${msg}`);
    if (this.chatLogs.length > 35) this.chatLogs.pop();
  }

  addErrorLog(type, details) {
    this.errorLogs.unshift({ time: getVNTime(), type, details });
    if (this.errorLogs.length > 30) this.errorLogs.pop();
  }

  addMentionLog(msg) {
    this.mentionLogs.unshift({ time: getVNTime(), text: msg });
    if (this.mentionLogs.length > 20) this.mentionLogs.pop();
  }

  getHeldItemName() {
    if (!this.bot || !this.bot.heldItem) return 'Tay không';
    const item = this.bot.heldItem;
    return item.customName || item.displayName || item.name || 'Vật phẩm';
  }

  // Hàng đợi lệnh an toàn: Tránh gửi dồn dập làm server trễ hoặc kick
  enqueueChat(msg, isSystemAuto = true) {
    if (!msg || this.isManualStopped) return;
    if (!this.bot || !this.bot._client || this.bot._client.state !== 'play') return;

    this.commandQueue.push({ msg, isSystemAuto });
    this.processCommandQueue();
  }

  processCommandQueue() {
    if (this.isProcessingQueue || this.commandQueue.length === 0) return;
    this.isProcessingQueue = true;

    const item = this.commandQueue.shift();
    if (this.bot && this.bot._client && this.bot._client.state === 'play' && !this.isManualStopped) {
      try {
        this.bot.chat(item.msg);
        this.addChatLog(item.isSystemAuto ? `[AUTO]: ${item.msg}` : `[ADMIN]: ${item.msg}`);
      } catch (e) {
        this.addErrorLog('Lỗi Gửi Lệnh', e.message);
      }
    }

    this.timers.queue = setTimeout(() => {
      this.isProcessingQueue = false;
      this.processCommandQueue();
    }, 350);
  }

  // Áp dụng trạng thái Ngồi (Sneak) chuẩn xác theo công tắc
  syncSneakState() {
    if (!this.bot || !this.bot.entity || !this.bot._client || this.bot._client.state !== 'play') return;
    try {
      this.bot.setControlState('sneak', Boolean(this.toggles.ngoi));
    } catch (e) {}
  }

  stopFeatureLoops() {
    Object.keys(this.intervals).forEach(k => {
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

    // 1. Đồng bộ trạng thái Ngồi / Rón rén (Chỉ bật khi toggles.ngoi = true, tắt hẳn khi false)
    this.syncSneakState();

    // 2. Đánh trái liên tục
    if (this.toggles.attackLeft) {
      this.intervals.attackLeft = setInterval(() => {
        if (this.bot && this.bot.entity && this.bot._client?.state === 'play' && !this.isManualStopped) {
          try { this.bot.swingArm('right'); } catch (e) {}
        }
      }, this.attackLeftIntervalMs);
    }

    // 3. Đánh phải liên tục
    if (this.toggles.attackRight) {
      this.intervals.attackRight = setInterval(() => {
        if (this.bot && this.bot.entity && this.bot._client?.state === 'play' && !this.isManualStopped) {
          try { this.bot.activateItem(); } catch (e) {}
        }
      }, this.attackRightIntervalMs);
    }

    // 4. Bộ lệnh Kỹ Năng cũ (/kinang_1, 2, 3) lặp lại mỗi 10s
    if (this.toggles.skill1) {
      this.intervals.skill1 = setInterval(() => {
        if (this.toggles.skill1) this.enqueueChat('/kinang_1', true);
      }, 10000);
    }
    if (this.toggles.skill2) {
      this.intervals.skill2 = setInterval(() => {
        if (this.toggles.skill2) this.enqueueChat('/kinang_2', true);
      }, 10000);
    }
    if (this.toggles.skill3) {
      this.intervals.skill3 = setInterval(() => {
        if (this.toggles.skill3) this.enqueueChat('/kinang_3', true);
      }, 10000);
    }

    // 5. Bộ lệnh Fighting Skill mới (/fightingskill_1, 2, 3) lặp lại mỗi 10s
    if (this.toggles.fightSkill1) {
      this.intervals.fightSkill1 = setInterval(() => {
        if (this.toggles.fightSkill1) this.enqueueChat('/fightingskill_1', true);
      }, 10000);
    }
    if (this.toggles.fightSkill2) {
      this.intervals.fightSkill2 = setInterval(() => {
        if (this.toggles.fightSkill2) this.enqueueChat('/fightingskill_2', true);
      }, 10000);
    }
    if (this.toggles.fightSkill3) {
      this.intervals.fightSkill3 = setInterval(() => {
        if (this.toggles.fightSkill3) this.enqueueChat('/fightingskill_3', true);
      }, 10000);
    }

    // 6. Luân chuyển ô Hotbar
    const activeSlots = this.hotbarEnabled.map((enabled, idx) => enabled ? idx : -1).filter(idx => idx !== -1);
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
    this.commandQueue = [];
    this.isProcessingQueue = false;
    this.currentCoords = 'Đang xác định...';
    this.currentPing = 0;

    const timerKeysToClear = ['action', 'antiAfk', 'ramGc', 'posCheck', 'watchdog', 'ping', 'login1', 'login2', 'respawn', 'queue'];
    timerKeysToClear.forEach(k => {
      if (this.timers[k]) {
        clearTimeout(this.timers[k]);
        clearInterval(this.timers[k]);
        this.timers[k] = null;
      }
    });

    if (this.bot) {
      try {
        this.bot.removeAllListeners();
        if (this.bot._client) {
          this.bot._client.removeAllListeners();
          this.bot._client.end();
        }
        this.bot.end();
      } catch (e) {}
      this.bot = null;
    }

    if (global.gc) {
      try { global.gc(); } catch (e) {}
    }
  }

  fullStop(reasonText = 'ĐÃ TẮT THỦ CÔNG') {
    this.isManualStopped = true;
    this.statusType = 'pause';
    this.statusText = reasonText;
    this.nextActionTimestamp = 0;
    if (this.timers.reconnect) { clearTimeout(this.timers.reconnect); this.timers.reconnect = null; }
    if (this.timers.sleep2Min) { clearTimeout(this.timers.sleep2Min); this.timers.sleep2Min = null; }
    this.cleanupSocketOnly();
  }

  // Hành động nhẹ chống kick AFK (Đã loại bỏ hoàn toàn sneak để không gây lỗi nút Ngồi)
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

    this.timers.action = setTimeout(() => this.scheduleNextAction(), Math.floor(8000 + Math.random() * 5000));
  }

  scheduleRandomRotation() {
    if (this.timers.antiAfk) clearTimeout(this.timers.antiAfk);
    if (this.isManualStopped) return;

    this.timers.antiAfk = setTimeout(() => {
      if (this.bot && this.bot.entity && this.bot.health > 0 && this.bot._client?.state === 'play') {
        try {
          this.bot.look(
            this.bot.entity.yaw + (Math.random() - 0.5) * 0.25,
            this.bot.entity.pitch + (Math.random() - 0.5) * 0.1,
            true
          );
        } catch (e) {}
      }
      this.scheduleRandomRotation();
    }, Math.floor(15000 + Math.random() * 15000));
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

  connect() {
    if (this.isManualStopped) return;
    if (this.timers.reconnect) { clearTimeout(this.timers.reconnect); this.timers.reconnect = null; }
    if (this.timers.sleep2Min) { clearTimeout(this.timers.sleep2Min); this.timers.sleep2Min = null; }

    this.cleanupSocketOnly();
    this.isFirstSpawn = true;
    this.lastTimeAge = 0;
    this.lastTimeAgeUpdate = Date.now();
    this.statusType = 'off';
    this.statusText = `ĐANG KẾT NỐI (Tầng ${this.reconnectStage})...`;

    const options = {
      host: this.host,
      port: this.port,
      username: this.username,
      hideErrors: true,
      checkTimeoutInterval: 45 * 1000,
      keepAlive: true,
      physicsEnabled: true,
      viewDistance: 'tiny'
    };

    // Gán SOCKS5 Proxy riêng cho từng Bot để tránh trùng IP
    if (this.proxy && this.proxy.trim() !== '') {
      options.connect = (client) => {
        let proxyHost = this.proxy.trim();
        let proxyPort = 1080;
        let proxyUser = undefined;
        let proxyPass = undefined;

        try {
          if (proxyHost.includes('@')) {
            const [authPart, addrPart] = proxyHost.split('@');
            const [u, p] = authPart.split(':');
            proxyUser = u;
            proxyPass = p;
            const [h, pt] = addrPart.split(':');
            proxyHost = h;
            proxyPort = parseInt(pt) || 1080;
          } else if (proxyHost.includes(':')) {
            const [h, pt] = proxyHost.split(':');
            proxyHost = h;
            proxyPort = parseInt(pt) || 1080;
          }

          SocksClient.createConnection({
            proxy: { host: proxyHost, port: proxyPort, type: 5, userId: proxyUser, password: proxyPass },
            command: 'connect',
            destination: { host: this.host, port: this.port },
            timeout: 15000
          }, (err, info) => {
            if (err) {
              this.addErrorLog('Lỗi Proxy', err.message);
              client.emit('error', err);
              return;
            }
            client.setSocket(info.socket);
            client.emit('connect');
          });
        } catch (parseErr) {
          this.addErrorLog('Lỗi Cấu Hình Proxy', parseErr.message);
          client.emit('error', parseErr);
        }
      };
    }

    try {
      this.bot = mineflayer.createBot(options);
      this.bot.setMaxListeners(0);

      if (this.bot._client) {
        this.bot._client.setMaxListeners(0);
        this.bot._client.on('error', (err) => {
          this.addErrorLog('Socket Error', err.message || err.code || 'Lỗi kết nối TCP');
        });
      }
    } catch (err) {
      this.addErrorLog('Khởi Tạo Lỗi', err.message);
      this.handleReconnect('Lỗi khởi tạo client');
      return;
    }

    this.bot.on('spawn', () => {
      // KẾT NỐI THÀNH CÔNG -> RESET TOÀN BỘ BỘ ĐẾM RECONNECT 3 TẦNG
      this.statusType = 'on';
      this.statusText = 'ONLINE';
      this.reconnectStage = 1;
      this.stage1Attempts = 0;
      this.stage2Attempts = 0;
      this.disconnectStartTime = null;
      this.nextActionTimestamp = 0;
      this.addChatLog('Đã vào server ổn định!');

      if (this.isFirstSpawn) {
        this.isFirstSpawn = false;

        this.timers.login1 = setTimeout(() => {
          if (this.bot && this.bot._client && !this.isManualStopped) {
            this.enqueueChat(`/l ${this.password}`, true);
          }
        }, 3000);

        this.timers.login2 = setTimeout(() => {
          if (this.bot && this.bot.entity && this.bot._client && !this.isManualStopped) {
            this.executeActiveFeaturesOnSpawn();
            this.scheduleNextAction();
            this.scheduleRandomRotation();
          }
        }, 6500);

        // Dọn dẹp Entity xung quanh mỗi 12s để giữ RAM thấp
        this.timers.ramGc = setInterval(() => {
          if (this.bot && this.bot.entities) {
            const myPos = this.bot.entity ? this.bot.entity.position : null;
            Object.keys(this.bot.entities).forEach(id => {
              const ent = this.bot.entities[id];
              if (!ent || !myPos || (ent.position && ent.position.distanceTo(myPos) > 8) || ent.id !== this.bot.entity?.id) {
                delete this.bot.entities[id];
              }
            });
          }
          if (global.gc) { try { global.gc(); } catch (e) {} }
        }, 12000);

        this.timers.ping = setInterval(() => {
          if (this.bot && this.bot.player) {
            this.currentPing = this.bot.player.ping || 0;
          }
        }, 8000);

        this.timers.posCheck = setInterval(() => {
          if (this.bot && this.bot.entity && this.bot.entity.position) {
            const pos = this.bot.entity.position;
            this.currentCoords = `X:${pos.x.toFixed(0)} Y:${pos.y.toFixed(0)} Z:${pos.z.toFixed(0)}`;
          }
        }, 5000);

        // Watchdog phát hiện kẹt packet thế giới > 35s
        this.timers.watchdog = setInterval(() => {
          if (!this.bot || this.isManualStopped) return;
          if (Date.now() - this.lastActionTime > 20000) this.scheduleNextAction();

          if (this.bot.time) {
            if (this.bot.time.age === this.lastTimeAge) {
              if (Date.now() - this.lastTimeAgeUpdate > 35000) {
                this.addErrorLog('Watchdog', 'Phát hiện kẹt packet > 35s. Chủ động ngắt kết nối...');
                this.handleReconnect('Kẹt packet');
              }
            } else {
              this.lastTimeAge = this.bot.time.age;
              this.lastTimeAgeUpdate = Date.now();
            }
          }
        }, 10000);
      }
    });

    this.bot.on('death', () => {
      this.addChatLog('Bot tử vong! Đang hồi sinh...');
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
      }, 3500);
    });

    this.bot.on('message', (message) => {
      try {
        const text = message.toString().trim();
        if (!text) return;
        const lowerText = text.toLowerCase();

        if (lowerText.includes(this.username.toLowerCase())) {
          this.addMentionLog(text);
        }
        if (text.includes('█') || lowerText.includes('hồi chiêu') || lowerText.includes('cooldown')) return;
        this.addChatLog(text);
      } catch (e) {}
    });

    this.bot.on('kicked', (reason) => {
      const reasonStr = typeof reason === 'string' ? reason : JSON.stringify(reason);
      this.addErrorLog('Bị Kick', reasonStr);
      this.handleReconnect(reasonStr);
    });

    this.bot.on('end', (reason) => {
      this.addErrorLog('Ngắt Kết Nối', `Lý do: ${reason || 'Socket đóng'}`);
      this.handleReconnect(reason);
    });

    this.bot.on('error', (err) => {
      this.addErrorLog('Client Error', err.message || String(err));
    });
  }

  // ==========================================================================
  // CƠ CHẾ RECONNECT 3 TẦNG CHỐNG KẸT PACKET 45S & NGỦ ĐÔNG 2 PHÚT
  // ==========================================================================
  handleReconnect(reason = '') {
    if (this.isManualStopped) return;
    if (this.timers.reconnect || this.timers.sleep2Min) return;

    this.cleanupSocketOnly();

    if (!this.disconnectStartTime) {
      this.disconnectStartTime = Date.now();
    }

    const elapsedSinceDisconnect = Date.now() - this.disconnectStartTime;
    const reasonLower = String(reason).toLowerCase();
    const isSessionStuck = reasonLower.includes('đã có người') ||
                           reasonLower.includes('already') ||
                           reasonLower.includes('lưu dữ liệu') ||
                           reasonLower.includes('packet') ||
                           reasonLower.includes('time out');

    // TẦNG 3 (PHƯƠNG ÁN CỦA BẠN): Cứ mỗi 2 phút không thể kết nối -> Tắt bot 2p, sau 2p bật lại (giữ nguyên setting)
    if (elapsedSinceDisconnect >= 120000 || (this.reconnectStage === 2 && this.stage2Attempts >= 2)) {
      this.reconnectStage = 3;
      this.statusType = 'sleep';
      this.statusText = 'TẦNG 3: TẮT BOT NGHỈ 2 PHÚT';
      this.nextActionTimestamp = Date.now() + 120000;
      this.addErrorLog('Reconnect Tầng 3', 'Không vào được sau 2p. Tắt hoàn toàn bot nghỉ 2 phút (giữ nguyên setting)...');

      this.timers.sleep2Min = setTimeout(() => {
        this.timers.sleep2Min = null;
        if (this.isManualStopped) return;

        // Hết 2 phút nghỉ -> Bật lại bot thử kết nối trong cửa sổ 2 phút tiếp theo
        this.disconnectStartTime = Date.now();
        this.stage1Attempts = 0;
        this.stage2Attempts = 0;
        this.reconnectStage = 1;
        this.addErrorLog('Reconnect Tầng 3', 'Hết 2 phút nghỉ. Đang bật lại bot để kết nối server...');
        this.connect();
      }, 120000);
      return;
    }

    // TẦNG 2 (VƯỢT KẸT PACKET 45S): Chờ 48 giây để server tự timeout session cũ
    if (isSessionStuck || this.stage1Attempts >= 3) {
      this.reconnectStage = 2;
      this.stage2Attempts++;
      const waitMs = 48000;
      this.statusType = 'off';
      this.statusText = `TẦNG 2: CHỜ XẢ KẸT PACKET (${Math.round(waitMs / 1000)}s)`;
      this.nextActionTimestamp = Date.now() + waitMs;
      this.addErrorLog('Reconnect Tầng 2', `Nghi kẹt session/packet. Chờ 48s vượt ngưỡng timeout server (Lần ${this.stage2Attempts})...`);

      this.timers.reconnect = setTimeout(() => {
        this.timers.reconnect = null;
        this.connect();
      }, waitMs);
      return;
    }

    // TẦNG 1 (KẾT NỐI LẠI NHANH): Chờ 6s - 12s
    this.reconnectStage = 1;
    this.stage1Attempts++;
    const waitMs = 6000 + (this.stage1Attempts * 2000) + Math.floor(Math.random() * 1500);
    this.statusType = 'off';
    this.statusText = `TẦNG 1: THỬ LẠI (${Math.round(waitMs / 1000)}s)`;
    this.nextActionTimestamp = Date.now() + waitMs;
    this.addErrorLog('Reconnect Tầng 1', `Ngắt socket sạch, thử vào lại sau ${Math.round(waitMs / 1000)}s (Lần ${this.stage1Attempts}/3)...`);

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
      username: this.username,
      password: this.password,
      host: this.host,
      port: this.port,
      proxy: this.proxy,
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

// Khởi tạo Bot đầu tiên từ biến môi trường Render
function initDefaultBot() {
  const hostRaw = process.env.BOT_HOST || 'mc.example.com';
  let h = hostRaw;
  let p = parseInt(process.env.BOT_PORT) || 25565;
  if (hostRaw.includes(':')) {
    const parts = hostRaw.split(':');
    h = parts[0];
    p = parseInt(parts[1]) || 25565;
  }

  const firstBot = new BotInstance(botIdCounter++, {
    username: process.env.BOT_USERNAME || 'Kiru Đẹp Trai',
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
// REST API CHO GIAO DIỆN DESKTOP ĐA CỬA SỔ
// ============================================================================
app.get('/api/ping', (req, res) => res.send('PONG_OK'));

app.get('/api/state', (req, res) => {
  const uptimeMin = Math.floor((Date.now() - systemStartTime) / 60000);
  const ramMb = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(1);
  const bots = Array.from(botsMap.values()).map(b => b.toJSON());
  res.json({ uptimeMin, ramMb, bots });
});

app.post('/api/bots/create', (req, res) => {
  const { username, password, host, proxy } = req.body;
  let cleanHost = (host || 'mc.example.com').trim();
  let cleanPort = 25565;
  if (cleanHost.includes(':')) {
    const parts = cleanHost.split(':');
    cleanHost = parts[0];
    cleanPort = parseInt(parts[1]) || 25565;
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
  res.json({ ok: true, bot: newBot.toJSON() });
});

app.delete('/api/bots/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const instance = botsMap.get(id);
  if (instance) {
    instance.fullStop('ĐÃ XÓA');
    botsMap.delete(id);
  }
  res.json({ ok: true });
});

app.post('/api/bots/:id/config', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (!instance) return res.status(404).json({ error: 'Không tìm thấy bot' });

  const { username, password, host, proxy } = req.body;
  if (username && username.trim()) instance.username = username.trim();
  if (password && password.trim()) instance.password = password.trim();
  if (proxy !== undefined) instance.proxy = proxy.trim();

  if (host && host.trim()) {
    const cleanHost = host.trim();
    if (cleanHost.includes(':')) {
      const parts = cleanHost.split(':');
      instance.host = parts[0];
      instance.port = parseInt(parts[1]) || 25565;
    } else {
      instance.host = cleanHost;
      instance.port = 25565;
    }
  }

  instance.addErrorLog('CẤU HÌNH', `Đã lưu cấu hình mới [${instance.username}] (Proxy: ${instance.proxy || 'Trực tiếp'}).`);
  instance.isManualStopped = false;
  instance.reconnectStage = 1;
  instance.stage1Attempts = 0;
  instance.stage2Attempts = 0;
  instance.disconnectStartTime = null;
  instance.connect();
  res.json({ ok: true });
});

app.post('/api/bots/:id/toggle/:feature', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  const feat = req.params.feature;
  if (!instance || !instance.toggles.hasOwnProperty(feat)) return res.status(404).json({ error: 'Invalid' });

  instance.toggles[feat] = !instance.toggles[feat];
  const stateVal = instance.toggles[feat];
  instance.addChatLog(`[CÀI ĐẶT] ${feat.toUpperCase()} ➔ ${stateVal ? 'BẬT' : 'TẮT'}`);

  if (instance.bot && instance.bot.entity && instance.bot._client?.state === 'play' && !instance.isManualStopped) {
    if (feat === 'thien') instance.enqueueChat('/thien', true);
    if (feat === 'skill1' && stateVal) instance.enqueueChat('/kinang_1', true);
    if (feat === 'skill2' && stateVal) instance.enqueueChat('/kinang_2', true);
    if (feat === 'skill3' && stateVal) instance.enqueueChat('/kinang_3', true);
    if (feat === 'fightSkill1' && stateVal) instance.enqueueChat('/fightingskill_1', true);
    if (feat === 'fightSkill2' && stateVal) instance.enqueueChat('/fightingskill_2', true);
    if (feat === 'fightSkill3' && stateVal) instance.enqueueChat('/fightingskill_3', true);

    instance.restartLoops();
  }
  res.json({ ok: true, state: stateVal });
});

app.post('/api/bots/:id/command', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const { command } = req.body;
  if (command && !instance.isManualStopped) {
    instance.enqueueChat(command, false);
  }
  res.json({ ok: true });
});

app.post('/api/bots/:id/hotbar', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const { duration, slots } = req.body;
  if (duration && parseInt(duration) >= 1) instance.hotbarHoldDurationSec = parseInt(duration);
  if (Array.isArray(slots) && slots.length === 9) {
    instance.hotbarEnabled = slots.map(Boolean);
  }
  instance.addChatLog(`[HOTBAR] Cập nhật luân chuyển ô (${instance.hotbarHoldDurationSec}s)`);
  instance.restartLoops();
  res.json({ ok: true });
});

app.post('/api/bots/:id/click-speed', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  const left = parseFloat(req.body.leftSpeed);
  const right = parseFloat(req.body.rightSpeed);
  if (!isNaN(left) && left >= 0.1) instance.attackLeftIntervalMs = Math.round(left * 1000);
  if (!isNaN(right) && right >= 0.1) instance.attackRightIntervalMs = Math.round(right * 1000);
  instance.restartLoops();
  res.json({ ok: true });
});

app.post('/api/bots/:id/power', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (!instance) return res.status(404).json({ error: 'Not found' });
  if (instance.isManualStopped) {
    instance.isManualStopped = false;
    instance.reconnectStage = 1;
    instance.stage1Attempts = 0;
    instance.stage2Attempts = 0;
    instance.disconnectStartTime = null;
    instance.addErrorLog('THỦ CÔNG', 'Đã BẬT lại Bot từ bảng điều khiển.');
    instance.connect();
  } else {
    instance.addErrorLog('THỦ CÔNG', 'Đã TẮT Bot từ bảng điều khiển.');
    instance.fullStop('ĐÃ TẮT THỦ CÔNG');
  }
  res.json({ ok: true });
});

app.post('/api/bots/:id/clear-logs', (req, res) => {
  const instance = botsMap.get(parseInt(req.params.id));
  if (instance) {
    if (req.body.type === 'error') instance.errorLogs.length = 0;
    if (req.body.type === 'mention') instance.mentionLogs.length = 0;
  }
  res.json({ ok: true });
});

app.post('/api/hard-restart', (req, res) => {
  res.json({ ok: true });
  setTimeout(() => process.exit(1), 500);
});

// ============================================================================
// GIAO DIỆN DESKTOP ĐA CỬA SỔ / ĐA TAB ĐỘC LẬP
// ============================================================================
app.get('/', (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Kiru Multi-Bot Desktop OS</title>
  <link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800&family=Plus+Jakarta+Sans:wght@400;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-dark: #030712;
      --win-bg: rgba(13, 19, 36, 0.94);
      --win-header: rgba(30, 41, 59, 0.95);
      --cyan: #38bdf8;
      --pink: #f43f5e;
      --purple: #c084fc;
      --green: #4ade80;
      --yellow: #fbbf24;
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

    /* TOP BAR */
    .top-bar {
      height: 46px;
      background: rgba(15, 23, 42, 0.92);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      z-index: 9999;
      backdrop-filter: blur(10px);
    }
    .brand {
      font-family: 'Orbitron', sans-serif;
      font-weight: 800;
      font-size: 1.1rem;
      background: linear-gradient(90deg, #38bdf8, #f43f5e, #c084fc);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .sys-stats { display: flex; gap: 12px; align-items: center; font-size: 0.8rem; color: #94a3b8; }
    .sys-pill { background: rgba(0,0,0,0.45); padding: 4px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.1); }
    .btn-add-bot {
      background: linear-gradient(135deg, #0284c7, #2563eb);
      color: #fff; border: 1px solid #38bdf8; padding: 6px 14px;
      border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 0.82rem;
      box-shadow: 0 0 12px rgba(56, 189, 248, 0.4);
    }
    .btn-add-bot:hover { filter: brightness(1.15); }

    /* DESKTOP AREA */
    #desktop {
      flex: 1;
      position: relative;
      overflow: hidden;
      background-image: radial-gradient(rgba(56, 189, 248, 0.08) 1px, transparent 1px);
      background-size: 28px 28px;
    }

    /* DRAGGABLE WINDOW */
    .bot-window {
      position: absolute;
      width: 680px;
      max-width: 96vw;
      height: 560px;
      max-height: calc(100vh - 105px);
      background: var(--win-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: 0 18px 45px rgba(0, 0, 0, 0.75), 0 0 20px rgba(56, 189, 248, 0.15);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transition: box-shadow 0.15s;
    }
    .bot-window.active-win {
      border-color: #38bdf8;
      box-shadow: 0 22px 55px rgba(0, 0, 0, 0.85), 0 0 25px rgba(56, 189, 248, 0.35);
    }
    .bot-window.maximized {
      top: 4px !important; left: 4px !important;
      width: calc(100vw - 8px) !important;
      height: calc(100vh - 96px) !important;
    }
    .bot-window.minimized { display: none !important; }

    .win-titlebar {
      height: 38px;
      background: var(--win-header);
      border-bottom: 1px solid rgba(255,255,255,0.1);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 12px;
      cursor: grab;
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
    .win-btn:hover { background: rgba(56, 189, 248, 0.3); }
    .win-btn.close:hover { background: #dc2626; color: #fff; }

    /* WINDOW TABS */
    .win-tabs {
      display: flex;
      background: rgba(2, 6, 23, 0.7);
      border-bottom: 1px solid rgba(255,255,255,0.08);
      padding: 0 8px;
    }
    .tab-btn {
      padding: 8px 14px; font-size: 0.78rem; font-weight: 700; color: #94a3b8;
      background: transparent; border: none; border-bottom: 2px solid transparent;
      cursor: pointer;
    }
    .tab-btn.active { color: #38bdf8; border-bottom-color: #38bdf8; background: rgba(56, 189, 248, 0.08); }

    .win-body {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
      font-size: 0.82rem;
    }
    .tab-pane { display: none; }
    .tab-pane.active { display: block; }

    /* CONTROLS & CARDS INSIDE WINDOW */
    .telemetry-grid {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 10px;
    }
    .tele-box {
      background: rgba(0,0,0,0.45); border: 1px solid rgba(255,255,255,0.08);
      padding: 6px 10px; border-radius: 8px;
    }
    .tele-lbl { font-size: 0.65rem; color: #94a3b8; text-transform: uppercase; font-weight: 700; }
    .tele-val { font-size: 0.8rem; font-weight: 700; color: #f8fafc; margin-top: 2px; word-break: break-all; }

    .section-box {
      background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(255,255,255,0.08);
      border-radius: 10px; padding: 10px; margin-bottom: 10px;
    }
    .section-title { font-size: 0.76rem; font-weight: 800; color: var(--cyan); margin-bottom: 8px; text-transform: uppercase; }

    .btn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 6px; }
    .act-btn {
      padding: 8px 10px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.15);
      font-weight: 700; font-size: 0.76rem; cursor: pointer; color: #fff; text-align: center;
      transition: transform 0.1s;
    }
    .act-btn:active { transform: scale(0.97); }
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
    input:focus { border-color: var(--cyan); }
    label { display: block; font-size: 0.72rem; color: #94a3b8; margin-bottom: 3px; font-weight: 600; }

    .hotbar-row { display: grid; grid-template-columns: repeat(9, 1fr); gap: 4px; margin: 6px 0 8px; }
    .hb-cell {
      background: rgba(0,0,0,0.55); border: 1px solid rgba(255,255,255,0.12);
      border-radius: 6px; padding: 5px 2px; text-align: center; font-size: 0.7rem;
    }

    .log-box {
      background: rgba(0,0,0,0.75); border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 8px; padding: 8px; height: 210px; overflow-y: auto;
      font-family: monospace; font-size: 0.76rem; color: #38bdf8;
    }
    .log-box.err { color: #f87171; border-color: rgba(244, 63, 94, 0.3); height: 150px; }

    /* TASKBAR BOTTOM */
    .taskbar {
      height: 44px;
      background: rgba(10, 15, 28, 0.96);
      border-top: 1px solid var(--border);
      display: flex;
      align-items: center;
      padding: 0 10px;
      gap: 8px;
      overflow-x: auto;
      z-index: 9999;
    }
    .task-item {
      display: flex; align-items: center; gap: 6px;
      padding: 5px 12px; border-radius: 7px;
      background: rgba(30, 41, 59, 0.75); border: 1px solid rgba(255,255,255,0.12);
      color: #e2e8f0; font-size: 0.78rem; font-weight: 700; cursor: pointer;
      white-space: nowrap;
    }
    .task-item.active { background: rgba(56, 189, 248, 0.22); border-color: #38bdf8; color: #fff; }

    /* MODAL CREATE BOT */
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(0,0,0,0.75);
      display: none; align-items: center; justify-content: center; z-index: 10000;
    }
    .modal-card {
      width: 420px; max-width: 92vw; background: #0f172a;
      border: 1px solid #38bdf8; border-radius: 12px; padding: 18px;
      box-shadow: 0 0 30px rgba(56, 189, 248, 0.35);
    }
  </style>
</head>
<body>

  <!-- TOP SYSTEM BAR -->
  <div class="top-bar">
    <div class="brand">KIRU MULTI-BOT OS</div>
    <div class="sys-stats">
      <div class="sys-pill">Uptime: <b id="sys-uptime" style="color:#38bdf8;">0p</b></div>
      <div class="sys-pill">RAM: <b id="sys-ram" style="color:#4ade80;">0 MB</b></div>
      <button class="btn-add-bot" onclick="openCreateModal()">+ Tạo Bot Mới</button>
      <button class="act-btn btn-danger" style="padding:6px 10px;" onclick="hardRestart()">Reset App</button>
    </div>
  </div>

  <!-- DESKTOP WORKSPACE -->
  <div id="desktop"></div>

  <!-- BOTTOM TASKBAR -->
  <div class="taskbar" id="taskbar"></div>

  <!-- MODAL TẠO BOT MỚI -->
  <div class="modal-backdrop" id="create-modal">
    <div class="modal-card">
      <h3 style="margin:0 0 12px; color:#38bdf8; font-size:1rem;">+ Thêm Tài Khoản Bot Mới</h3>
      <div class="form-2col">
        <div><label>Tên Nhân Vật:</label><input type="text" id="new-user" placeholder="VD: Kiru_Clone1"></div>
        <div><label>Mật Khẩu (/l):</label><input type="password" id="new-pass" placeholder="Mật khẩu server"></div>
      </div>
      <div style="margin-bottom:8px;">
        <label>IP Server (Host:Port):</label>
        <input type="text" id="new-host" placeholder="VD: vangioinetwork.xyz">
      </div>
      <div style="margin-bottom:14px;">
        <label>SOCKS5 Proxy riêng (Chống trùng IP):</label>
        <input type="text" id="new-proxy" placeholder="ip:port hoặc user:pass@ip:port (Bỏ trống = IP Render)">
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
    const windowStates = {}; // Lưu vị trí x, y, tab đang mở, trạng thái thu nhỏ/phóng to

    function openCreateModal() { document.getElementById('create-modal').style.display = 'flex'; }
    function closeCreateModal() { document.getElementById('create-modal').style.display = 'none'; }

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
      if (data.ok && data.bot) {
        activeWinId = data.bot.id;
      }
      fetchState();
    }

    async function deleteBot(id) {
      if (!confirm('Xóa hẳn cửa sổ Bot này và ngắt kết nối?')) return;
      await fetch('/api/bots/' + id, { method: 'DELETE' });
      const el = document.getElementById('win-' + id);
      if (el) el.remove();
      delete windowStates[id];
      fetchState();
    }

    async function toggleFeature(id, feat) {
      await fetch('/api/bots/' + id + '/toggle/' + feat, { method: 'POST' });
      fetchState();
    }

    async function togglePower(id) {
      await fetch('/api/bots/' + id + '/power', { method: 'POST' });
      fetchState();
    }

    async function sendChat(id) {
      const input = document.getElementById('cmd-input-' + id);
      const cmd = input.value.trim();
      if (!cmd) return;
      input.value = '';
      await fetch('/api/bots/' + id + '/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      fetchState();
    }

    async function quickCmd(id, cmd) {
      await fetch('/api/bots/' + id + '/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: cmd })
      });
      fetchState();
    }

    async function saveConfig(id) {
      const username = document.getElementById('cfg-user-' + id).value;
      const password = document.getElementById('cfg-pass-' + id).value;
      const host = document.getElementById('cfg-host-' + id).value;
      const proxy = document.getElementById('cfg-proxy-' + id).value;
      await fetch('/api/bots/' + id + '/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, host, proxy })
      });
      fetchState();
    }

    async function saveHotbar(id) {
      const duration = document.getElementById('hb-dur-' + id).value;
      const slots = [];
      for (let i = 0; i < 9; i++) {
        slots.push(document.getElementById('hb-' + id + '-' + i).checked);
      }
      await fetch('/api/bots/' + id + '/hotbar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ duration, slots })
      });
      fetchState();
    }

    async function saveClickSpeed(id) {
      const leftSpeed = document.getElementById('spd-l-' + id).value;
      const rightSpeed = document.getElementById('spd-r-' + id).value;
      await fetch('/api/bots/' + id + '/click-speed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ leftSpeed, rightSpeed })
      });
      fetchState();
    }

    async function clearLogs(id, type) {
      await fetch('/api/bots/' + id + '/clear-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type })
      });
      fetchState();
    }

    async function hardRestart() {
      if (!confirm('Khởi động lại toàn bộ ứng dụng Render?')) return;
      await fetch('/api/hard-restart', { method: 'POST' });
    }

    // QUẢN LÝ CỬA SỔ DESKTOP (FOCUS, KÉO THẢ, THU NHỎ, PHÓNG TO, CHUYỂN TAB)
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

    let latestBotsData = [];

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
      windowStates[b.id] = {
        left: 24 + offset,
        top: 18 + offset,
        tab: 'control',
        minimized: false,
        maximized: false
      };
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
          <button class="tab-btn" data-tab="logs" onclick="switchTab(\${b.id}, 'logs')">Chat & Nhật Ký Lỗi</button>
          <button class="tab-btn" data-tab="config" onclick="switchTab(\${b.id}, 'config')">Cấu Hình & Proxy IP</button>
        </div>
        <div class="win-body">
          <!-- TAB 1: ĐIỀU KHIỂN & SKILL -->
          <div class="tab-pane active" data-pane="control">
            <div class="telemetry-grid">
              <div class="tele-box"><div class="tele-lbl">Server</div><div class="tele-val" id="tele-srv-\${b.id}"></div></div>
              <div class="tele-box"><div class="tele-lbl">Proxy IP</div><div class="tele-val" style="color:#fbbf24;" id="tele-prx-\${b.id}"></div></div>
              <div class="tele-box"><div class="tele-lbl">Ping / Tọa Độ</div><div class="tele-val" style="color:#38bdf8;" id="tele-pos-\${b.id}"></div></div>
            </div>

            <div class="input-row">
              <input type="text" id="cmd-input-\${b.id}" placeholder="Gửi lệnh hoặc chat vào server..." onkeydown="if(event.key==='Enter') sendChat(\${b.id})">
              <button class="act-btn btn-primary" onclick="sendChat(\${b.id})">Gửi</button>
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
              <div class="section-title">Kỹ Năng Cơ Bản (Lặp 10s)</div>
              <div class="btn-grid">
                <button class="act-btn" id="btn-sk1-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill1')"></button>
                <button class="act-btn" id="btn-sk2-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill2')"></button>
                <button class="act-btn" id="btn-sk3-\${b.id}" onclick="toggleFeature(\${b.id}, 'skill3')"></button>
              </div>
            </div>

            <div class="section-box">
              <div class="section-title">Fighting Skill Tự Động (/fightingskill_1..3 — Lặp 10s)</div>
              <div class="btn-grid">
                <button class="act-btn" id="btn-fsk1-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill1')"></button>
                <button class="act-btn" id="btn-fsk2-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill2')"></button>
                <button class="act-btn" id="btn-fsk3-\${b.id}" onclick="toggleFeature(\${b.id}, 'fightSkill3')"></button>
              </div>
            </div>
          </div>

          <!-- TAB 2: Ô CÔNG CỤ & CLICK -->
          <div class="tab-pane" data-pane="hotbar">
            <div class="section-box">
              <div class="section-title">Đánh Liên Tục (Click Mouse)</div>
              <div class="btn-grid" style="margin-bottom:8px;">
                <button class="act-btn" id="btn-al-\${b.id}" onclick="toggleFeature(\${b.id}, 'attackLeft')"></button>
                <button class="act-btn" id="btn-ar-\${b.id}" onclick="toggleFeature(\${b.id}, 'attackRight')"></button>
              </div>
              <div class="form-2col">
                <div><label>Tốc độ Trái (giây):</label><input type="number" step="0.1" min="0.1" id="spd-l-\${b.id}" value="\${(b.attackLeftIntervalMs/1000).toFixed(1)}"></div>
                <div><label>Tốc độ Phải (giây):</label><input type="number" step="0.1" min="0.1" id="spd-r-\${b.id}" value="\${(b.attackRightIntervalMs/1000).toFixed(1)}"></div>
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

          <!-- TAB 3: CHAT & LOGS -->
          <div class="tab-pane" data-pane="logs">
            <div class="section-title">Chat Server (Realtime)</div>
            <div class="log-box" id="chat-log-\${b.id}"></div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin:10px 0 6px;">
              <div class="section-title" style="margin:0; color:#f87171;">Nhật Ký Lỗi & Reconnect 3 Tầng</div>
              <button class="act-btn btn-off" style="padding:3px 8px; font-size:0.7rem;" onclick="clearLogs(\${b.id}, 'error')">Xóa Lỗi</button>
            </div>
            <div class="log-box err" id="err-log-\${b.id}"></div>
          </div>

          <!-- TAB 4: CẤU HÌNH & PROXY IP -->
          <div class="tab-pane" data-pane="config">
            <div class="section-box">
              <div class="section-title">Tài Khoản, Server & SOCKS5 Proxy Riêng</div>
              <div class="form-2col">
                <div><label>Tên Nhân Vật:</label><input type="text" id="cfg-user-\${b.id}" value="\${b.username}"></div>
                <div><label>Mật Khẩu (/l):</label><input type="password" id="cfg-pass-\${b.id}" value="\${b.password}"></div>
              </div>
              <div style="margin-bottom:8px;">
                <label>IP Server (Host:Port):</label>
                <input type="text" id="cfg-host-\${b.id}" value="\${b.host}\${b.port !== 25565 ? ':' + b.port : ''}">
              </div>
              <div style="margin-bottom:10px;">
                <label>SOCKS5 Proxy IP (Tránh trùng IP khi chạy nhiều bot):</label>
                <input type="text" id="cfg-proxy-\${b.id}" value="\${b.proxy}" placeholder="ip:port hoặc user:pass@ip:port">
              </div>
              <button class="act-btn btn-primary" style="width:100%;" onclick="saveConfig(\${b.id})">Lưu Cấu Hình & Kết Nối Lại</button>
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
      document.getElementById('tele-prx-' + b.id).textContent = b.proxy || 'Trực tiếp (Render IP)';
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

      document.getElementById('err-log-' + b.id).innerHTML = b.errorLogs.length
        ? b.errorLogs.map(e => \`<div>[\${e.time}] <b>[\${e.type}]</b>: \${e.details}</div>\`).join('')
        : '<span style="color:#4ade80;">Hoạt động ổn định, không có lỗi!</span>';
    }

    async function fetchState() {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        document.getElementById('sys-uptime').textContent = data.uptimeMin + ' phút';
        document.getElementById('sys-ram').textContent = data.ramMb + ' MB';

        latestBotsData = data.bots;
        data.bots.forEach(b => updateWindowData(b));
        renderTaskbarOnly();
      } catch (e) {}
    }

    fetchState();
    setInterval(fetchState, 2500);
  </script>
</body>
</html>
  `);
});

app.listen(port, () => console.log(`[HTTP SERVER] Kiru Multi-Bot OS running on port ${port}`));

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', String(reason));
});
