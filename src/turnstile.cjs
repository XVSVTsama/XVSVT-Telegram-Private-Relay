'use strict';

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_ACTION = "guest_verify";
const CHALLENGE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function randomBase64Url(byteLength) {
  const bytes = new Uint8Array(byteLength);
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.getRandomValues !== "function") {
    throw new Error("Web Crypto is unavailable");
  }
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function createChallengeToken() {
  return randomBase64Url(32);
}

async function hashChallengeToken(token) {
  if (typeof token !== "string" || !CHALLENGE_TOKEN_RE.test(token)) {
    throw new TypeError("Invalid challenge token");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifyTurnstileToken({
  token,
  secret,
  expectedHostname,
  expectedCdata,
  fetchImpl = globalThis.fetch,
  log = () => {}
}) {
  if (typeof token !== "string" || token.length < 1 || token.length > 2048 || typeof secret !== "string" || !secret || typeof expectedHostname !== "string" || typeof expectedCdata !== "string" || typeof fetchImpl !== "function") {
    log("turnstile verify failed", "invalid_input");
    return false;
  }
  let response;
  try {
    response = await fetchImpl(SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }),
      redirect: "manual"
    });
  } catch {
    log("turnstile verify failed", "fetch_failed");
    return false;
  }
  if (!response?.ok) {
    log("turnstile verify failed", `http_${response?.status ?? "unknown"}`);
    return false;
  }
  let result;
  try {
    result = await response.json();
  } catch {
    log("turnstile verify failed", "bad_json");
    return false;
  }
  if (result?.success !== true) {
    const codes = Array.isArray(result?.["error-codes"])
      ? result["error-codes"].filter((code) => typeof code === "string").slice(0, 8)
      : [];
    log("turnstile verify failed", "siteverify_rejected", codes.join(",") || "no_error_codes");
    return false;
  }
  const mismatched = [];
  if (result.hostname !== expectedHostname) mismatched.push("hostname");
  if (result.action !== TURNSTILE_ACTION) mismatched.push("action");
  if (result.cdata !== expectedCdata) mismatched.push("cdata");
  if (mismatched.length) {
    log("turnstile verify failed", "field_mismatch", mismatched.join(","));
    return false;
  }
  log("turnstile verify ok");
  return true;
}

function createVerificationPage(sitekey) {
  const nonce = randomBase64Url(18);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cloudflare 人机验证</title>
<style>
:root{color-scheme:light dark;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7fb;color:#172033}
main{box-sizing:border-box;width:min(92vw,440px);padding:30px 24px;border:1px solid #dce3ee;border-radius:16px;background:#fff;box-shadow:0 12px 40px #1b315014}
h1{margin:0 0 10px;font-size:1.45rem}p{color:#4d5b72}.widget{min-height:68px;margin:22px 0 10px}#status{min-height:1.6em;color:#42526a}
@media(prefers-color-scheme:dark){body{background:#101722;color:#ecf2fc}main{background:#182231;border-color:#334154}p,#status{color:#b8c5d8}}
</style>
</head>
<body>
<main>
<h1>请完成 Cloudflare 人机验证</h1>
<p>验证通过后，请返回 Telegram 发送消息联系管理员。验证前发送的内容不会转交，如已发送请重新发送。</p>
<div id="turnstile" class="widget"></div>
<div id="status" role="status" aria-live="polite">正在准备验证…</div>
</main>
<script nonce="${nonce}">
(() => {
  const challenge = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const status = document.getElementById('status');
  let widgetData = null;
  let rendered = false;
  let failures = 0;
  const showError = message => { status.textContent = message; };
  const renderWidget = () => {
if (rendered || !widgetData || !window.turnstile) return;
rendered = true;
window.turnstile.render('#turnstile', {
  sitekey: widgetData.sitekey,
  action: 'guest_verify',
  cData: widgetData.cdata,
  callback: async turnstileToken => {
    status.textContent = '正在核验…';
    try {
      const response = await fetch('/verify/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge, token: turnstileToken })
      });
      const result = await response.json();
      if (response.ok && result.ok === true) {
        status.textContent = '验证成功。请返回 Telegram 发送消息；验证前发送的内容如需转交请重新发送。';
      } else {
        failures += 1;
        showError(result.message || '验证失败或已过期，请返回 Telegram 重新发起验证。');
        if (failures < 3 && window.turnstile) window.turnstile.reset();
      }
    } catch {
      failures += 1;
      showError('暂时无法完成验证，请返回 Telegram，稍后重新发起。');
      if (failures < 3 && window.turnstile) window.turnstile.reset();
    }
  },
  'expired-callback': () => showError('验证已过期，请返回 Telegram 重新发起验证。'),
  'error-callback': () => showError('验证暂时不可用，请稍后重试。')
});
status.textContent = '请完成人机验证。';
  };
  window.turnstileScriptReady = renderWidget;
  const start = async () => {
if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('challenge');
const response = await fetch('/verify/challenge', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ challenge })
});
if (!response.ok) throw new Error('challenge');
widgetData = await response.json();
renderWidget();
  };
  start().catch(() => showError('此验证链接已失效，请返回 Telegram 重新发起验证。'));
})();
<\/script>
<script nonce="${nonce}" async defer src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=turnstileScriptReady&amp;render=explicit"><\/script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; style-src 'unsafe-inline'; img-src data: https://challenges.cloudflare.com; base-uri 'none'; form-action 'self'; object-src 'none'`
    }
  });
}

module.exports = {
  SITEVERIFY_URL,
  TURNSTILE_ACTION,
  CHALLENGE_TOKEN_RE,
  createChallengeToken,
  hashChallengeToken,
  verifyTurnstileToken,
  createVerificationPage,
};
