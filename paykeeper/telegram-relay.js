"use strict";

const crypto = require("crypto");
const METHODS = new Set(["sendMessage", "sendPhoto", "sendMediaGroup", "getMe", "getChat"]);

// Forward only this shop's bot requests to the official Telegram API.
async function telegramRelay(req, body) {
  const url = new URL(req.url, "http://localhost");
  const match = url.pathname.match(/^\/telegram\/bot([^/]+)\/([A-Za-z]+)$/);
  const expected = process.env.TG_BOT_TOKEN || "";
  if (!match || !expected || !METHODS.has(match[2]) || !["GET", "POST"].includes(req.method)) {
    return { statusCode: 404, body: "Not found" };
  }
  const actualHash = crypto.createHash("sha256").update(match[1]).digest();
  const expectedHash = crypto.createHash("sha256").update(expected).digest();
  if (!crypto.timingSafeEqual(actualHash, expectedHash)) return { statusCode: 403, body: "Forbidden" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const response = await fetch("https://api.telegram.org/bot" + expected + "/" + match[2] + url.search, {
      method: req.method,
      headers: { "Content-Type": req.headers["content-type"] || "application/json" },
      body: req.method === "POST" ? body : undefined,
      signal: controller.signal,
      redirect: "error",
    });
    return { statusCode: response.status, headers: { "Content-Type": "application/json" }, body: await response.text() };
  } catch (error) {
    console.error("[telegram-relay] upstream unavailable", error.name);
    return { statusCode: 502, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ok: false, description: "Telegram unavailable" }) };
  } finally { clearTimeout(timer); }
}
module.exports = { telegramRelay };
