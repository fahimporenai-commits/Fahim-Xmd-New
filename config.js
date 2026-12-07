// Fahim XMD configuration. Values may be overridden with environment variables.
const env = (name, fallback = "") => process.env[name] ?? fallback;

export default {
  prefix: env("PREFIX", "."),
  BOT_NAME: env("BOT_NAME", "Fahim XMD"),
  packname: env("PACKNAME", "Fahim XMD"),
  author: env("AUTHOR", "Fahim XMD"),
  THEME: env("THEME", "t"),
  giftname: "Fahim XMD",
  GROUP_LINKS: [],

  // Optional settings database sync. WhatsApp auth is stored in SESSION_DIR.
  DATABASE_URL: env("DATABASE_URL"),
  TURSO_DATABASE_URL: env("TURSO_DATABASE_URL"),
  TURSO_AUTH_TOKEN: env("TURSO_AUTH_TOKEN"),

  // Telegram pairing/control bot. Keep the real token in .env or Railway Variables.
  // Do not replace "BOT_TOKEN" here with the secret itself.
  BOT_TOKEN: env("BOT_TOKEN", "").trim(),
  ALLOWED_GROUP_ID: Number(env("TG_GROUP_ID", "0")) || 0,
  GROUP_INVITE_LINK: env("TG_GROUP_LINK", ""),
  OWNER_IDS: env("OWNER_IDS", ""),
  PAIR_COOLDOWN_MS: Number(env("PAIR_COOLDOWN_MS", "30000")),

  WA_CHANNEL_LINK: env("WA_CHANNEL_LINK", ""),
  PACK_NAME: env("PACKNAME", "Fahim XMD"),
  PACK_AUTHOR: env("AUTHOR", "Fahim XMD"),

  // Telegram sticker-pack downloader token (optional; keep it in .env/Railway Variables).
  TGTOKEN: env("TGTOKEN", ""),
};
