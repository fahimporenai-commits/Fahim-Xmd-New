import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import pino from "pino";
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import config from "../config.js";

const SESSIONS_DIR = path.resolve(config.SESSION_DIR || "./sessions");
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const logger = pino({ level: "silent" });

class SessionManagerFacade extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map(); // sessionId -> { sock, status, reconnectAttempts, _eventSocket }
    this._phonePairings = new Map(); // phone -> sessionId
    this._closing = false;
  }

  _sessionPath(sessionId) {
    return path.join(SESSIONS_DIR, String(sessionId));
  }

  _entry(sessionId) {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { sock: null, status: "disconnected", reconnectAttempts: 0 };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  _listSavedIds() {
    try {
      return fs
        .readdirSync(SESSIONS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .filter((name) =>
          fs.existsSync(path.join(SESSIONS_DIR, name, "creds.json")),
        );
    } catch {
      return [];
    }
  }

  _attachSocketEvents(sessionId, sock) {
    const entry = this._entry(sessionId);
    if (entry._eventSocket === sock) return;
    entry._eventSocket = sock;

    for (const name of [
      "messages.upsert",
      "connection.update",
      "call",
      "groups.update",
      "group-participants.update",
    ]) {
      sock.ev.on(name, (payload) => {
        if (name === "connection.update") {
          this.emit(name, sessionId, payload);
          if (payload?.connection === "open") {
            entry.status = "connected";
            entry.reconnectAttempts = 0;
            this._releasePhonePairingBySession(sessionId);
            this.emit("connected", sessionId);
            this.emit("open", sessionId, payload);
          }
          if (payload?.connection === "close") {
            const statusCode =
              payload?.lastDisconnect?.error?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;
            entry.sock = null;
            entry.status = "disconnected";
            this.emit("close", sessionId, payload, { statusCode });

            if (!this._closing && loggedOut) {
              this._deleteSession(sessionId);
            } else if (!this._closing && entry.status !== "stopped") {
              entry.reconnectAttempts = (entry.reconnectAttempts || 0) + 1;
              entry.status = "reconnecting";
              setTimeout(() => {
                if (!this._closing && this.sessions.has(sessionId)) {
                  this.start(sessionId).catch(() => {});
                }
              }, 2500).unref?.();
            }
          }
          return;
        }
        this.emit(name, sessionId, payload);
      });
    }
  }

  async _createSocket(sessionId) {
    const dir = this._sessionPath(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({
      version: [2, 3000, 1015901307],
    }));

    const sock = makeWASocket({
      version,
      logger,
      auth: state,
      browser: Browsers.ubuntu("Chrome"),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });

    sock.ev.on("creds.update", saveCreds);
    const entry = this._entry(sessionId);
    entry.sock = sock;
    this._attachSocketEvents(sessionId, sock);
    return sock;
  }

  _deleteSession(sessionId) {
    this.sessions.delete(sessionId);
    this._releasePhonePairingBySession(sessionId);
    const dir = this._sessionPath(sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
    this.emit("session.deleted", sessionId);
  }

  async loadSavedSessions() {
    for (const sessionId of this._listSavedIds()) {
      this._entry(sessionId);
      this.start(sessionId).catch((e) => {
        console.warn(`[manager] Failed to auto-start ${sessionId}:`, e?.message);
      });
    }
  }

  async start(sessionId) {
    const entry = this._entry(sessionId);
    entry.status = "connecting";
    const sock = await this._createSocket(sessionId);
    return sock;
  }

  list() {
    return [...this.sessions].map(([sessionId, entry]) => ({
      sessionId,
      status: entry.status,
      running: this.isRunning(sessionId),
      reconnectAttempts: entry.reconnectAttempts || 0,
    }));
  }

  isRunning(sessionId) {
    const entry = this.sessions.get(sessionId);
    return Boolean(entry?.sock && entry.status === "connected");
  }

  async findSessionIdByPhone(phone) {
    const ids = [...new Set([...this._listSavedIds(), ...this.sessions.keys()])];
    const prefix = `${phone}_`;
    const matches = ids.filter((id) => id === phone || id.startsWith(prefix));
    return (
      matches.find((id) => this.isRunning(id)) || matches.sort().at(-1) || null
    );
  }

  async findConnectedSessionIdByPhone(phone) {
    const ids = [...new Set([...this._listSavedIds(), ...this.sessions.keys()])];
    return (
      ids.find(
        (id) =>
          (id === phone || id.startsWith(`${phone}_`)) && this.isRunning(id),
      ) || null
    );
  }

  reservePhonePairing(phone, sessionId) {
    if (this._phonePairings.has(phone)) return false;
    this._phonePairings.set(phone, sessionId);
    return true;
  }

  releasePhonePairing(sessionId) {
    this._releasePhonePairingBySession(sessionId);
  }

  _releasePhonePairingBySession(sessionId) {
    for (const [phone, reserved] of this._phonePairings) {
      if (reserved === sessionId) this._phonePairings.delete(phone);
    }
  }

  async cleanupPhoneSessions(phone) {
    const ids = [...new Set([...this._listSavedIds(), ...this.sessions.keys()])];
    const stale = ids.filter(
      (id) => id === phone || id.startsWith(`${phone}_`),
    );
    await Promise.allSettled(stale.map((id) => this.logout(id)));
  }

  async requestPairingCode(sessionId, phone) {
    const entry = this._entry(sessionId);
    entry.status = "awaiting-pairing";
    const sock = entry.sock || (await this._createSocket(sessionId));
    const cleanPhone = String(phone || "").replace(/\D/g, "");

    if (!sock.authState?.creds?.registered) {
      await new Promise((r) => setTimeout(r, 1500));
    }

    const code = await sock.requestPairingCode(cleanPhone);
    this.emit("qr", sessionId, code);
    return code;
  }

  awaitPairingOutcome(sessionId, { timeoutMs = 180_000 } = {}) {
    if (this.isRunning(sessionId)) return Promise.resolve({ success: true });
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener("connected", onConnected);
        this.removeListener("session.deleted", onDeleted);
        this._releasePhonePairingBySession(sessionId);
      };
      const onConnected = (id) => {
        if (id !== sessionId) return;
        cleanup();
        resolve({ success: true });
      };
      const onDeleted = (id) => {
        if (id !== sessionId) return;
        cleanup();
        resolve({ success: false });
      };
      const timer = setTimeout(() => {
        cleanup();
        this.logout(sessionId)
          .catch(() => {})
          .finally(() => resolve({ success: false, timeout: true }));
      }, timeoutMs);

      this.on("connected", onConnected);
      this.on("session.deleted", onDeleted);
    });
  }

  async stop(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    entry.status = "stopped";
    try {
      entry.sock?.end?.(undefined);
    } catch {}
    entry.sock = null;
    entry._eventSocket = null;
    this._releasePhonePairingBySession(sessionId);
    return true;
  }

  async logout(sessionId) {
    await this.stop(sessionId);
    this._deleteSession(sessionId);
    return true;
  }

  getAllConnections() {
    return [...this.sessions].map(([id, entry]) => ({
      id,
      connection: entry.sock,
      healthy: this.isRunning(id),
      status: entry.status,
    }));
  }

  async stopAll() {
    if (this._closing) return;
    this._closing = true;
    for (const sid of [...this.sessions.keys()]) {
      await this.stop(sid).catch(() => {});
    }
  }
}

export const manager = new SessionManagerFacade();
