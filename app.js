// Monta o servidor (HTTP + relay + contas) sem abrir porta: server.js liga isto ao WebSocket e à porta; os testes usam direto.
const { Relay } = require("./relay-core");
const { Store } = require("./store");
const { Auth } = require("./auth");
const { Friends } = require("./friends");

const MAX_BODY = 4096;

function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || "?";
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { resolve(null); req.destroy(); return; } chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { resolve(null); } });
    req.on("error", () => resolve(null));
  });
}

// opts: env (padrão process.env), fetch, store (testes)
async function createApp(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const store = opts.store || new Store({ fetch: opts.fetch });
  await store.load();
  const baseUrl = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || "";
  const auth = new Auth({ store, clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, baseUrl, fetch: opts.fetch, tokenUrl: opts.tokenUrl, authUrl: opts.authUrl });
  // Com o login do Google configurado, só contas logadas jogam online (REQUIRE_LOGIN=0 libera visitantes).
  const requireLogin = auth.enabled && env.REQUIRE_LOGIN !== "0";
  const friends = new Friends({ store });
  const relay = new Relay({ authenticate: (t) => auth.authenticate(t), requireLogin, friends });

  const send = (res, code, obj, extra) => {
    res.writeHead(code, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }, extra || {}));
    res.end(JSON.stringify(obj));
  };
  const bearer = (req) => { const h = String(req.headers.authorization || ""); return h.startsWith("Bearer ") ? h.slice(7).trim() : ""; };

  async function handler(req, res) {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
      return res.end();
    }
    if (p === "/health") {
      return send(res, 200, Object.assign({ ok: true, uptime: Math.round(process.uptime()) }, relay.stats(), auth.stats()));
    }
    if (p.startsWith("/auth/")) {
      const ip = clientIp(req);
      if (auth.limited(ip, "auth", 120, 60000)) return send(res, 429, { error: "Muitas tentativas. Aguarde um minuto." });
      if (p === "/auth/config") return send(res, 200, { enabled: auth.enabled, require_login: requireLogin });
      if (!auth.enabled) return send(res, 503, { error: "Login com Google não configurado neste servidor." });

      if (p === "/auth/google/start" && req.method === "GET") {
        if (auth.limited(ip, "start", 20, 60000)) return send(res, 429, { error: "Muitas tentativas. Aguarde um minuto." });
        const target = auth.startUrl(url.searchParams.get("s"));
        if (!target) return send(res, 400, { error: "Pedido de login inválido." });
        res.writeHead(302, { Location: target, "Cache-Control": "no-store" });
        return res.end();
      }
      if (p === "/auth/google/callback" && req.method === "GET") {
        const out = await auth.handleCallback(Object.fromEntries(url.searchParams));
        res.writeHead(out.status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(out.html);
      }
      if (p === "/auth/poll" && req.method === "GET") return send(res, 200, auth.poll(url.searchParams.get("s")));
      if (p === "/auth/me" && req.method === "GET") {
        const acc = auth.authenticate(bearer(req));
        return acc ? send(res, 200, { account: auth.publicAccount(acc, true) }) : send(res, 401, { error: "Sessão inválida." });
      }
      if (p === "/auth/rename" && req.method === "POST") {
        const body = await readJson(req);
        if (!body) return send(res, 400, { error: "Pedido inválido." });
        const r = auth.rename(bearer(req), body.name);
        if (r.ok) relay.refreshAround(r.account.id);   // os amigos veem o nome novo na hora
        return r.ok ? send(res, 200, { account: r.account }) : send(res, r.status, { error: r.msg });
      }
      if (p === "/auth/gift/claim" && req.method === "POST") {
        const r = auth.claimGift(bearer(req));
        return r.ok ? send(res, 200, { ok: true }) : send(res, r.status, { error: r.msg });
      }
      if (p === "/auth/logout" && req.method === "POST") { auth.logout(bearer(req)); return send(res, 200, { ok: true }); }
      if (p === "/auth/delete" && req.method === "POST") {
        const acc = auth.authenticate(bearer(req));
        if (!acc || !auth.deleteAccount(bearer(req))) return send(res, 401, { error: "Sessão inválida." });
        const affected = friends.purge(acc.id);   // some das listas de amigos de todo mundo
        relay.dropAccount(acc.id);
        for (const id of affected) relay.pushFriends(id);
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "Rota não encontrada." });
    }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("O Ultimo Sino relay: ok (" + relay.rooms.size + " salas)\n");
  }

  return { handler: (req, res) => handler(req, res).catch((e) => { console.error("[http]", e); if (!res.headersSent) send(res, 500, { error: "Erro interno." }); else res.end(); }), relay, auth, store, friends, requireLogin };
}

module.exports = { createApp };
