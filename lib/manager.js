import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import config from "../config.js";

const log = pino({ level: process.env.LOG_LEVEL || "info" });
const root = path.resolve(process.env.SESSION_DIR || "./data/sessions");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SessionManager extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.pairings = new Map();
    this.starting = new Map();
    this.closed = false;
  }

  async ensureRoot() {
    await fs.mkdir(root, { recursive: true });
  }

  dir(id) {
    return path.join(root, id.replace(/[^A-Za-z0-9_.@-]/g, "_"));
  }

  async ids() {
    await this.ensureRoot();
    const list = await fs.readdir(root, { withFileTypes: true });
    return list.filter((x) => x.isDirectory()).map((x) => x.name);
  }

  entry(id) {
    let e = this.sessions.get(id);
    if (!e) {
      e = { sock: null, status: "disconnected", reconnectAttempts: 0, reconnectTimer: null, closing: false };
      this.sessions.set(id, e);
    }
    return e;
  }

  async loadSavedSessions() {
    await this.ensureRoot();
    for (const id of await this.ids()) {
      this.entry(id);
      this.start(id).catch((e) => log.warn({ id, err: e?.message }, "session restore failed"));
      await wait(80);
    }
  }

  async start(id) {
    if (this.closed) throw new Error("Session manager is closed");
    const e = this.entry(id);
    if (e.sock && e.status !== "disconnected") return e.sock;
    if (this.starting.has(id)) return this.starting.get(id);
    e.closing = false;
    e.status = "connecting";
    const job = this.open(id).finally(() => this.starting.delete(id));
    this.starting.set(id, job);
    return job;
  }

  async open(id) {
    const e = this.entry(id);
    const { state, saveCreds } = await useMultiFileAuthState(this.dir(id));
    const sock = makeWASocket({
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 25_000,
      logger: log,
    });
    e.sock = sock;
    e.status = "connecting";
    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (u) => this.onUpdate(id, u));
    this.attach(id, sock);
    return sock;
  }

  attach(id, sock) {
    const e = this.entry(id);
    if (e.eventSock === sock) return;
    e.eventSock = sock;
    for (const name of ["messages.upsert", "call", "groups.update", "group-participants.update"]) {
      sock.ev.on(name, (payload) => this.emit(name, id, payload));
    }
  }

  onUpdate(id, update) {
    const e = this.entry(id);
    this.emit("connection.update", id, update);
    if (update.connection === "open") {
      e.status = "connected";
      e.reconnectAttempts = 0;
      this.emit("connected", id, e.sock);
      this.emit("open", id, update);
      return;
    }
    if (update.connection !== "close") return;
    const code = update.lastDisconnect?.error?.output?.statusCode;
    e.sock = null;
    e.eventSock = null;
    e.status = "disconnected";
    this.emit("close", id, update, { statusCode: code });
    this.emit("disconnected", id, update);
    if (e.closing || this.closed || code === DisconnectReason.loggedOut) {
      if (code === DisconnectReason.loggedOut) log.warn({ id }, "WhatsApp logged out by server/device");
      return;
    }
    e.reconnectAttempts += 1;
    const delay = Math.min(60_000, 2_000 * e.reconnectAttempts);
    clearTimeout(e.reconnectTimer);
    e.reconnectTimer = setTimeout(() => this.start(id).catch((err) => log.warn({ id, err: err?.message }, "reconnect failed")), delay);
    e.status = "reconnecting";
    this.emit("reconnecting", id, e.reconnectAttempts, delay);
  }

  async requestPairingCode(id, phone, { timeoutMs = 30_000 } = {}) {
    const e = this.entry(id);
    const deadline = Date.now() + timeoutMs;
    const normalizedPhone = String(phone).replace(/\D/g, "");
    let code;
    let lastError;

    // The initial Baileys transport can close while it is starting. Refresh
    // the socket and retry instead of dereferencing a stale/null socket.
    while (!code && Date.now() < deadline) {
      try {
        if (!e.sock || e.status === "disconnected" || e.status === "reconnecting") {
          await this.start(id);
        }
        const sock = e.sock;
        if (!sock) {
          await wait(500);
          continue;
        }
        code = await sock.requestPairingCode(normalizedPhone);
      } catch (error) {
        lastError = error;
        if (e.sock && e.status !== "disconnected") {
          try { e.sock.end?.(new Error("Refreshing pairing socket")); } catch {}
        }
        e.sock = null;
        e.eventSock = null;
        e.status = "disconnected";
        await wait(1_500);
      }
    }
    if (!code) throw lastError || new Error("Pairing code was not returned");
    e.status = "awaiting-pairing";
    this.emit("pairing-code", id, code);
    return code;
  }

  async awaitPairingOutcome(id, { timeoutMs = 180_000 } = {}) {
    if (this.isRunning(id)) return { success: true };
    return new Promise((resolve) => {
      let timer;
      const done = (result) => { clearTimeout(timer); this.removeListener("connected", connected); resolve(result); };
      const connected = (sid) => sid === id && done({ success: true });
      this.on("connected", connected);
      timer = setTimeout(() => done({ success: false, timeout: true }), timeoutMs);
    });
  }

  isRunning(id) { return this.entry(id).status === "connected" && Boolean(this.entry(id).sock); }
  getAllConnections() { return [...this.sessions].map(([id, e]) => ({ id, connection: e.sock, healthy: this.isRunning(id), status: e.status })); }
  list() { return [...this.sessions].map(([sessionId, e]) => ({ sessionId, status: e.status, running: this.isRunning(sessionId), reconnectAttempts: e.reconnectAttempts })); }
  async findSessionIdByPhone(phone) { const p = String(phone); const ids = await this.ids(); return ids.find((id) => id === p || id.startsWith(`${p}_`)) || null; }
  async findConnectedSessionIdByPhone(phone) { const p = String(phone); return [...this.sessions.keys()].find((id) => (id === p || id.startsWith(`${p}_`)) && this.isRunning(id)) || null; }
  reservePhonePairing(phone, id) { if (this.pairings.has(phone)) return false; this.pairings.set(phone, id); return true; }
  releasePhonePairing(id) { for (const [phone, sid] of this.pairings) if (sid === id) this.pairings.delete(phone); }
  async cleanupPhoneSessions() { /* intentionally non-destructive: never auto-logout sessions */ }

  async stop(id) {
    const e = this.sessions.get(id); if (!e) return false;
    e.closing = true; clearTimeout(e.reconnectTimer);
    try { e.sock?.end?.(new Error("Stopped by owner")); } catch {}
    e.sock = null; e.status = "disconnected"; e.eventSock = null; this.releasePhonePairing(id); return true;
  }

  async logout(id) { const ok = await this.stop(id); if (!ok) return false; await fs.rm(this.dir(id), { recursive: true, force: true }); this.sessions.delete(id); this.emit("session.deleted", id); return true; }
  async stopAll() { this.closed = true; await Promise.allSettled([...this.sessions.keys()].map((id) => this.stop(id))); }
}

export const manager = new SessionManager();
