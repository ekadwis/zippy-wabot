/**
 * ZIPPY STORE - WhatsApp Notif Bot
 * --------------------------------
 * Bot ini login pakai NOMOR BISNIS (scan QR).
 * Fungsinya: pantau grup-grup tertentu, kalau ada keyword (mis. "wtb netflix")
 * dia kirim notif ke grup "Notif BOT". Semua perintah dijalankan dari NOMOR PRIBADI
 * di dalam grup "Notif BOT".
 */

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
} = require("@whiskeysockets/baileys");
const qrcode = require("qrcode-terminal");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const https = require("https");

// Anti-crash & clean shutdown: flush data sebelum keluar agar PM2 restart bersih
process.on("uncaughtException", (e) => {
  console.error("⚠️ uncaughtException:", e);
  flushDataSync();
  process.exit(1);
});
process.on("unhandledRejection", (e) => {
  console.log("⚠️ unhandledRejection:", e?.message || e);
});
process.on("SIGINT", () => {
  flushDataSync();
  process.exit(0);
});
process.on("SIGTERM", () => {
  flushDataSync();
  process.exit(0);
});

// ---------- File paths ----------
const SETTINGS_PATH = path.join(__dirname, "settings.json");
const DATA_PATH = path.join(__dirname, "data.json");
const AUTH_DIR = path.join(__dirname, "sesi_baru");

// ---------- GitHub Gist Sync ----------
const GIST_ID = process.env.GIST_ID || "";
const GIST_TOKEN = process.env.GIST_TOKEN || "";
const GIST_ENABLED = !!(GIST_ID && GIST_TOKEN);

// tracking status sync
let lastGistSync = null;   // timestamp sync terakhir berhasil
let gistSyncTimer = null;  // debounce timer
let gistSyncPending = false;

// Helper: raw HTTPS request (tidak perlu axios)
function httpsRequest(options, body = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(raw) });
        } catch {
          resolve({ status: res.statusCode, body: raw });
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

// Ambil data.json dan settings.json dari Gist
async function loadFromGist() {
  if (!GIST_ENABLED) return null;
  try {
    console.log("[GIST] Mengambil data dari GitHub Gist...");
    const res = await httpsRequest({
      hostname: "api.github.com",
      path: `/gists/${GIST_ID}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${GIST_TOKEN}`,
        "User-Agent": "zippy-wabot",
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (res.status !== 200) {
      console.log(`[GIST] Gagal fetch (HTTP ${res.status}). Pakai data lokal.`);
      return null;
    }
    const files = res.body.files || {};
    let loadedData = null, loadedSettings = null;

    if (files["data.json"]?.content) {
      try {
        loadedData = JSON.parse(files["data.json"].content);
        console.log("[GIST] ✅ data.json berhasil dimuat dari Gist.");
      } catch { console.log("[GIST] ⚠️ data.json di Gist tidak valid JSON."); }
    }
    if (files["settings.json"]?.content) {
      try {
        loadedSettings = JSON.parse(files["settings.json"].content);
        console.log("[GIST] ✅ settings.json berhasil dimuat dari Gist.");
      } catch { console.log("[GIST] ⚠️ settings.json di Gist tidak valid JSON."); }
    }
    return { loadedData, loadedSettings };
  } catch (e) {
    console.log("[GIST] Error saat fetch:", e.message, "— pakai data lokal.");
    return null;
  }
}

// Push data.json + settings.json ke Gist (dipanggil dengan debounce)
async function pushToGist() {
  if (!GIST_ENABLED) return;
  gistSyncPending = false;
  try {
    const body = JSON.stringify({
      files: {
        "data.json": { content: JSON.stringify(data, null, 2) },
        "settings.json": { content: JSON.stringify(settings, null, 2) },
      },
    });
    const res = await httpsRequest(
      {
        hostname: "api.github.com",
        path: `/gists/${GIST_ID}`,
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${GIST_TOKEN}`,
          "User-Agent": "zippy-wabot",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      body
    );
    if (res.status === 200) {
      lastGistSync = new Date();
      console.log(`[GIST] ✅ Sync berhasil — ${lastGistSync.toLocaleTimeString("id-ID")}`);
    } else {
      console.log(`[GIST] ⚠️ Sync gagal HTTP ${res.status}`);
    }
  } catch (e) {
    console.log("[GIST] ⚠️ Error saat push:", e.message);
  }
}

// Jadwalkan sync dengan debounce 30 detik (anti-spam API)
function scheduleGistSync() {
  if (!GIST_ENABLED) return;
  if (gistSyncTimer) clearTimeout(gistSyncTimer);
  gistSyncPending = true;
  gistSyncTimer = setTimeout(() => pushToGist(), 30_000);
}

// ---------- Load settings & data ----------
const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));

let data = {
  hubJid: null, // JID grup "Notif BOT"
  ownerJid: null, // JID asli owner (di-bind saat .sethere), tahan format @lid
  scanMode: true, // lapor grup baru yang belum dipantau
  seen: {}, // grup yang sudah pernah dilaporkan (biar gak spam)
  monitored: {}, // { groupJid: { prefix, name, counter } }
  pending: {}, // { kode: { jid, name, number, message, time } }
  // ---- broadcast perorangan (sekali jalan) ----
  bcNumbers: [], // daftar nomor tujuan (sekali pakai)
  bcText: "", // isi pesan / caption
  bcImage: null, // path lokal atau URL gambar
  bcDelayMin: 40, // jeda min antar pesan (detik)
  bcDelayMax: 100, // jeda max antar pesan (detik)
  schedules: [], // jadwal broadcast: [{id, runAt, numbers, text, image, delayMin, delayMax}]
  scheduleSeq: 0, // counter id jadwal
  // ---- routine group broadcast (promosi rutin harian ke grup) ----
  routineTargets: [], // daftar grup target promosi: [{ jid, name }]
  routines: [], // jadwal routine harian: [{ id, time, text, image, enabled, lastRunDate }]
  routineSeq: 0, // counter id routine
  routineDelayMin: 60, // jeda min antar grup (detik)
  routineDelayMax: 180, // jeda max antar grup (detik)
  reminderEnabled: true, // pengingat otomatis lead pending > 30 menit
  lastReminderTs: 0, // timestamp reminder terakhir
  lastDailySummaryDate: null, // tanggal rekap harian terakhir ("YYYY-MM-DD")
  sleepEnabled: true, // jam istirahat / sleep mode (stop pantau & broadcast sementara)
  sleepStart: "23:00", // jam mulai sleep (WIB)
  sleepEnd: "06:00", // jam selesai sleep (WIB)
  autoDoneMinutes: 90, // otomatis hapus/done pending jika tidak direspon > 90 menit
  stats: { log: [], daily: {} }, // log notif + agregat harian
};

// state broadcast & routine (tidak disimpan)
let bcRunning = false;
let bcStop = false;
let rtnRunning = false;
let rtnStop = false;
let sockRef = null; // referensi socket aktif untuk scheduler
let schedulerStarted = false;
let gistLoadedOnBoot = false;
let cachedWaVersion = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let isStarting = false;
let saveDataTimer = null;
let saveDataDirty = false;

if (fs.existsSync(DATA_PATH)) {
  try {
    data = { ...data, ...JSON.parse(fs.readFileSync(DATA_PATH, "utf8")) };
  } catch (e) {
    console.log("data.json rusak, pakai default.");
  }
}

function flushDataSync() {
  if (saveDataTimer) {
    clearTimeout(saveDataTimer);
    saveDataTimer = null;
  }
  if (!saveDataDirty) return;
  try {
    fs.writeFileSync(DATA_PATH, JSON.stringify(data));
    saveDataDirty = false;
  } catch (e) {
    console.log("⚠️ Gagal flush data.json:", e.message);
  }
}

async function writeDataAsync() {
  saveDataTimer = null;
  if (!saveDataDirty) return;
  saveDataDirty = false;
  try {
    await fs.promises.writeFile(DATA_PATH, JSON.stringify(data));
  } catch (e) {
    saveDataDirty = true;
    console.log("⚠️ Gagal tulis data.json:", e.message);
  }
}

function saveData() {
  saveDataDirty = true;
  if (!saveDataTimer) {
    saveDataTimer = setTimeout(writeDataAsync, 1500);
  }
  scheduleGistSync(); // <-- sync ke Gist (debounced 30 detik)
}
// juga sync settings saat keyword berubah
function saveSettings() {
  compileKeywords();
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
  scheduleGistSync();
}

// ---------- Helpers ----------
// ambil hanya angka dari JID, biar gampang dibandingkan
function digits(jid) {
  return (jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
}
function isOwner(jid) {
  if (!jid) return false;
  if (data.ownerJid && jid === data.ownerJid) return true;
  return digits(jid) === digits(settings.ownerNumber);
}
function getText(msg) {
  const m = msg.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ""
  );
}
// Pre-compile regex keyword & ignoreKeywords agar tidak membuat RegExp berulang di setiap pesan masuk
let compiledKeywords = [];
let compiledIgnoreKeywords = [];

function compileWordList(list) {
  return (list || [])
    .map((k) => {
      const words = k.toLowerCase().trim().split(/\s+/).filter(Boolean);
      if (!words.length) return null;
      const regexes = words.map((w) => {
        const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, "i");
      });
      return { keyword: k, regexes };
    })
    .filter(Boolean);
}

function compileKeywords() {
  compiledKeywords = compileWordList(settings.keywords);
  compiledIgnoreKeywords = compileWordList(settings.ignoreKeywords);
}
compileKeywords();

function matchCompiled(compiledList, text) {
  const lower = text.toLowerCase();
  for (const item of compiledList) {
    if (item.regexes.every((re) => re.test(lower))) return item.keyword;
  }
  return null;
}

function matchKeyword(text) {
  return matchCompiled(compiledKeywords, text);
}

function matchIgnoreKeyword(text) {
  return matchCompiled(compiledIgnoreKeywords, text);
}

// Anti-spam / deduplikasi: cegah pesan sama persis dari pengirim yang sama masuk berulang kali dalam 15 menit
const DEDUP_WINDOW_MS = 15 * 60 * 1000;
const recentHits = new Map();

function isDuplicateLead(sender, text) {
  const now = Date.now();
  for (const [k, ts] of recentHits.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) recentHits.delete(k);
  }
  const senderKey = digits(sender) || sender;
  const normText = text.toLowerCase().replace(/\s+/g, " ").trim();
  const key = `${senderKey}|${normText}`;
  if (recentHits.has(key)) return true;
  recentHits.set(key, now);
  return false;
}
function fmtTime(d = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// normalisasi nomor -> 62xxxx
function normNum(s) {
  let d = (s || "").replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("0")) d = "62" + d.slice(1);
  else if (d.startsWith("8")) d = "62" + d;
  if (d.length < 9 || d.length > 15) return null;
  return d;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

// spin text: "{halo|hai|hi} kak" -> pilih acak tiap kirim
function spin(t) {
  return (t || "").replace(/\{([^{}]*)\}/g, (m, g) => {
    const opts = g.split("|");
    return opts[randInt(0, opts.length - 1)];
  });
}

// kunci tanggal lokal "YYYY-MM-DD"
function dateKey(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// awal hari kemarin (epoch ms) -> batas simpan: hari ini + kemarin
function cutoffYesterday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() - 86400000;
}
// cek apakah sedang masuk jam sleep/istirahat (mendukung rentang lewat tengah malam, mis. 23:00-06:00)
function parseHHMM(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((str || "").trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}
function isSleepTime(now = new Date()) {
  if (data.sleepEnabled === false) return false;
  const startM = parseHHMM(data.sleepStart || "23:00");
  const endM = parseHHMM(data.sleepEnd || "06:00");
  if (startM === null || endM === null || startM === endM) return false;
  const curM = now.getHours() * 60 + now.getMinutes();
  return startM > endM ? curM >= startM || curM < endM : curM >= startM && curM < endM;
}

// otomatis hapus/done notif pending yang sudah lewat batas waktu (default 90 menit)
function autoDoneExpiredPending(nowMs = Date.now()) {
  const mins = data.autoDoneMinutes ?? 90;
  if (mins <= 0 || !data.pending) return;
  const maxAgeMs = mins * 60 * 1000;
  let removed = 0;
  for (const [code, n] of Object.entries(data.pending)) {
    if (n.ts && nowMs - n.ts >= maxAgeMs) {
      delete data.pending[code];
      removed++;
    }
  }
  if (removed > 0) {
    saveData();
    console.log(`[AUTO-DONE] ${removed} notif pending (> ${mins} menit) otomatis di-done.`);
  }
}

// auto-hapus data lama (pending & log mentah) di luar hari ini+kemarin
function pruneOld() {
  autoDoneExpiredPending();
  const cutoff = cutoffYesterday();
  let changed = false;
  for (const [code, n] of Object.entries(data.pending)) {
    if (n.ts && n.ts < cutoff) {
      delete data.pending[code];
      changed = true;
    }
  }
  if (data.stats?.log?.length) {
    const before = data.stats.log.length;
    data.stats.log = data.stats.log.filter((e) => e.ts >= cutoff);
    if (data.stats.log.length !== before) changed = true;
  }
  if (changed) {
    saveData();
    console.log(`[PRUNE] data lama dibersihkan. Pending: ${Object.keys(data.pending).length}`);
  }
}

// ---------- Main ----------
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectAttempts++;
  const delayMs = Math.min(5000 * Math.pow(2, reconnectAttempts - 1), 60000);
  console.log(`🔄 Mencoba reconnect #${reconnectAttempts} dalam ${delayMs / 1000} detik...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    start();
  }, delayMs);
}

async function start() {
  if (isStarting) return;
  isStarting = true;
  try {
    // ---- Load data dari Gist hanya saat boot awal, fallback ke lokal ----
    if (GIST_ENABLED && !gistLoadedOnBoot) {
      gistLoadedOnBoot = true;
      const gistResult = await loadFromGist();
      if (gistResult) {
        if (gistResult.loadedData) {
          data = { ...data, ...gistResult.loadedData };
          fs.writeFileSync(DATA_PATH, JSON.stringify(data));
        }
        if (gistResult.loadedSettings) {
          const localIgnore = settings.ignoreKeywords;
          const localOwner = settings.ownerNumber;
          Object.assign(settings, gistResult.loadedSettings);
          if (localOwner) settings.ownerNumber = localOwner;
          if (!Array.isArray(settings.ignoreKeywords) && Array.isArray(localIgnore)) {
            settings.ignoreKeywords = localIgnore;
          }
          compileKeywords();
          fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
        }
      }
    } else if (!GIST_ENABLED && !gistLoadedOnBoot) {
      gistLoadedOnBoot = true;
      console.log("[GIST] GIST_ID / GIST_TOKEN tidak di-set. Data hanya tersimpan lokal.");
    }

    // Bersihkan socket lama sebelum membuat koneksi baru (cegah memory/listener leak)
    if (sockRef) {
      try { sockRef.ev.removeAllListeners(); } catch {}
      try { sockRef.end(); } catch {}
      sockRef = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    if (!cachedWaVersion) {
      try {
        const res = await fetchLatestBaileysVersion();
        cachedWaVersion = res.version;
      } catch (e) {
        console.log("⚠️ Gagal fetch versi Baileys, pakai default:", e.message);
      }
    }

    const sock = makeWASocket({
      ...(cachedWaVersion ? { version: cachedWaVersion } : {}),
      auth: state,
      logger: pino({ level: "silent" }),
      printQRInTerminal: false,
    });

    sock.ev.on("creds.update", saveCreds);
    sockRef = sock;

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        console.log("\n=== SCAN QR INI PAKAI WA BISNIS ===\n");
        qrcode.generate(qr, { small: true });
      }
      if (connection === "open") {
        reconnectAttempts = 0;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        console.log("\n✅ BOT TERHUBUNG! Siap memantau.\n");
        sockRef = sock;
        if (!schedulerStarted) {
          schedulerStarted = true;
          startScheduler();
          pruneOld(); // bersihkan data lama saat start
          setInterval(pruneOld, 3600000); // tiap 1 jam
          console.log("⏰ Scheduler jadwal broadcast aktif.\n");
        }
        if (!data.hubJid) {
          console.log("👉 Buka grup 'Notif BOT', lalu kirim  .sethere  dari nomor pribadi.\n");
        }
      }
      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        const reconnect = code !== DisconnectReason.loggedOut;
        console.log(`Koneksi putus (code=${code || "unknown"}). Reconnect: ${reconnect}`);
        if (reconnect) {
          if (code === DisconnectReason.restartRequired) {
            // Pairing baru saja selesai (515): reconnect cepat tanpa backoff
            if (!reconnectTimer) {
              reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                start();
              }, 1000);
            }
          } else {
            scheduleReconnect();
          }
        } else {
          console.log("Logout. Hapus folder 'sesi_baru' lalu jalankan ulang untuk scan QR baru.");
          flushDataSync();
          process.exit(1);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages) {
        try {
          await handleMessage(sock, msg);
        } catch (e) {
          console.log("Error handle pesan:", e.message);
        }
      }
    });
  } catch (e) {
    console.log("❌ Error saat start():", e.message);
    scheduleReconnect();
  } finally {
    isStarting = false;
  }
}

// ---------- Pesan masuk ----------
async function handleMessage(sock, msg) {
  if (msg.key.fromMe) return; // abaikan pesan dari bot sendiri
  const jid = msg.key.remoteJid;
  if (!jid) return;
  const isGroup = jid.endsWith("@g.us");
  if (!isGroup) return; // cuma proses grup
  const text = getText(msg).trim();
  if (!text) return;
  const sender = msg.key.participant || msg.participant || "";

  // LOG biar kelihatan di terminal (buat debug)
  const tag = jid === data.hubJid ? "HUB" : data.monitored[jid] ? "DIPANTAU" : "lain";
  console.log(`[MSG][${tag}] grup=${jid} from=${sender} | "${text}"`);

  // ===== COMMAND dari owner =====
  // .sethere boleh dari grup mana saja (buat set hub pertama kali)
  // Di grup berdua (bot+owner), pengirim non-bot pasti owner -> sekalian bind ownerJid
  if (text.toLowerCase() === ".sethere") {
    const allowed = isOwner(sender) || !data.ownerJid;
    if (allowed) {
      data.hubJid = jid;
      data.ownerJid = sender; // simpan JID asli (tahan @lid)
      saveData();
      console.log(`[SETUP] hub=${jid} owner=${sender}`);
      await sock.sendMessage(jid, {
        text: "✅ Grup ini di-set sebagai *Notif BOT*. Semua notif & perintah lewat sini.\nKetik *.help* untuk daftar perintah.",
      });
      return;
    }
  }

  // simpan gambar broadcast / routine: kirim FOTO di hub
  if (jid === data.hubJid && isOwner(sender) && msg.message?.imageMessage) {
    const rawCap = (msg.message.imageMessage.caption || "").trim();
    const cap = rawCap.toLowerCase();
    if (cap === ".setgambar") {
      try {
        const buf = await downloadMediaMessage(
          msg,
          "buffer",
          {},
          { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
        );
        const imgPath = path.join(__dirname, "promo.jpg");
        fs.writeFileSync(imgPath, buf);
        data.bcImage = imgPath;
        saveData();
        await sock.sendMessage(jid, { text: "✅ Gambar broadcast disimpan. Cek dengan *.lihatpesan*" });
      } catch (e) {
        await sock.sendMessage(jid, { text: "❌ Gagal simpan gambar: " + e.message });
      }
      return;
    }
    // jika kirim foto + caption: .rtn add <HH:MM> <pesan>
    if (cap.startsWith(".rtn add ") || cap.startsWith(".rtn add\n")) {
      try {
        const rest = rawCap.substring(8).trim();
        const parts = rest.split(/\s+/);
        const timeStr = parts[0];
        const textStr = rest.substring(timeStr.length).trim();

        if (!/^\d{1,2}:\d{2}$/.test(timeStr)) {
          await sock.sendMessage(jid, { text: "❌ Format jam salah. Contoh caption: *.rtn add 12:00 Promo siang kak*" });
          return;
        }
        const [h, m] = timeStr.split(":");
        const padTime = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;

        const buf = await downloadMediaMessage(
          msg,
          "buffer",
          {},
          { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
        );
        data.routineSeq = (data.routineSeq || 0) + 1;
        const id = "rtn" + data.routineSeq;
        const imgPath = path.join(__dirname, `routine_${id}.jpg`);
        fs.writeFileSync(imgPath, buf);

        if (!data.routines) data.routines = [];
        data.routines.push({
          id,
          time: padTime,
          text: textStr,
          image: imgPath,
          enabled: true,
          lastRunDate: null,
        });
        saveData();
        await sock.sendMessage(jid, {
          text:
            `✅ Routine *${id}* (+FOTO) berhasil dibuat!\n\n` +
            `⏰ Jam: *${padTime}* WIB setiap hari\n` +
            `🖼️ Gambar: Tersimpan\n` +
            `💬 Pesan:\n${textStr || "(hanya gambar)"}\n\n` +
            `👥 Target: ${data.routineTargets?.length || 0} grup (cek *.rtn grup*)`,
        });
      } catch (e) {
        await sock.sendMessage(jid, { text: "❌ Gagal membuat routine foto: " + e.message });
      }
      return;
    }
    if (cap === ".sticker" || cap === ".stiker") {
      try {
        const buf = await downloadMediaMessage(
          msg,
          "buffer",
          {},
          { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
        );
        let sharp;
        try {
          sharp = require("sharp");
          sharp.cache(false);
        } catch (e) {
          await sock.sendMessage(jid, { text: "❌ Modul 'sharp' belum terinstall. Jalankan: npm install sharp" });
          return;
        }
        const webp = await sharp(buf)
          .resize(512, 512, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
          .webp({ quality: 90 })
          .toBuffer();
        await sock.sendMessage(jid, { sticker: webp });
      } catch (e) {
        await sock.sendMessage(jid, { text: "❌ Gagal bikin sticker: " + e.message });
      }
      return;
    }
  }

  // command lain hanya diproses kalau di hub group & dari owner
  if (jid === data.hubJid && isOwner(sender) && text.startsWith(".")) {
    await handleCommand(sock, jid, text);
    return;
  }

  // ===== SLEEP MODE: abaikan pemantauan & auto-detect grup saat jam istirahat =====
  if (isSleepTime()) {
    return;
  }

  // ===== DETEKSI KEYWORD di grup yang dipantau =====
  if (data.monitored[jid] && jid !== data.hubJid) {
    const hit = matchKeyword(text);
    if (hit) {
      const ignored = matchIgnoreKeyword(text);
      if (ignored) {
        console.log(`[CHECK] match=${hit} -> diabaikan oleh blacklist="${ignored}"`);
      } else if (isDuplicateLead(sender, text)) {
        console.log(`[CHECK] match=${hit} -> diabaikan (duplikat pesan sama <15 menit)`);
      } else {
        console.log(`[CHECK] match=${hit}`);
        await fireNotif(sock, jid, sender, text, hit, msg);
      }
    } else {
      console.log("[CHECK] match=(tidak ada)");
    }
  }

  // ===== AUTO-DETECT grup baru (belum dipantau) =====
  if (jid !== data.hubJid && !data.monitored[jid] && data.scanMode !== false && data.hubJid) {
    if (!data.seen) data.seen = {};
    if (!data.seen[jid]) {
      data.seen[jid] = true;
      saveData();
      let name = jid;
      try {
        const md = await sock.groupMetadata(jid);
        name = md.subject || jid;
      } catch (e) { }
      await sock.sendMessage(data.hubJid, {
        text:
          `🆕 *Grup baru terdeteksi* (belum dipantau)\n` +
          `📛 ${name}\n` +
          `🆔 ${jid}\n\n` +
          `Untuk mulai pantau, copy & edit <prefix>:\n` +
          `.addjid ${jid} <prefix> ${name}`,
      });
    }
  }
}

// ---------- Buat & kirim notif ----------
async function fireNotif(sock, jid, sender, text, hit, srcMsg) {
  if (!data.hubJid) {
    console.log("⚠️ Keyword kedeteksi tapi hub belum di-set (.sethere).");
    return;
  }
  const grp = data.monitored[jid];
  const num = String(grp.counter).padStart(4, "0");
  const code = `${grp.prefix}${num}`;
  grp.counter++;

  const senderNum = digits(sender);
  const notif = {
    jid,
    groupName: grp.name,
    number: senderNum,
    senderJid: sender, // JID asli (buat .reply, tahan @lid)
    quoted: srcMsg ? { key: srcMsg.key, message: { conversation: text } } : null, // quote ringkas (hemat RAM/disk)
    message: text,
    time: fmtTime(),
    ts: Date.now(),
    keyword: hit,
  };
  data.pending[code] = notif;
  // catat statistik
  if (!data.stats) data.stats = { log: [], daily: {} };
  if (!data.stats.daily) data.stats.daily = {};
  data.stats.log.push({ ts: Date.now(), prefix: grp.prefix, name: grp.name, keyword: hit });
  if (data.stats.log.length > 3000) data.stats.log = data.stats.log.slice(-3000);
  // agregat harian (tetap tersimpan walau log mentah dihapus)
  const dk = dateKey(new Date());
  const d = (data.stats.daily[dk] ||= { total: 0, kw: {}, grp: {} });
  d.total++;
  d.kw[hit] = (d.kw[hit] || 0) + 1;
  d.grp[grp.name] = (d.grp[grp.name] || 0) + 1;
  saveData();

  const out =
    `🔔 *${grp.name}* — kode .${grp.prefix}\n\n` +
    `• *${code}*  ${notif.time}\n` +
    `  📱 +${senderNum}\n` +
    `  🔑 match: "${hit}"\n` +
    `  💬 ${text}\n\n` +
    `_balas: ketik_  *${code} done*  _kalau sudah direspon_`;

  await sock.sendMessage(data.hubJid, { text: out });
}

// ---------- Handle command dari owner ----------
async function handleCommand(sock, hubJid, text) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const reply = (t) => sock.sendMessage(hubJid, { text: t });

  // .kode done  ->  tandai selesai
  if (parts.length === 2 && parts[1].toLowerCase() === "done") {
    const code = parts[0].replace(/^\./, "").toLowerCase();
    if (data.pending[code]) {
      delete data.pending[code];
      saveData();
      await reply(`✅ ${code} ditandai *selesai*.`);
    } else {
      await reply(`❓ Kode *${code}* gak ketemu (mungkin sudah selesai).`);
    }
    return;
  }

  switch (cmd) {
    case ".help":
      await reply(
        "📋 *PERINTAH ZIPPY BOT*\n\n" +
        "━━━ *NOTIF GRUP (internal)* ━━━\n" +
        "*.groups* — list grup + JID\n" +
        "*.addjid <jid> <prefix> <nama>* — pantau grup\n" +
        "*.add <index> <prefix> <nama>* — pantau via index\n" +
        "*.del <prefix>* — berhenti pantau\n" +
        "*.resetgrup yakin* — hapus SEMUA pantauan\n" +
        "*.monitored* — list grup dipantau\n" +
        "*.list* — notif belum direspon\n" +
        "*<kode> done* — tandai selesai (mis: thr0001 done)\n" +
        "*.reply <kode> <isi>* — balas langsung ke pengirim (via owner)\n" +
        "*.donesemua* — tandai SEMUA notif selesai\n" +
        "*.stats [hari]* — statistik notif (default 7)\n" +
        "*.scan on/off/reset* — deteksi grup baru\n" +
        "*.kw* / *.kw add <kata>* / *.kw del <kata>* — keyword\n" +
        "*.kw ignore* / *.kw ignore add/del <kata>* — kata blacklist\n" +
        "*.reminder on/off* — pengingat lead pending (>30 mnt)\n" +
        "*.sleep* / *.sleep on/off* / *.sleep set HH:MM HH:MM* — jam tidur bot\n" +
        "*.ping* — cek bot hidup\n" +
        "*.sethere* — set hub notif\n\n" +
        "━━━ *BROADCAST RUTIN GRUP (promosi)* ━━━\n" +
        "*.rtn grup* — lihat daftar grup target promosi\n" +
        "*.rtn addgrup <index/jid>* — tambah grup target (bisa koma: 1, 2, 3)\n" +
        "*.rtn delgrup <index/jid>* — hapus grup dari target\n" +
        "*.rtn cleargrup* — kosongkan semua target grup\n" +
        "*.rtn jeda <min> <max>* — jeda per grup dlm detik (default 60 180)\n" +
        "*.rtn list* — lihat daftar routine harian\n" +
        "*.rtn add <HH:MM> <pesan>* — tambah routine teks\n" +
        "*.rtn addimg <HH:MM> <url> <pesan>* — tambah routine + URL gambar\n" +
        "*(atau kirim foto + caption .rtn add <HH:MM> <pesan>)*\n" +
        "*.rtn del <id>* — hapus routine harian\n" +
        "*.rtn toggle <id>* — on/off routine tanpa hapus\n" +
        "*.rtn test <id>* — tes kirim routine sekarang\n" +
        "*.rtn stop* — hentikan routine berjalan\n\n" +
        "━━━ *BROADCAST PERSONAL (sekali pakai)* ━━━\n" +
        "*.addnomor 628.., 628..* — tambah nomor tujuan\n" +
        "*.listnomor* — lihat daftar nomor\n" +
        "*.clearnomor* — kosongkan nomor\n" +
        "*.pesan <teks>* — set isi pesan/caption\n" +
        "*.setgambar <url>* — set gambar (atau kirim foto + caption .setgambar)\n" +
        "*.hapusgambar* — hapus gambar\n" +
        "*.lihatpesan* — preview pesan\n" +
        "*.setjeda <min> <max>* — jeda antar pesan (detik)\n" +
        "*.broadcast* — mulai kirim (perlu konfirmasi)\n" +
        "*.stopbc* — hentikan broadcast berjalan\n" +
        "*.jadwalkan YYYY-MM-DD HH:MM* — jadwalkan broadcast (bisa banyak)\n" +
        "*.jadwal* — lihat daftar jadwal\n" +
        "*.hapusjadwal <id>* — hapus jadwal\n\n" +
        "━━━ *CLOUD SYNC* ━━━\n" +
        "*.gist* — info status Gist sync\n" +
        "*.sync* — force sync data ke GitHub Gist\n\n" +
        "💡 Spin text: tulis *{halo|hai|hi} kak* di pesan, bot pilih acak tiap kirim.\n" +
        "💡 Sticker: kirim foto + caption *.sticker* → bot balas bentuk stiker."
      );
      break;

    case ".groups": {
      const groups = await sock.groupFetchAllParticipating();
      const list = Object.values(groups);
      if (!list.length) {
        await reply("Bot belum ikut grup apapun.");
        break;
      }
      let out = "*DAFTAR GRUP:*\n\n";
      list.forEach((g, i) => {
        const mon = data.monitored[g.id] ? " ✅(dipantau)" : "";
        out += `${i + 1}. ${g.subject}${mon}\n   ${g.id}\n`;
      });
      out += "\nPakai: *.add <index> <prefix> <nama>*\natau *.addjid <jid> <prefix> <nama>* (copy JID di atas)";
      // simpan urutan sementara biar .add bisa pakai index
      data._lastGroupList = list.map((g) => g.id);
      saveData();
      await reply(out);
      break;
    }

    case ".addjid": {
      const gjid = parts[1];
      const prefix = (parts[2] || "").toLowerCase();
      const name = parts.slice(3).join(" ");
      if (!gjid || !gjid.endsWith("@g.us") || !prefix || !name) {
        await reply("Format: *.addjid <jid> <prefix> <nama>*\nContoh: .addjid 120363408939560829@g.us princess PRINCESS\n(JID bisa dilihat di log terminal: grup=...@g.us)");
        break;
      }
      data.monitored[gjid] = { prefix, name, counter: 1 };
      saveData();
      await reply(`✅ Mulai pantau *${name}* (.${prefix})\n   ${gjid}`);
      break;
    }

    case ".add": {
      const idx = parseInt(parts[1], 10) - 1;
      const prefix = (parts[2] || "").toLowerCase();
      const name = parts.slice(3).join(" ");
      if (!data._lastGroupList || isNaN(idx) || !prefix || !name) {
        await reply("Format: *.add <index> <prefix> <nama>*\nJalankan *.groups* dulu ya.");
        break;
      }
      const gjid = data._lastGroupList[idx];
      if (!gjid) {
        await reply("Index gak valid. Jalankan *.groups* lagi.");
        break;
      }
      data.monitored[gjid] = { prefix, name, counter: 1 };
      saveData();
      await reply(`✅ Mulai pantau *${name}* dengan kode *.${prefix}*`);
      break;
    }

    case ".del": {
      const prefix = (parts[1] || "").toLowerCase();
      const found = Object.entries(data.monitored).find(([, v]) => v.prefix === prefix);
      if (found) {
        delete data.monitored[found[0]];
        saveData();
        await reply(`🗑️ Berhenti pantau grup dengan kode *.${prefix}*`);
      } else {
        await reply(`Kode *.${prefix}* gak ketemu.`);
      }
      break;
    }

    case ".monitored": {
      const entries = Object.entries(data.monitored);
      if (!entries.length) {
        await reply("Belum ada grup yang dipantau. Pakai *.groups* lalu *.add*.");
        break;
      }
      let out = "*GRUP DIPANTAU:*\n\n";
      entries.forEach(([gjid, g]) => (out += `• ${g.name} (.${g.prefix})\n   ${gjid}\n`));
      await reply(out);
      break;
    }

    case ".list": {
      const codes = Object.keys(data.pending);
      if (!codes.length) {
        await reply("🎉 Semua notif sudah direspon. Kosong.");
        break;
      }
      // kelompokin per grup
      const byGroup = {};
      for (const code of codes) {
        const n = data.pending[code];
        (byGroup[n.groupName] ||= []).push({ code, ...n });
      }
      let out = "*BELUM DIRESPON:*\n";
      for (const [gname, items] of Object.entries(byGroup)) {
        out += `\n*${gname}*\n`;
        items.forEach((it) => {
          out += `• ${it.code} ${it.time} | +${it.number}\n  💬 ${it.message}\n`;
        });
      }
      await reply(out);
      break;
    }

    case ".kw": {
      const sub = (parts[1] || "").toLowerCase();
      if (!sub) {
        await reply(
          "*KEYWORD:*\n" +
          (settings.keywords || []).map((k) => `• ${k}`).join("\n") +
          `\n\n🚫 *BLACKLIST (${(settings.ignoreKeywords || []).length}):* cek dengan *.kw ignore*`
        );
      } else if (sub === "add") {
        const word = parts.slice(2).join(" ").toLowerCase();
        if (word && !settings.keywords.includes(word)) {
          settings.keywords.push(word);
          saveSettings();
          await reply(`✅ Keyword ditambah: "${word}"`);
        } else await reply("Keyword kosong / sudah ada.");
      } else if (sub === "del") {
        const word = parts.slice(2).join(" ").toLowerCase();
        const i = settings.keywords.indexOf(word);
        if (i >= 0) {
          settings.keywords.splice(i, 1);
          saveSettings();
          await reply(`🗑️ Keyword dihapus: "${word}"`);
        } else await reply("Keyword gak ketemu.");
      } else if (sub === "ignore") {
        if (!Array.isArray(settings.ignoreKeywords)) settings.ignoreKeywords = [];
        const act = (parts[2] || "").toLowerCase();
        if (!act) {
          const list = settings.ignoreKeywords.length
            ? settings.ignoreKeywords.map((k) => `• ${k}`).join("\n")
            : "(kosong)";
          await reply(`🚫 *BLACKLIST KATA (${settings.ignoreKeywords.length}):*\n${list}\n\nTambah: *.kw ignore add <kata>*\nHapus: *.kw ignore del <kata>*`);
        } else if (act === "add") {
          const word = parts.slice(3).join(" ").toLowerCase();
          if (word && !settings.ignoreKeywords.includes(word)) {
            settings.ignoreKeywords.push(word);
            saveSettings();
            await reply(`✅ Kata blacklist ditambah: "${word}"`);
          } else await reply("Kata kosong / sudah ada di blacklist.");
        } else if (act === "del") {
          const word = parts.slice(3).join(" ").toLowerCase();
          const i = settings.ignoreKeywords.indexOf(word);
          if (i >= 0) {
            settings.ignoreKeywords.splice(i, 1);
            saveSettings();
            await reply(`🗑️ Kata blacklist dihapus: "${word}"`);
          } else await reply("Kata gak ketemu di blacklist.");
        } else {
          await reply("Format: *.kw ignore* | *.kw ignore add <kata>* | *.kw ignore del <kata>*");
        }
      }
      break;
    }

    case ".reminder": {
      const sub = (parts[1] || "").toLowerCase();
      if (sub === "on") {
        data.reminderEnabled = true;
        saveData();
        await reply("⏰ Auto-reminder lead pending (>30 menit): *ON*");
      } else if (sub === "off") {
        data.reminderEnabled = false;
        saveData();
        await reply("🔕 Auto-reminder lead pending: *OFF*");
      } else {
        await reply(`Status auto-reminder: *${data.reminderEnabled !== false ? "ON" : "OFF"}*\nPakai: *.reminder on* | *.reminder off*`);
      }
      break;
    }

    case ".resetgrup": {
      if ((parts[1] || "").toLowerCase() !== "yakin") {
        await reply(`⚠️ Ini akan hapus *SEMUA* ${Object.keys(data.monitored).length} grup dari pantauan.\nKalau yakin, ketik:\n*.resetgrup yakin*`);
        break;
      }
      data.monitored = {};
      data.seen = {};
      saveData();
      await reply("🗑️ Semua grup pantauan dihapus. Mulai bersih.\nDeteksi grup baru otomatis aktif lagi — tinggal tunggu laporan 🆕 lalu .addjid.");
      break;
    }

    case ".scan": {
      const sub = (parts[1] || "").toLowerCase();
      if (sub === "on") {
        data.scanMode = true;
        saveData();
        await reply("🔍 Deteksi grup baru: *ON*");
      } else if (sub === "off") {
        data.scanMode = false;
        saveData();
        await reply("🔕 Deteksi grup baru: *OFF*");
      } else if (sub === "reset") {
        data.seen = {};
        saveData();
        await reply("♻️ Reset. Semua grup belum dipantau akan dilaporkan lagi saat ada chat.");
      } else {
        await reply(`Status deteksi: *${data.scanMode !== false ? "ON" : "OFF"}*\nPakai: .scan on | .scan off | .scan reset`);
      }
      break;
    }

    case ".sleep": {
      const sub = (parts[1] || "").toLowerCase();
      if (sub === "on") {
        data.sleepEnabled = true;
        saveData();
        await reply(`😴 Sleep mode: *ON* (${data.sleepStart || "23:00"}–${data.sleepEnd || "06:00"} WIB)`);
      } else if (sub === "off") {
        data.sleepEnabled = false;
        saveData();
        await reply("☀️ Sleep mode: *OFF* (bot aktif 24 jam)");
      } else if (sub === "set") {
        const s = parts[2];
        const e = parts[3];
        if (parseHHMM(s) === null || parseHHMM(e) === null) {
          await reply("Format: *.sleep set <HH:MM> <HH:MM>*\nContoh: .sleep set 23:00 06:00");
          break;
        }
        const padT = (t) => t.split(":").map((x) => String(x).padStart(2, "0")).join(":");
        data.sleepStart = padT(s);
        data.sleepEnd = padT(e);
        data.sleepEnabled = true;
        saveData();
        await reply(`😴 Jam sleep diatur ke *${data.sleepStart}–${data.sleepEnd}* WIB (*ON*)`);
      } else {
        const sleeping = isSleepTime();
        await reply(
          `😴 *SLEEP MODE:* ${data.sleepEnabled !== false ? "ON" : "OFF"}\n` +
          `⏰ Jadwal: *${data.sleepStart || "23:00"}–${data.sleepEnd || "06:00"}* WIB\n` +
          `📌 Kondisi sekarang: ${sleeping ? "😴 Sedang tidur" : "🟢 Aktif"}\n\n` +
          `Pakai: *.sleep on* | *.sleep off* | *.sleep set 23:00 06:00*`
        );
      }
      break;
    }

    case ".ping":
      await reply(
        `🟢 Bot aktif. ${fmtTime()}\n` +
        `Dipantau: ${Object.keys(data.monitored).length} grup | Pending: ${Object.keys(data.pending).length}\n` +
        `Target Routine: ${data.routineTargets?.length || 0} grup | Routines: ${data.routines?.length || 0} jadwal\n` +
        `😴 Sleep: ${data.sleepEnabled !== false ? `${data.sleepStart || "23:00"}-${data.sleepEnd || "06:00"} WIB${isSleepTime() ? " (sedang tidur)" : ""}` : "OFF"}\n` +
        (GIST_ENABLED
          ? `☁️ Gist sync: ${lastGistSync ? lastGistSync.toLocaleString("id-ID") : "belum sync"}${gistSyncPending ? " (antri...)" : ""}`
          : "⚠️ Gist: tidak aktif (GIST_ID/GIST_TOKEN belum di-set)")
      );
      break;

    case ".sync": {
      if (!GIST_ENABLED) {
        await reply("❌ Gist tidak aktif. Set GIST_ID dan GIST_TOKEN di environment variables Railway.");
        break;
      }
      await reply("☁️ Memulai sync manual ke GitHub Gist...");
      if (gistSyncTimer) { clearTimeout(gistSyncTimer); gistSyncTimer = null; }
      await pushToGist();
      await reply(
        lastGistSync
          ? `✅ Sync berhasil!\n📅 Waktu: ${lastGistSync.toLocaleString("id-ID")}\n📦 Data: ${Object.keys(data.monitored).length} grup dipantau, ${settings.keywords.length} keyword, ${data.routineTargets?.length || 0} target routine, ${data.routines?.length || 0} routine`
          : "❌ Sync gagal. Cek console log untuk detail."
      );
      break;
    }

    case ".gist": {
      if (!GIST_ENABLED) {
        await reply(
          "❌ *Gist Sync: TIDAK AKTIF*\n\n" +
          "Tambahkan 2 variable di Railway dashboard:\n" +
          "• `GIST_ID` — ID Gist kamu\n" +
          "• `GIST_TOKEN` — GitHub Personal Access Token (scope: gist)\n\n" +
          "Cara buat:\n" +
          "1. Buka github.com/gist → buat Gist baru (file: `data.json`, isi: `{}`)\n" +
          "2. Copy ID dari URL-nya\n" +
          "3. github.com/settings/tokens → Generate new token → centang scope *gist*"
        );
        break;
      }
      await reply(
        `☁️ *Gist Sync: AKTIF* ✅\n\n` +
        `🔑 Gist ID: \`${GIST_ID}\`\n` +
        `🕐 Sync terakhir: ${lastGistSync ? lastGistSync.toLocaleString("id-ID") : "belum ada"}\n` +
        `📌 Status: ${gistSyncPending ? "⏳ antri sync..." : "✅ up-to-date"}\n\n` +
        `📦 Data yang disync:\n` +
        `• ${Object.keys(data.monitored).length} grup dipantau\n` +
        `• ${Object.keys(data.pending).length} notif pending\n` +
        `• ${settings.keywords.length} keyword\n` +
        `• ${data.routineTargets?.length || 0} grup target routine\n` +
        `• ${data.routines?.length || 0} routine harian\n` +
        `• Stats ${Object.keys(data.stats?.daily || {}).length} hari\n\n` +
        `_Sync otomatis 30 detik setelah setiap perubahan data._\n` +
        `Ketik *.sync* untuk force sync sekarang.`
      );
      break;
    }

    // ========== BROADCAST ==========
    case ".addnomor": {
      const raw = text.substring(cmd.length).trim();
      if (!raw) {
        await reply("Format: *.addnomor 628xxx, 628xxx, ...*");
        break;
      }
      const tokens = raw.split(/[\s,;]+/).filter(Boolean);
      let added = 0,
        invalid = 0,
        dup = 0;
      for (const t of tokens) {
        const n = normNum(t);
        if (!n) {
          invalid++;
          continue;
        }
        if (data.bcNumbers.includes(n)) {
          dup++;
          continue;
        }
        data.bcNumbers.push(n);
        added++;
      }
      saveData();
      await reply(`✅ +${added} nomor (total: ${data.bcNumbers.length})` + (dup ? `\n↩️ ${dup} duplikat dilewati` : "") + (invalid ? `\n⚠️ ${invalid} format salah dilewati` : ""));
      break;
    }

    case ".listnomor": {
      if (!data.bcNumbers.length) {
        await reply("Daftar nomor kosong. Tambah dengan *.addnomor*");
        break;
      }
      await reply(`*NOMOR TUJUAN (${data.bcNumbers.length}):*\n` + data.bcNumbers.map((n, i) => `${i + 1}. +${n}`).join("\n"));
      break;
    }

    case ".clearnomor":
      data.bcNumbers = [];
      saveData();
      await reply("🗑️ Daftar nomor dikosongkan.");
      break;

    case ".pesan": {
      const tpl = text.substring(cmd.length).trim();
      if (!tpl) {
        await reply("Format: *.pesan <isi pesan>*\nBoleh beberapa baris.");
        break;
      }
      data.bcText = tpl;
      saveData();
      await reply("✅ Pesan disimpan. Preview dengan *.lihatpesan*");
      break;
    }

    case ".setgambar": {
      const url = parts[1];
      if (url && /^https?:\/\//i.test(url)) {
        data.bcImage = url;
        saveData();
        await reply("✅ Gambar (URL) disimpan.");
      } else {
        await reply("Set gambar dengan 2 cara:\n1. *.setgambar https://...* (link gambar)\n2. Kirim *foto* ke grup ini dengan caption *.setgambar*");
      }
      break;
    }

    case ".hapusgambar":
      data.bcImage = null;
      saveData();
      await reply("🗑️ Gambar broadcast dihapus.");
      break;

    case ".lihatpesan": {
      const img = data.bcImage ? (/^https?:/i.test(data.bcImage) ? "URL: " + data.bcImage : "Ada (foto tersimpan)") : "—";
      await reply(`*PREVIEW BROADCAST*\n\n🖼️ Gambar: ${img}\n💬 Pesan:\n${data.bcText || "(kosong)"}\n\n👥 Nomor: ${data.bcNumbers.length}\n⏱️ Jeda: ${data.bcDelayMin}-${data.bcDelayMax} detik`);
      break;
    }

    case ".setjeda": {
      const mn = parseInt(parts[1], 10);
      const mx = parseInt(parts[2], 10);
      if (isNaN(mn) || isNaN(mx) || mn < 5 || mx < mn) {
        await reply("Format: *.setjeda <min> <max>* (detik)\nContoh: .setjeda 40 100\nMinimal 5 detik, max ≥ min.");
        break;
      }
      data.bcDelayMin = mn;
      data.bcDelayMax = mx;
      saveData();
      await reply(`✅ Jeda di-set ${mn}-${mx} detik antar pesan.`);
      break;
    }

    case ".broadcast": {
      if (bcRunning) {
        await reply("⏳ Broadcast sedang berjalan. Ketik *.stopbc* untuk hentikan.");
        break;
      }
      if (!data.bcNumbers.length) {
        await reply("❌ Belum ada nomor. Tambah dengan *.addnomor*");
        break;
      }
      if (!data.bcText && !data.bcImage) {
        await reply("❌ Belum ada isi pesan/gambar. Set dengan *.pesan* / *.setgambar*");
        break;
      }
      if ((parts[1] || "").toLowerCase() !== "yakin") {
        const estMin = Math.round((data.bcNumbers.length * (data.bcDelayMin + data.bcDelayMax)) / 2 / 60);
        await reply(
          `⚠️ *KONFIRMASI BROADCAST*\n\n👥 ${data.bcNumbers.length} nomor\n⏱️ Jeda ${data.bcDelayMin}-${data.bcDelayMax} dtk\n⏳ Estimasi ~${estMin} menit\n🖼️ Gambar: ${data.bcImage ? "ada" : "tidak"}\n\n💬 Pesan:\n${data.bcText || "(hanya gambar)"}\n\nKalau yakin ketik:\n*.broadcast yakin*\n\n_Ingat: kirim hanya ke orang yang kenal kamu, biar gak kena report/ban._`
        );
        break;
      }
      const payload = {
        numbers: [...data.bcNumbers],
        text: data.bcText,
        image: data.bcImage,
        delayMin: data.bcDelayMin,
        delayMax: data.bcDelayMax,
      };
      // sekali pakai: kosongkan nomor (gak kekirim dobel)
      data.bcNumbers = [];
      saveData();
      runBroadcast(sock, hubJid, payload); // jalan async
      break;
    }

    case ".stopbc":
      if (!bcRunning) {
        await reply("Tidak ada broadcast berjalan.");
      } else {
        bcStop = true;
        await reply("🛑 Menghentikan broadcast setelah pesan saat ini...");
      }
      break;

    case ".donesemua": {
      const n = Object.keys(data.pending).length;
      data.pending = {};
      saveData();
      await reply(`✅ ${n} notif ditandai selesai semua. Daftar bersih.`);
      break;
    }

    case ".jadwalkan": {
      // .jadwalkan YYYY-MM-DD HH:MM  -> snapshot config sekarang jadi 1 jadwal
      const dateStr = parts[1];
      const timeStr = parts[2];
      if (!dateStr || !timeStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
        await reply("Format: *.jadwalkan YYYY-MM-DD HH:MM*\nContoh: .jadwalkan 2026-06-13 09:00\n\n(Set .addnomor, .pesan, .setgambar dulu — itu yang akan dijadwalkan)");
        break;
      }
      if (!data.bcNumbers.length) {
        await reply("❌ Belum ada nomor. .addnomor dulu.");
        break;
      }
      if (!data.bcText && !data.bcImage) {
        await reply("❌ Belum ada pesan/gambar. .pesan dulu.");
        break;
      }
      const runAt = new Date(`${dateStr}T${timeStr}:00`).getTime();
      if (isNaN(runAt)) {
        await reply("Tanggal/jam tidak valid.");
        break;
      }
      if (runAt <= Date.now()) {
        await reply("⚠️ Waktu itu sudah lewat. Pakai waktu di masa depan.");
        break;
      }
      data.scheduleSeq = (data.scheduleSeq || 0) + 1;
      const id = "jdw" + data.scheduleSeq;
      data.schedules.push({
        id,
        runAt,
        numbers: [...data.bcNumbers],
        text: data.bcText,
        image: data.bcImage,
        delayMin: data.bcDelayMin,
        delayMax: data.bcDelayMax,
      });
      // bersihkan config sekarang biar bisa siapin jadwal berikutnya
      data.bcNumbers = [];
      data.bcText = "";
      data.bcImage = null;
      saveData();
      await reply(`✅ Jadwal *${id}* dibuat untuk *${dateStr} ${timeStr}*.\nConfig sekarang dikosongkan — siapin jadwal berikutnya kalau mau (.addnomor, .pesan, .jadwalkan lagi).`);
      break;
    }

    case ".jadwal": {
      if (!data.schedules || !data.schedules.length) {
        await reply("Belum ada jadwal. Buat dengan *.jadwalkan*");
        break;
      }
      const sorted = [...data.schedules].sort((a, b) => a.runAt - b.runAt);
      let out = "*JADWAL BROADCAST:*\n\n";
      sorted.forEach((j) => {
        out += `🗓️ *${j.id}* — ${fmtTime(new Date(j.runAt))}\n   👥 ${j.numbers.length} nomor | 🖼️ ${j.image ? "ada" : "-"}\n   💬 ${(j.text || "(gambar saja)").slice(0, 50)}...\n\n`;
      });
      out += "Hapus: *.hapusjadwal <id>*";
      await reply(out);
      break;
    }

    case ".hapusjadwal": {
      const id = (parts[1] || "").toLowerCase();
      const before = data.schedules.length;
      data.schedules = data.schedules.filter((j) => j.id.toLowerCase() !== id);
      saveData();
      await reply(before !== data.schedules.length ? `🗑️ Jadwal *${id}* dihapus.` : `Jadwal *${id}* gak ketemu. Cek *.jadwal*`);
      break;
    }

    case ".stats": {
      const days = parseInt(parts[1], 10) || 7;
      const daily = data.stats?.daily || {};
      const hari = ["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"];
      const cutoff = new Date();
      cutoff.setHours(0, 0, 0, 0);
      cutoff.setTime(cutoff.getTime() - (days - 1) * 86400000);
      const byKw = {},
        byGrp = {},
        byDay = {};
      let total = 0;
      for (const [dk, d] of Object.entries(daily)) {
        const ts = new Date(`${dk}T00:00:00`).getTime();
        if (ts < cutoff.getTime()) continue;
        total += d.total || 0;
        for (const [k, v] of Object.entries(d.kw || {})) byKw[k] = (byKw[k] || 0) + v;
        for (const [k, v] of Object.entries(d.grp || {})) byGrp[k] = (byGrp[k] || 0) + v;
        const wd = hari[new Date(ts).getDay()];
        byDay[wd] = (byDay[wd] || 0) + (d.total || 0);
      }
      if (!total) {
        await reply(`Belum ada data notif dalam ${days} hari terakhir.`);
        break;
      }
      const top = (obj, n) =>
        Object.entries(obj)
          .sort((a, b) => b[1] - a[1])
          .slice(0, n)
          .map(([k, v], i) => `${i + 1}. ${k} — ${v}x`)
          .join("\n");
      const busiestDay = Object.entries(byDay).sort((a, b) => b[1] - a[1])[0];
      await reply(
        `📊 *STATISTIK ${days} HARI*\n\n` +
        `Total notif: *${total}*\n` +
        `Hari paling rame: *${busiestDay[0]}* (${busiestDay[1]}x)\n\n` +
        `🔑 *Keyword teratas:*\n${top(byKw, 5)}\n\n` +
        `👥 *Grup teratas:*\n${top(byGrp, 5)}`
      );
      break;
    }

    case ".reply": {
      const rest = text.substring(cmd.length).trim(); // "thr0001 isi pesan..."
      const sp = rest.indexOf(" ");
      const code = (sp === -1 ? rest : rest.slice(0, sp)).toLowerCase();
      const body = sp === -1 ? "" : rest.slice(sp + 1).trim();
      const n = data.pending[code];
      if (!n) {
        await reply(`❓ Kode *${code}* gak ada di daftar. Cek *.list*`);
        break;
      }
      if (!body) {
        await reply("Format: *.reply <kode> <isi pesan>*\nContoh: .reply thr0001 Halo kak, ready netflix-nya 👍");
        break;
      }
      const target = n.senderJid || `${n.number}@s.whatsapp.net`;
      try {
        // DM pribadi ke pengirim, tapi quote pesan grup aslinya (balas pribadi)
        if (n.quoted) {
          await sock.sendMessage(target, { text: body }, { quoted: n.quoted });
        } else {
          await sock.sendMessage(target, { text: body });
        }
        delete data.pending[code]; // dianggap sudah direspon
        saveData();
        await reply(`✅ Balasan DM terkirim ke +${n.number}${n.quoted ? " (quote pesan grup)" : ""}\n💬 "${body}"\n_${code} ditandai selesai._`);
      } catch (e) {
        await reply(`❌ Gagal kirim ke +${n.number}: ${e.message}`);
      }
      break;
    }

    // ========== ROUTINE GROUP BROADCAST ==========
    case ".rtn": {
      const sub = (parts[1] || "").toLowerCase();

      if (!sub || sub === "help") {
        await reply(
          "📢 *PERINTAH BROADCAST RUTIN GRUP*\n\n" +
          "━━ *TARGET GRUP* ━━\n" +
          "*.rtn grup* — lihat daftar grup target promosi\n" +
          "*.rtn addgrup <index/jid>* — tambah target (bisa koma: 1, 2, 3)\n" +
          "*.rtn delgrup <index/jid>* — hapus grup dari target\n" +
          "*.rtn cleargrup* — kosongkan semua target grup\n" +
          "*.rtn jeda <min> <max>* — atur jeda dlm detik (default 60 180)\n\n" +
          "━━ *JADWAL & KONTEN ROUTINE* ━━\n" +
          "*.rtn list* — lihat semua routine harian\n" +
          "*.rtn add <HH:MM> <pesan>* — tambah routine teks\n" +
          "*.rtn addimg <HH:MM> <url> <pesan>* — tambah routine + URL gambar\n" +
          "*(atau kirim foto + caption .rtn add <HH:MM> <pesan>)*\n" +
          "*.rtn del <id>* — hapus routine harian\n" +
          "*.rtn toggle <id>* — on/off routine tanpa hapus\n" +
          "*.rtn test <id>* — tes kirim routine sekarang\n" +
          "*.rtn stop* — hentikan routine berjalan"
        );
        break;
      }

      if (sub === "grup") {
        if (!data.routineTargets || !data.routineTargets.length) {
          await reply("Daftar target grup masih kosong.\nJalankan *.groups* lalu *.rtn addgrup <index>*");
          break;
        }
        let out = `👥 *TARGET GRUP PROMOSI (${data.routineTargets.length}):*\n\n`;
        data.routineTargets.forEach((g, i) => {
          const name = typeof g === "object" ? g.name : g;
          const jid = typeof g === "object" ? g.jid : g;
          out += `${i + 1}. ${name}\n   ${jid}\n`;
        });
        out += `\n⏱️ Jeda per grup: ${data.routineDelayMin || 60}-${data.routineDelayMax || 180} detik`;
        await reply(out);
        break;
      }

      if (sub === "addgrup") {
        const rawArg = parts.slice(2).join(" ").trim();
        if (!rawArg) {
          await reply("Format: *.rtn addgrup <index atau JID>*\nContoh: .rtn addgrup 1, 2, 4\natau .rtn addgrup 120363...@g.us\n\n(Ketik *.groups* dulu untuk lihat daftar nomor index)");
          break;
        }
        if (!data.routineTargets) data.routineTargets = [];
        const tokens = rawArg.split(/[\s,;]+/).filter(Boolean);
        let added = 0, dup = 0, invalid = 0;

        for (const t of tokens) {
          let gjid = null, gname = null;
          if (t.endsWith("@g.us")) {
            gjid = t;
            gname = data.monitored?.[gjid]?.name || gjid;
            try {
              if (gname === gjid) {
                const md = await sock.groupMetadata(gjid);
                gname = md.subject || gjid;
              }
            } catch (e) {}
          } else {
            const idx = parseInt(t, 10) - 1;
            if (data._lastGroupList && !isNaN(idx) && data._lastGroupList[idx]) {
              gjid = data._lastGroupList[idx];
              gname = data.monitored?.[gjid]?.name || gjid;
              try {
                if (gname === gjid) {
                  const md = await sock.groupMetadata(gjid);
                  gname = md.subject || gjid;
                }
              } catch (e) {}
            } else {
              invalid++;
              continue;
            }
          }

          if (gjid) {
            const exists = data.routineTargets.some((x) => (typeof x === "string" ? x === gjid : x.jid === gjid));
            if (exists) {
              dup++;
            } else {
              data.routineTargets.push({ jid: gjid, name: gname });
              added++;
            }
          }
        }
        saveData();
        await reply(`✅ +${added} grup target ditambahkan (Total: ${data.routineTargets.length})` + (dup ? `\n↩️ ${dup} duplikat dilewati` : "") + (invalid ? `\n⚠️ ${invalid} index/JID tidak valid (jalankan .groups dulu)` : ""));
        break;
      }

      if (sub === "delgrup") {
        const rawArg = parts[2];
        if (!rawArg || !data.routineTargets?.length) {
          await reply("Format: *.rtn delgrup <index target atau JID>*\nCek *.rtn grup* untuk lihat daftar.");
          break;
        }
        const before = data.routineTargets.length;
        if (rawArg.endsWith("@g.us")) {
          data.routineTargets = data.routineTargets.filter((x) => (typeof x === "string" ? x !== rawArg : x.jid !== rawArg));
        } else {
          const idx = parseInt(rawArg, 10) - 1;
          if (!isNaN(idx) && idx >= 0 && idx < data.routineTargets.length) {
            data.routineTargets.splice(idx, 1);
          }
        }
        if (data.routineTargets.length !== before) {
          saveData();
          await reply(`🗑️ Grup target berhasil dihapus. Sisa: ${data.routineTargets.length} grup.`);
        } else {
          await reply("Grup tidak ditemukan dalam daftar target. Cek *.rtn grup*");
        }
        break;
      }

      if (sub === "cleargrup") {
        data.routineTargets = [];
        saveData();
        await reply("🗑️ Semua grup target promosi telah dikosongkan.");
        break;
      }

      if (sub === "jeda") {
        const mn = parseInt(parts[2], 10);
        const mx = parseInt(parts[3], 10);
        if (isNaN(mn) || isNaN(mx) || mn < 5 || mx < mn) {
          await reply("Format: *.rtn jeda <min> <max>* (dalam detik)\nContoh: .rtn jeda 20 40\nMinimal 5 detik, max ≥ min.");
          break;
        }
        data.routineDelayMin = mn;
        data.routineDelayMax = mx;
        saveData();
        await reply(`✅ Jeda antar grup routine diatur: *${mn}-${mx} detik*.`);
        break;
      }

      if (sub === "list") {
        if (!data.routines || !data.routines.length) {
          await reply("Belum ada jadwal routine harian.\nBuat dengan: *.rtn add <HH:MM> <pesan>*");
          break;
        }
        const sorted = [...data.routines].sort((a, b) => a.time.localeCompare(b.time));
        let out = `🗓️ *DAFTAR ROUTINE HARIAN (${sorted.length}):*\n\n`;
        sorted.forEach((r) => {
          const status = r.enabled !== false ? "🟢 Aktif" : "🔴 Nonaktif";
          const img = r.image ? (/^https?:\/\//i.test(r.image) ? "🖼️ URL Gambar" : "🖼️ Foto Tersimpan") : "📝 Teks Saja";
          out += `📌 *${r.id}* — ⏰ *${r.time}* WIB [${status}]\n`;
          out += `   ${img}\n`;
          out += `   💬 ${(r.text || "(gambar saja)").slice(0, 60)}${(r.text || "").length > 60 ? "..." : ""}\n`;
          out += `   📅 Terakhir jalan: ${r.lastRunDate || "belum pernah"}\n\n`;
        });
        out += `👥 Target: ${data.routineTargets?.length || 0} grup | ⏱️ Jeda: ${data.routineDelayMin || 60}-${data.routineDelayMax || 180}s\n\n`;
        out += `Opsi: *.rtn toggle <id>* | *.rtn test <id>* | *.rtn del <id>*`;
        await reply(out);
        break;
      }

      if (sub === "add") {
        const match = text.match(/^\.rtn\s+add\s+(\d{1,2}:\d{2})\s*([\s\S]*)$/i);
        if (!match) {
          await reply("Format: *.rtn add <HH:MM> <isi pesan>*\nContoh: .rtn add 12:00 {Siang kak|Halo}! Ready akun netflix...\n\n_Bisa juga kirim foto dengan caption .rtn add <HH:MM> <pesan>_");
          break;
        }
        const timeStr = match[1];
        const textStr = match[2].trim();
        const [h, m] = timeStr.split(":");
        const padTime = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
        data.routineSeq = (data.routineSeq || 0) + 1;
        const id = "rtn" + data.routineSeq;
        if (!data.routines) data.routines = [];
        data.routines.push({
          id,
          time: padTime,
          text: textStr,
          image: null,
          enabled: true,
          lastRunDate: null,
        });
        saveData();
        await reply(`✅ Routine *${id}* dibuat!\n⏰ Jam: *${padTime}* WIB setiap hari\n💬 Pesan:\n${textStr || "(kosong)"}\n\nTarget saat ini: ${data.routineTargets?.length || 0} grup.`);
        break;
      }

      if (sub === "addimg") {
        const match = text.match(/^\.rtn\s+addimg\s+(\d{1,2}:\d{2})\s+(\S+)\s*([\s\S]*)$/i);
        if (!match || !/^https?:\/\//i.test(match[2])) {
          await reply("Format: *.rtn addimg <HH:MM> <URL_GAMBAR> <isi pesan>*\nContoh: .rtn addimg 12:00 https://i.imgur.com/xyz.jpg Promo siang kak");
          break;
        }
        const timeStr = match[1];
        const urlStr = match[2];
        const textStr = match[3].trim();
        const [h, m] = timeStr.split(":");
        const padTime = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
        data.routineSeq = (data.routineSeq || 0) + 1;
        const id = "rtn" + data.routineSeq;
        if (!data.routines) data.routines = [];
        data.routines.push({
          id,
          time: padTime,
          text: textStr,
          image: urlStr,
          enabled: true,
          lastRunDate: null,
        });
        saveData();
        await reply(`✅ Routine *${id}* (+URL Gambar) dibuat!\n⏰ Jam: *${padTime}* WIB setiap hari\n🖼️ Gambar: ${urlStr}\n💬 Pesan:\n${textStr || "(hanya gambar)"}\n\nTarget: ${data.routineTargets?.length || 0} grup.`);
        break;
      }

      if (sub === "del") {
        const id = (parts[2] || "").toLowerCase();
        if (!id || !data.routines?.length) {
          await reply("Format: *.rtn del <id>*\nContoh: .rtn del rtn1\nCek *.rtn list*");
          break;
        }
        const target = data.routines.find((r) => r.id.toLowerCase() === id);
        if (!target) {
          await reply(`Routine *${id}* tidak ditemukan. Cek *.rtn list*`);
          break;
        }
        if (target.image && !/^https?:\/\//i.test(target.image) && fs.existsSync(target.image)) {
          try { fs.unlinkSync(target.image); } catch (e) {}
        }
        data.routines = data.routines.filter((r) => r.id.toLowerCase() !== id);
        saveData();
        await reply(`🗑️ Routine *${id}* dihapus.`);
        break;
      }

      if (sub === "toggle") {
        const id = (parts[2] || "").toLowerCase();
        const r = data.routines?.find((x) => x.id.toLowerCase() === id);
        if (!r) {
          await reply(`Routine *${id}* tidak ditemukan. Cek *.rtn list*`);
          break;
        }
        r.enabled = r.enabled === false ? true : false;
        saveData();
        await reply(`Routine *${id}* (${r.time}) sekarang: *${r.enabled ? "🟢 AKTIF" : "🔴 NONAKTIF"}*`);
        break;
      }

      if (sub === "test") {
        const id = (parts[2] || "").toLowerCase();
        const r = data.routines?.find((x) => x.id.toLowerCase() === id);
        if (!r) {
          await reply(`Routine *${id}* tidak ditemukan. Cek *.rtn list*`);
          break;
        }
        await runRoutineBroadcast(sock, hubJid, r, true);
        break;
      }

      if (sub === "stop") {
        if (!rtnRunning) {
          await reply("Tidak ada broadcast routine yang sedang berjalan.");
        } else {
          rtnStop = true;
          await reply("🛑 Menghentikan broadcast routine setelah grup saat ini...");
        }
        break;
      }

      await reply("Perintah *.rtn* tidak dikenal. Ketik *.rtn help* untuk bantuan.");
      break;
    }

    default:
      await reply("Perintah gak dikenal. Ketik *.help*.");
  }
}

// ---------- Jalankan broadcast ----------
async function runBroadcast(sock, hubJid, payload, label = "") {
  bcRunning = true;
  bcStop = false;
  const reply = (t) => sock.sendMessage(hubJid, { text: t });
  const numbers = [...payload.numbers];
  const dMin = payload.delayMin ?? 40;
  const dMax = payload.delayMax ?? 100;
  let ok = 0,
    fail = 0,
    skip = 0,
    consecutiveFail = 0;

  await reply(`🚀 Broadcast${label ? ` (${label})` : ""} dimulai ke ${numbers.length} nomor...`);

  for (let i = 0; i < numbers.length; i++) {
    if (bcStop) {
      await reply(`🛑 Dihentikan di nomor ke-${i}. Terkirim: ${ok}`);
      break;
    }
    const num = numbers[i];
    try {
      const res = await sock.onWhatsApp(num);
      if (!res || !res[0]?.exists) {
        skip++;
        console.log(`[BC] skip (tidak di WA): ${num}`);
      } else {
        const target = res[0].jid;
        const msgText = spin(payload.text || ""); // variasi tiap kirim
        if (payload.image) {
          await sock.sendMessage(target, { image: { url: payload.image }, caption: msgText });
        } else {
          await sock.sendMessage(target, { text: msgText });
        }
        ok++;
        consecutiveFail = 0;
        console.log(`[BC] terkirim: ${num} (${ok}/${numbers.length})`);
      }
    } catch (e) {
      fail++;
      consecutiveFail++;
      console.log(`[BC] gagal ${num}: ${e.message}`);
      if (consecutiveFail >= 3) {
        await reply(`⚠️ Broadcast dihentikan otomatis karena gagal kirim 3x berturut-turut (antisipasi limit/suspend WA).`);
        break;
      }
    }

    if ((i + 1) % 5 === 0) await reply(`📊 Progress: ${i + 1}/${numbers.length} (✅${ok} ⏭️${skip} ❌${fail})`);

    if (i < numbers.length - 1 && !bcStop) {
      await sleep(randInt(dMin, dMax) * 1000);
    }
  }

  bcRunning = false;
  await reply(`✅ *Broadcast${label ? ` (${label})` : ""} selesai*\nTerkirim: ${ok} | Dilewati: ${skip} | Gagal: ${fail}`);
}

// ---------- Jalankan broadcast routine ke grup ----------
async function runRoutineBroadcast(sock, hubJid, routine, isTest = false) {
  if (rtnRunning) {
    if (hubJid) await sock.sendMessage(hubJid, { text: "⏳ Ada broadcast routine lain yang sedang berjalan." });
    return;
  }
  if (!data.routineTargets || !data.routineTargets.length) {
    if (hubJid) {
      await sock.sendMessage(hubJid, {
        text: `⚠️ Routine *${routine.id}* (${routine.time}) waktunya jalan, tapi daftar grup target masih kosong! Tambahkan grup dengan *.rtn addgrup*.`,
      });
    }
    return;
  }

  rtnRunning = true;
  rtnStop = false;
  const reply = (t) => (hubJid ? sock.sendMessage(hubJid, { text: t }) : null);
  const targets = [...data.routineTargets];
  const dMin = data.routineDelayMin ?? 60;
  const dMax = data.routineDelayMax ?? 180;
  let ok = 0, fail = 0, consecutiveFail = 0;
  const failedGroups = [];

  await reply(
    `📢 *ROUTINE BROADCAST ${isTest ? "(TEST)" : "DIMULAI"}*\n\n` +
    `🆔 Routine: *${routine.id}* (Jam ${routine.time} WIB)\n` +
    `👥 Target: ${targets.length} grup\n` +
    `⏱️ Jeda: ${dMin}-${dMax} detik per grup\n` +
    `🖼️ Gambar: ${routine.image ? "ada" : "tidak"}\n\n` +
    `💬 Pesan:\n${routine.text || "(gambar saja)"}`
  );

  for (let i = 0; i < targets.length; i++) {
    if (rtnStop) {
      await reply(`🛑 Routine *${routine.id}* dihentikan di grup ke-${i}. Terkirim: ${ok}`);
      break;
    }

    const grp = targets[i];
    const targetJid = typeof grp === "string" ? grp : grp.jid;
    const grpName = typeof grp === "object" && grp.name ? grp.name : targetJid;

    try {
      const msgText = spin(routine.text || "");
      if (routine.image) {
        if (/^https?:\/\//i.test(routine.image)) {
          await sock.sendMessage(targetJid, { image: { url: routine.image }, caption: msgText });
        } else if (fs.existsSync(routine.image)) {
          const buf = fs.readFileSync(routine.image);
          await sock.sendMessage(targetJid, { image: buf, caption: msgText });
        } else {
          await sock.sendMessage(targetJid, { text: msgText });
        }
      } else {
        await sock.sendMessage(targetJid, { text: msgText });
      }
      ok++;
      consecutiveFail = 0;
      console.log(`[ROUTINE][${routine.id}] Terkirim ke: ${grpName} (${ok}/${targets.length})`);
    } catch (e) {
      fail++;
      consecutiveFail++;
      failedGroups.push({ name: grpName, reason: e.message });
      console.log(`[ROUTINE][${routine.id}] Gagal ke ${grpName}: ${e.message}`);
      if (consecutiveFail >= 3) {
        await reply(`⚠️ Routine *${routine.id}* dihentikan otomatis karena gagal kirim ke 3 grup berturut-turut (antisipasi limit/suspend WA).`);
        break;
      }
    }

    if (i < targets.length - 1 && !rtnStop) {
      await sleep(randInt(dMin, dMax) * 1000);
    }
  }

  rtnRunning = false;
  let summary =
    `✅ *ROUTINE ${routine.id} ${isTest ? "(TEST) " : ""}SELESAI*\n` +
    `📊 Hasil: ${ok} terkirim, ${fail} gagal dari ${targets.length} grup target.`;
  if (failedGroups.length) {
    summary += `\n\n❌ *Grup yang gagal:*\n` + failedGroups.map((f, idx) => `${idx + 1}. ${f.name} — _${f.reason}_`).join("\n");
  }
  await reply(summary);
}

// ---------- Scheduler: cek jadwal one-shot, routine harian, reminder & rekap tiap 30 detik ----------
function startScheduler() {
  setInterval(async () => {
    if (!sockRef || !data.hubJid) return;

    const now = new Date();
    const nowMs = now.getTime();
    const pad = (n) => String(n).padStart(2, "0");
    const currentTime = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const currentDate = dateKey(now);

    // 0. Auto-done notif pending > 90 menit
    autoDoneExpiredPending(nowMs);

    // Skip jadwal broadcast/routine/reminder saat jam sleep
    if (isSleepTime(now)) return;

    // 1. One-shot schedule broadcast
    if (!bcRunning && data.schedules && data.schedules.length) {
      const due = data.schedules.find((j) => j.runAt <= nowMs);
      if (due) {
        data.schedules = data.schedules.filter((j) => j.id !== due.id);
        saveData();
        console.log(`[JADWAL] menjalankan ${due.id}`);
        await runBroadcast(sockRef, data.hubJid, due, due.id);
      }
    }

    // 2. Daily Routine broadcast ke grup target
    if (!rtnRunning && data.routines && data.routines.length && data.routineTargets && data.routineTargets.length) {
      const dueRoutine = data.routines.find(
        (r) => r.enabled !== false && r.time === currentTime && r.lastRunDate !== currentDate
      );

      if (dueRoutine) {
        dueRoutine.lastRunDate = currentDate;
        saveData();
        console.log(`[ROUTINE] Menjalankan routine harian ${dueRoutine.id} (${dueRoutine.time})`);
        await runRoutineBroadcast(sockRef, data.hubJid, dueRoutine, false);
      }
    }

    // 3. Auto-reminder lead pending > 30 menit (jam 08:00-22:00 WIB, interval 60 menit)
    const hour = now.getHours();
    if (
      data.reminderEnabled !== false &&
      hour >= 8 &&
      hour < 22 &&
      nowMs - (data.lastReminderTs || 0) >= 3600000
    ) {
      const overdue = Object.entries(data.pending || {}).filter(([, n]) => n.ts && nowMs - n.ts >= 1800000);
      if (overdue.length) {
        data.lastReminderTs = nowMs;
        saveData();
        const lines = overdue.slice(0, 10).map(([code, n]) => {
          const mins = Math.floor((nowMs - n.ts) / 60000);
          return `• *${code}* (${n.groupName}) — ${mins} mnt lalu`;
        });
        const extra = overdue.length > 10 ? `\n_...dan ${overdue.length - 10} lainnya (cek *.list*)_` : "";
        await sockRef.sendMessage(data.hubJid, {
          text: `⏰ *REMINDER LEAD PENDING (${overdue.length})*\nBelum direspon >30 menit:\n\n${lines.join("\n")}${extra}`,
        });
      }
    }

    // 4. Rekap harian otomatis jam 22:00 WIB
    if (currentTime === "22:00" && data.lastDailySummaryDate !== currentDate) {
      data.lastDailySummaryDate = currentDate;
      saveData();
      const todayStats = data.stats?.daily?.[currentDate];
      const pendingCount = Object.keys(data.pending || {}).length;
      if (!todayStats || !todayStats.total) {
        await sockRef.sendMessage(data.hubJid, {
          text: `📊 *REKAP HARIAN (${currentDate})*\n\nBelum ada lead masuk hari ini.\n⏳ Sisa pending: ${pendingCount}`,
        });
      } else {
        const top = (obj, n) =>
          Object.entries(obj || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, n)
            .map(([k, v], i) => `${i + 1}. ${k} — ${v}x`)
            .join("\n") || "-";
        await sockRef.sendMessage(data.hubJid, {
          text:
            `📊 *REKAP HARIAN (${currentDate})*\n\n` +
            `🔔 Total lead masuk: *${todayStats.total}*\n` +
            `⏳ Sisa belum di-done: *${pendingCount}*\n\n` +
            `🔑 *Keyword teratas:*\n${top(todayStats.kw, 5)}\n\n` +
            `👥 *Grup teratas:*\n${top(todayStats.grp, 5)}`,
        });
      }
    }
  }, 30000);
}

start();