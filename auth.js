// Contas do "O Último Sino": login com Google + ID próprio de cada conta. Sem dependências (Node >= 18).
//
// Fluxo (o jogo nunca vê a senha nem o token do Google):
//   1. O jogo cria um código secreto "s" e abre no navegador  {servidor}/auth/google/start?s=CODIGO
//   2. O servidor manda o jogador ao Google; o Google volta em {servidor}/auth/google/callback
//   3. O servidor troca o "code" por dados do Google, acha ou CRIA a conta (cadastro automático) e gera uma sessão
//   4. O jogo, enquanto isso, pergunta  {servidor}/auth/poll?s=CODIGO  até receber a sessão (entregue uma única vez)
//
// Cada conta recebe um ID aleatório no formato XXXX-XXXX (nunca o e-mail). O "sub" do Google liga a pessoa à conta.
const crypto = require("crypto");

const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";   // sem 0/O/1/I
const SID_RE = /^[A-Za-z0-9_-]{20,64}$/;
const PENDING_TTL_MS = 10 * 60 * 1000;        // tempo para concluir o login no navegador
const PENDING_MAX = 5000;
const SESSION_TTL_MS = 120 * 24 * 3600 * 1000; // sessão some depois de 120 dias sem uso
const TOUCH_EVERY_MS = 3600 * 1000;            // "último uso" da sessão só é regravado 1x por hora
const NAME_MAX = 14;                           // mesmo limite do nome no multijogador
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function page(title, body, ok) {
  return "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + esc(title) + "</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#17120f;color:#e8dcc2;font-family:Georgia,serif;text-align:center}" +
    ".c{max-width:420px;padding:32px;border:2px solid " + (ok ? "#c9a24f" : "#a64e3d") + ";border-radius:14px;background:#1a0f12}h1{font-size:24px;margin:0 0 12px;color:" + (ok ? "#f0d29a" : "#e08a7c") + "}p{margin:8px 0;line-height:1.5;color:#c6b79c}</style></head>" +
    "<body><div class=\"c\"><h1>" + esc(title) + "</h1>" + body + "</div></body></html>";
}

class Auth {
  // opts: store, clientId, clientSecret, baseUrl (endereço público https do servidor), fetch (testes), tokenUrl/authUrl (testes)
  constructor(opts) {
    this.store = opts.store;
    this.clientId = opts.clientId || "";
    this.clientSecret = opts.clientSecret || "";
    this.baseUrl = (opts.baseUrl || "").replace(/\/+$/, "");
    this.fetch = opts.fetch || (typeof fetch === "function" ? fetch : null);
    this.tokenUrl = opts.tokenUrl || GOOGLE_TOKEN_URL;
    this.authUrl = opts.authUrl || GOOGLE_AUTH_URL;
    this.pending = new Map();   // código "s" do jogo -> {nonce, created, status, ...}
    this.byNonce = new Map();   // "state" enviado ao Google -> código "s"
    this.hits = new Map();      // limite simples por IP
  }

  get enabled() { return !!(this.clientId && this.clientSecret && this.baseUrl); }
  get redirectUri() { return this.baseUrl + "/auth/google/callback"; }

  // ---------------------------------------------------------------- utilidades
  static hash(token) { return crypto.createHash("sha256").update(String(token)).digest("hex"); }

  static cleanName(raw) {
    return String(raw === undefined || raw === null ? "" : raw).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX).trim();
  }

  static maskEmail(email) {
    const s = String(email || "");
    const at = s.indexOf("@");
    if (at < 1) return "";
    return s.slice(0, 1) + "***" + s.slice(at);
  }

  _newAccountId() {
    for (let tries = 0; tries < 500; tries++) {
      let id = "";
      for (let i = 0; i < 8; i++) { id += ID_ALPHABET[crypto.randomInt(ID_ALPHABET.length)]; if (i === 3) id += "-"; }
      if (!this.store.db.accounts[id]) return id;
    }
    throw new Error("Não foi possível gerar um ID de conta.");
  }

  _newToken() { return crypto.randomBytes(32).toString("base64url"); }

  // Limite de chamadas por IP e por janela (barato; protege /auth/* de abuso).
  limited(ip, bucket, max, windowMs, now) {
    now = now === undefined ? Date.now() : now;
    const key = bucket + "|" + ip;
    let h = this.hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; this.hits.set(key, h); }
    h.n++;
    return h.n > max;
  }

  publicAccount(acc, includeEmail) {
    if (!acc) return null;
    const out = { id: acc.id, name: acc.name };
    if (includeEmail) {
      out.email = Auth.maskEmail(acc.email);
      out.gift = acc.gift === "pending";   // só a própria conta vê se ainda tem o presente de boas-vindas
    }
    return out;
  }

  // ---------------------------------------------------------------- passo 1: iniciar
  // Devolve o endereço do Google para onde o navegador deve ir, ou null se o código "s" é inválido.
  startUrl(sid) {
    if (!this.enabled || !SID_RE.test(String(sid || ""))) return null;
    this._expirePending();
    if (this.pending.size >= PENDING_MAX) return null;
    const old = this.pending.get(sid);
    if (old) this.byNonce.delete(old.nonce);
    const nonce = crypto.randomBytes(18).toString("base64url");
    this.pending.set(sid, { nonce, created: Date.now(), status: "pending" });
    this.byNonce.set(nonce, sid);
    const q = new URLSearchParams({
      client_id: this.clientId, redirect_uri: this.redirectUri, response_type: "code",
      scope: "openid email profile", state: nonce, prompt: "select_account",
    });
    return this.authUrl + "?" + q.toString();
  }

  // ---------------------------------------------------------------- passo 2: volta do Google
  // Devolve { status, html }. Nunca lança.
  async handleCallback(query) {
    const fail = (sid, msg, status) => {
      const p = sid && this.pending.get(sid);
      if (p) { p.status = "error"; p.msg = msg; }
      return { status: status || 400, html: page("Não foi possível entrar", "<p>" + esc(msg) + "</p><p>Volte ao jogo e tente de novo.</p>", false) };
    };
    const nonce = String((query && query.state) || "");
    const sid = this.byNonce.get(nonce);
    const p = sid ? this.pending.get(sid) : null;
    if (!p || p.status !== "pending" || Date.now() - p.created > PENDING_TTL_MS) {
      return fail(null, "Este pedido de login expirou ou já foi usado.");
    }
    this.byNonce.delete(nonce);   // o state só vale uma vez
    if (query.error) return fail(sid, "O login com o Google foi cancelado.");
    if (!query.code) return fail(sid, "Resposta inválida do Google.");
    try {
      const claims = await this._exchange(String(query.code));
      const { acc, isNew } = this._upsert(claims);
      const token = this._newToken();
      this.store.db.sessions[Auth.hash(token)] = { id: acc.id, created: Date.now(), last: Date.now() };
      this.store.touch();
      p.status = "ok"; p.token = token; p.accountId = acc.id; p.isNew = isNew;
      return { status: 200, html: page("Login concluído!", "<p>Conta: <b>" + esc(acc.name) + "</b></p><p>ID: <b>" + esc(acc.id) + "</b></p><p>Pode fechar esta aba e voltar ao jogo.</p>", true) };
    } catch (e) {
      console.error("[auth] falha no login:", e.message);
      return fail(sid, "Falha ao confirmar o login com o Google.", 502);
    }
  }

  // Troca o "code" pelos dados do Google. O id_token vem direto do Google por HTTPS com o nosso segredo,
  // então não precisa validar a assinatura (regra do próprio Google); conferimos público, emissor e validade.
  async _exchange(code) {
    const res = await this.fetch(this.tokenUrl, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: this.clientId, client_secret: this.clientSecret, redirect_uri: this.redirectUri, grant_type: "authorization_code" }).toString(),
    });
    const j = await res.json();
    if (!res.ok || !j.id_token) throw new Error("token endpoint: " + (j.error || res.status));
    const parts = String(j.id_token).split(".");
    if (parts.length !== 3) throw new Error("id_token malformado");
    const c = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (c.aud !== this.clientId) throw new Error("id_token de outro aplicativo");
    if (c.iss !== "https://accounts.google.com" && c.iss !== "accounts.google.com") throw new Error("emissor inválido");
    if (!(Number(c.exp) > Date.now() / 1000 - 30)) throw new Error("id_token vencido");
    if (!c.sub) throw new Error("id_token sem sub");
    return c;
  }

  _upsert(c) {
    const db = this.store.db;
    const sub = String(c.sub);
    let id = db.bySub[sub];
    let isNew = false;
    let acc = id ? db.accounts[id] : null;
    if (!acc) {
      isNew = true;
      id = this._newAccountId();
      const name = Auth.cleanName(c.given_name) || Auth.cleanName(c.name) || Auth.cleanName(String(c.email || "").split("@")[0]) || "Jogador";
      acc = { id, sub, email: String(c.email || ""), name, created: Date.now(), lastLogin: Date.now(), gift: "pending" };   // presente de boas-vindas: 1 skin grátis, resgatável uma única vez
      db.accounts[id] = acc;
      db.bySub[sub] = id;
    } else {
      acc.lastLogin = Date.now();
      if (c.email) acc.email = String(c.email);   // o nome NÃO é sobrescrito: o jogador pode ter trocado
    }
    return { acc, isNew };
  }

  // ---------------------------------------------------------------- passo 3: o jogo recebe a sessão
  poll(sid) {
    const p = SID_RE.test(String(sid || "")) ? this.pending.get(sid) : null;
    if (!p) return { status: "expired" };
    if (p.status === "pending") {
      if (Date.now() - p.created > PENDING_TTL_MS) { this.byNonce.delete(p.nonce); this.pending.delete(sid); return { status: "expired" }; }
      return { status: "pending" };
    }
    this.pending.delete(sid);   // entregue uma única vez
    if (p.status === "error") return { status: "error", msg: p.msg || "Falha no login." };
    const acc = this.store.db.accounts[p.accountId];
    if (!acc) return { status: "error", msg: "Conta não encontrada." };
    return { status: "ok", token: p.token, is_new: p.isNew === true, account: this.publicAccount(acc, true) };
  }

  _expirePending() {
    const now = Date.now();
    for (const [sid, p] of this.pending) {
      if (now - p.created > PENDING_TTL_MS * 2) { this.byNonce.delete(p.nonce); this.pending.delete(sid); }
    }
  }

  // ---------------------------------------------------------------- sessão
  // Síncrono (usado também pelo WebSocket do relay). Devolve a conta ou null.
  authenticate(token) {
    if (!token || typeof token !== "string" || token.length > 100) return null;
    const db = this.store.db;
    const key = Auth.hash(token);
    const s = db.sessions[key];
    if (!s) return null;
    const now = Date.now();
    const acc = db.accounts[s.id];
    if (!acc || now - s.last > SESSION_TTL_MS) { delete db.sessions[key]; this.store.touch(); return null; }
    if (now - s.last > TOUCH_EVERY_MS) { s.last = now; this.store.touch(); }
    return acc;
  }

  rename(token, rawName) {
    const acc = this.authenticate(token);
    if (!acc) return { ok: false, status: 401, msg: "Sessão inválida." };
    const name = Auth.cleanName(rawName);
    if (name.length < 2) return { ok: false, status: 400, msg: "O nome precisa ter pelo menos 2 letras." };
    acc.name = name;
    this.store.touch();
    return { ok: true, account: this.publicAccount(acc, true) };
  }

  // Presente de boas-vindas: a conta nova pode resgatar UMA skin grátis. O jogo sorteia e entrega a skin;
  // o servidor só garante que isso acontece uma única vez por conta (mesmo trocando de aparelho).
  claimGift(token) {
    const acc = this.authenticate(token);
    if (!acc) return { ok: false, status: 401, msg: "Sessão inválida." };
    if (acc.gift !== "pending") return { ok: false, status: 409, msg: "O presente de boas-vindas já foi resgatado." };
    acc.gift = "claimed";
    acc.giftAt = Date.now();
    this.store.touch();
    return { ok: true };
  }

  logout(token) {
    if (!token) return false;
    const key = Auth.hash(token);
    const had = !!this.store.db.sessions[key];
    delete this.store.db.sessions[key];
    if (had) this.store.touch();
    return had;
  }

  // Apaga a conta de vez (exigência de lojas de apps que permitem criar conta).
  deleteAccount(token) {
    const acc = this.authenticate(token);
    if (!acc) return false;
    const db = this.store.db;
    delete db.accounts[acc.id];
    delete db.bySub[acc.sub];
    for (const k of Object.keys(db.sessions)) if (db.sessions[k].id === acc.id) delete db.sessions[k];
    this.store.touch();
    return true;
  }

  sweep() {
    const now = Date.now();
    const db = this.store.db;
    let n = 0;
    for (const k of Object.keys(db.sessions)) if (now - db.sessions[k].last > SESSION_TTL_MS) { delete db.sessions[k]; n++; }
    if (n) this.store.touch();
    this._expirePending();
    for (const [k, h] of this.hits) if (now - h.start > 120000) this.hits.delete(k);
  }

  stats() { return { accounts: Object.keys(this.store.db.accounts).length, storage: this.store.backend, loginEnabled: this.enabled }; }
}

module.exports = { Auth, page };
