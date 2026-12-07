import { Module } from "../../lib/plugins.js";
import { db } from "../../lib/client.js";
import { getTheme } from "../../Themes/themes.js";

const theme = getTheme();
const MODES = new Set(["delete", "kick", "warn"]);

const key = (groupJid, name) =>
  `antisticker:${groupJid}:${name}`;

const isSticker = (message) =>
  message?.type === "stickerMessage" ||
  Boolean(message?.content?.stickerMessage) ||
  Boolean(message?.raw?.message?.stickerMessage);

async function deleteSticker(message) {
  if (!message?.key || typeof message.send !== "function") {
    return false;
  }

  try {
    await message.send({ delete: message.key });
    return true;
  } catch (error) {
    console.error(
      "[antisticker] delete failed:",
      error?.message || error,
    );
    return false;
  }
}

async function removeUser(message, senderJid) {
  if (!senderJid) return false;

  try {
    if (typeof message.removeParticipant === "function") {
      await message.removeParticipant([senderJid]);
      return true;
    }

    if (message.conn?.groupParticipantsUpdate) {
      await message.conn.groupParticipantsUpdate(
        message.from,
        [senderJid],
        "remove",
      );
      return true;
    }
  } catch (error) {
    console.error(
      "[antisticker] kick failed:",
      error?.message || error,
    );
  }

  return false;
}

function statusText(message) {
  const enabled =
    db.get(
      message.botnum,
      key(message.from, "enabled"),
      false,
    ) === true;

  const mode = String(
    db.get(
      message.botnum,
      key(message.from, "mode"),
      "delete",
    ) || "delete",
  );

  return [
    "⚙️ AntiSticker",
    `• Status: ${enabled ? "✅ ON" : "❌ OFF"}`,
    `• Mode: ${mode.toUpperCase()}`,
    "",
    `Usage: ${message.prefix || "."}antisticker on|off|delete|kick|warn`,
  ].join("\n");
}

Module({
  command: "antisticker",
  aliases: ["asticker"],
  package: "group",
  description: "Sticker control: delete, kick, or warn",
})(async (message, match) => {
  if (!message.isGroup) {
    return message.send(theme.isGroup);
  }

  await message.loadGroupInfo?.();

  if (!message.isAdmin && !message.isFromMe && !message.isfromMe) {
    return message.send(theme.isAdmin);
  }

  if (!message.isBotAdmin) {
    return message.send(theme.isBotAdmin);
  }

  const arg = String(match || "").trim().toLowerCase();

  const enabledKey = key(message.from, "enabled");
  const modeKey = key(message.from, "mode");

  if (!arg) {
    return message.send(statusText(message));
  }

  if (arg === "on") {
    db.setHot(message.botnum, enabledKey, true);

    const currentMode = String(
      db.get(message.botnum, modeKey, "delete") || "delete",
    );

    if (!MODES.has(currentMode)) {
      db.setHot(message.botnum, modeKey, "delete");
    }

    return message.send(
      "✅ AntiSticker ON\nDefault mode: DELETE",
    );
  }

  if (arg === "off") {
    db.setHot(message.botnum, enabledKey, false);
    return message.send("✅ AntiSticker OFF");
  }

  if (MODES.has(arg)) {
    db.setHot(message.botnum, modeKey, arg);
    db.setHot(message.botnum, enabledKey, true);

    return message.send(
      `✅ AntiSticker mode: ${arg.toUpperCase()}\n` +
      "Feature automatically enabled.",
    );
  }

  return message.send(
    `Usage:\n` +
      `${message.prefix || "."}antisticker on\n` +
      `${message.prefix || "."}antisticker off\n` +
      `${message.prefix || "."}antisticker delete\n` +
      `${message.prefix || "."}antisticker kick\n` +
      `${message.prefix || "."}antisticker warn`,
  );
});

Module({
  on: "message",
  package: "group",
  description: "Instant sticker delete, kick, and warn system",
})(async (message) => {
  if (!message?.isGroup || !isSticker(message)) {
    return;
  }

  const enabled =
    db.get(
      message.botnum,
      key(message.from, "enabled"),
      false,
    ) === true;

  if (!enabled) return;

  await message.loadGroupInfo?.();

  if (!message.isBotAdmin) return;

  if (
    message.isAdmin ||
    message.isFromMe ||
    message.isfromMe
  ) {
    return;
  }

  const mode = String(
    db.get(
      message.botnum,
      key(message.from, "mode"),
      "delete",
    ) || "delete",
  ).toLowerCase();

  const sender = message.sender;
  const mention = sender
    ? `@${String(sender).split("@")[0]}`
    : "user";

  const mentions = sender ? [sender] : [];

  // সব mode-এই sticker instant delete হবে
  await deleteSticker(message);

  if (mode === "delete") {
    return;
  }

  if (mode === "warn") {
    await message.send(
      `⚠️ ${mention}, stickers are not allowed in this group. Warning issued.`,
      { mentions },
    );
    return;
  }

  if (mode === "kick") {
    const removed = await removeUser(message, sender);

    await message.send(
      removed
        ? `🚫 ${mention} posted a sticker and was removed from the group.`
        : `⚠️ ${mention}, sticker deleted. I could not remove the user.`,
      { mentions },
    );
  }
});
