// Testes das contas Google (sem internet: o Google é simulado). Uso: node test-auth.js
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { createApp } = require("./app");
const { Store } = require("./store");
const { Relay } = require("./relay-core");

const CLIENT_ID = "teste.apps.googleusercontent.com";
const jwt = (claims) => "x." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".y";
let nextClaims = null;   // o que o "Google" devolve na próxima troca de code
const fakeFetch = async (url, init) => {
  if (String(url).startsWith("https://oauth2.googleapis.com/token")) {
    assert.ok(String(init.body).includes("grant_type=authorization_code"));
    assert.ok(String(init.body).includes("client_secret=segredo"));
    return { ok: true, status: 200, json: async () => ({ id_token: jwt(nextClaims) }) };
  }
  throw new Error("fetch inesperado: " + url);
};
const claims = (sub, extra) => Object.assign({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, exp: Math.floor(Date.now() / 1000) + 3600, email: sub + "@gmail.com", given_name: "Maria Eduarda Silva Santos" }, extra || {});
const env = { GOOGLE_CLIENT_ID: CLIENT_ID, GOOGLE_CLIENT_SECRET: "segredo", PUBLIC_URL: "https://relay.exemplo.com" };

async function main() {
  const store = new Store({ memoryOnly: true });
  const app = await createApp({ env, fetch: fakeFetch, store });
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  const get = (p, h) => fetch(base + p, { headers: h || {}, redirect: "manual" });
  const post = (p, body, h) => fetch(base + p, { method: "POST", headers: Object.assign({ "Content-Type": "application/json" }, h || {}), body: JSON.stringify(body || {}) });
  const login = async (sub, extra) => {   // faz o fluxo inteiro e devolve {token, account, is_new}
    const sid = "S" + Math.random().toString(36).slice(2).padEnd(24, "x");
    const st = await get("/auth/google/start?s=" + sid);
    assert.strictEqual(st.status, 302);
    const loc = new URL(st.headers.get("location"));
    assert.strictEqual(loc.origin + loc.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.strictEqual(loc.searchParams.get("client_id"), CLIENT_ID);
    assert.strictEqual(loc.searchParams.get("redirect_uri"), "https://relay.exemplo.com/auth/google/callback");
    assert.strictEqual((await (await get("/auth/poll?s=" + sid)).json()).status, "pending");
    nextClaims = claims(sub, extra);
    const cb = await get("/auth/google/callback?code=abc&state=" + loc.searchParams.get("state"));
    assert.strictEqual(cb.status, 200);
    const html = await cb.text();
    const out = await (await get("/auth/poll?s=" + sid)).json();
    assert.strictEqual(out.status, "ok");
    assert.ok(html.includes(out.account.id));
    assert.strictEqual((await (await get("/auth/poll?s=" + sid)).json()).status, "expired", "a sessão só pode ser entregue uma vez");
    return { sid, state: loc.searchParams.get("state"), out };
  };

  // ---- configuração
  const cfg = await (await get("/auth/config")).json();
  assert.deepStrictEqual(cfg, { enabled: true, require_login: true });
  assert.strictEqual((await get("/auth/google/start?s=curto")).status, 400);

  // ---- cadastro (1º login cria a conta) e login (2º login reaproveita)
  const a1 = await login("sub-ana");
  assert.strictEqual(a1.out.is_new, true);
  assert.ok(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(a1.out.account.id), "formato do ID: " + a1.out.account.id);
  assert.strictEqual(a1.out.account.name, "Maria Eduarda");   // 14 letras no máximo
  assert.strictEqual(a1.out.account.email, "s***@gmail.com");
  const a2 = await login("sub-ana");
  assert.strictEqual(a2.out.is_new, false);
  assert.strictEqual(a2.out.account.id, a1.out.account.id, "mesma pessoa = mesmo ID");
  assert.notStrictEqual(a2.out.token, a1.out.token);
  const b1 = await login("sub-bia", { given_name: undefined, name: "Beatriz" });
  assert.notStrictEqual(b1.out.account.id, a1.out.account.id, "cada conta tem seu ID");
  assert.strictEqual(b1.out.account.name, "Beatriz");

  // ---- state só vale uma vez; credenciais de outro app são recusadas
  const replay = await get("/auth/google/callback?code=abc&state=" + a1.state);
  assert.strictEqual(replay.status, 400);
  {
    const sid = "R" + "z".repeat(25);
    const loc = new URL((await get("/auth/google/start?s=" + sid)).headers.get("location"));
    nextClaims = claims("sub-x", { aud: "outro-app" });
    const cb = await get("/auth/google/callback?code=abc&state=" + loc.searchParams.get("state"));
    assert.strictEqual(cb.status, 502);
    assert.strictEqual((await (await get("/auth/poll?s=" + sid)).json()).status, "error");
    assert.strictEqual(Object.keys(store.db.accounts).length, 2, "login recusado não cria conta");
  }
  {
    const sid = "C" + "z".repeat(25);
    const loc = new URL((await get("/auth/google/start?s=" + sid)).headers.get("location"));
    const cb = await get("/auth/google/callback?error=access_denied&state=" + loc.searchParams.get("state"));
    assert.strictEqual(cb.status, 400);
    assert.strictEqual((await (await get("/auth/poll?s=" + sid)).json()).status, "error");
  }

  // ---- /me, renomear, sair, apagar
  const H = (t) => ({ Authorization: "Bearer " + t });
  assert.strictEqual((await get("/auth/me", H("lixo"))).status, 401);
  const me = await (await get("/auth/me", H(a1.out.token))).json();
  assert.strictEqual(me.account.id, a1.out.account.id);
  assert.strictEqual((await post("/auth/rename", { name: "x" }, H(a1.out.token))).status, 400);
  const rn = await (await post("/auth/rename", { name: "  Ana\u0007<b>  Lua " }, H(a1.out.token))).json();
  assert.strictEqual(rn.account.name, "Anab Lua");
  const a3 = await login("sub-ana");
  assert.strictEqual(a3.out.account.name, "Anab Lua", "o nome escolhido não é sobrescrito pelo Google");
  assert.strictEqual((await post("/auth/logout", {}, H(a3.out.token))).status, 200);
  assert.strictEqual((await get("/auth/me", H(a3.out.token))).status, 401);
  assert.strictEqual((await get("/auth/me", H(a1.out.token))).status, 200, "sair de um aparelho não derruba os outros");
  assert.strictEqual((await post("/auth/delete", {}, H(b1.out.token))).status, 200);
  assert.strictEqual((await get("/auth/me", H(b1.out.token))).status, 401);
  assert.strictEqual(Object.keys(store.db.accounts).length, 1);
  const b2 = await login("sub-bia", { given_name: undefined, name: "Beatriz" });
  assert.strictEqual(b2.out.is_new, true, "conta apagada começa do zero");

  // ---- presente de boas-vindas: só conta NOVA, resgatável uma vez
  const g1 = await login("sub-gift");
  assert.strictEqual(g1.out.is_new, true);
  assert.strictEqual(g1.out.account.gift, true, "conta nova chega com o presente pendente");
  assert.strictEqual((await (await get("/auth/me", H(g1.out.token))).json()).account.gift, true, "continua pendente até resgatar");
  assert.strictEqual((await post("/auth/gift/claim", {})).status, 401, "sem login não resgata");
  assert.strictEqual((await post("/auth/gift/claim", {}, H(g1.out.token))).status, 200);
  assert.strictEqual((await post("/auth/gift/claim", {}, H(g1.out.token))).status, 409, "só uma vez");
  assert.strictEqual((await (await get("/auth/me", H(g1.out.token))).json()).account.gift, false);
  const g2 = await login("sub-gift");   // entra de novo (outro aparelho): continua resgatado
  assert.strictEqual(g2.out.account.gift, false);
  assert.strictEqual((await post("/auth/gift/claim", {}, H(g2.out.token))).status, 409);
  const oldAcc = Object.values(store.db.accounts).find((x) => x.sub === "sub-ana");
  assert.ok(oldAcc);
  delete oldAcc.gift;   // simula uma conta criada ANTES do presente existir: não ganha nada
  const aOld = await login("sub-ana");
  assert.strictEqual(aOld.out.account.gift, false);
  assert.strictEqual((await post("/auth/gift/claim", {}, H(aOld.out.token))).status, 409);

  // ---- sem credenciais do Google o servidor continua funcionando como antes
  const off = await createApp({ env: {}, fetch: fakeFetch, store: new Store({ memoryOnly: true }) });
  assert.strictEqual(off.requireLogin, false);
  assert.strictEqual(off.auth.enabled, false);

  // ---- relay: login obrigatório, ID verificado, conta repetida, reconexão
  const mk = () => ({ room: null, id: 0, acc: null, out: [], closed: false, send(o) { this.out.push(o); }, close() { this.closed = true; } });
  const last = (c) => c.out[c.out.length - 1];
  const r = app.relay;
  const h = mk();
  r.onMessage(h, { t: "host" });
  assert.ok(last(h).msg.includes("login"), "visitante não cria sala");
  r.onMessage(h, { t: "auth", token: "lixo" });
  assert.deepStrictEqual(last(h), { t: "authed", ok: false });
  r.onMessage(h, { t: "auth", token: a3.out.token });   // sessão encerrada
  assert.strictEqual(last(h).ok, false);
  r.onMessage(h, { t: "auth", token: a1.out.token });
  assert.strictEqual(last(h).ok, true); assert.strictEqual(last(h).acc, a1.out.account.id);
  r.onMessage(h, { t: "host", name: "Ana" });
  assert.strictEqual(last(h).t, "hosted"); assert.strictEqual(last(h).acc, a1.out.account.id);
  const code = last(h).code;
  const g = mk(); r.onMessage(g, { t: "join", code });
  assert.ok(last(g).msg.includes("login"), "visitante não entra");
  const j = mk(); r.onMessage(j, { t: "auth", token: b2.out.token }); r.onMessage(j, { t: "join", code });
  assert.strictEqual(last(j).t, "joined");
  const pj = last(h);
  assert.strictEqual(pj.t, "peer_joined"); assert.strictEqual(pj.acc, b2.out.account.id); assert.strictEqual(pj.an, "Beatriz");
  const dup = mk(); r.onMessage(dup, { t: "auth", token: b2.out.token }); r.onMessage(dup, { t: "join", code });
  assert.ok(last(dup).msg.includes("já está"), "mesma conta não ocupa dois lugares");
  const dup2 = mk(); r.onMessage(dup2, { t: "auth", token: a1.out.token }); r.onMessage(dup2, { t: "join", code });
  assert.ok(last(dup2).msg.includes("já está"), "criador também não entra de novo");
  // queda e volta: o lugar continua sendo da mesma conta
  const jid = last(j).id, jtoken = last(j).token;
  r.onClose(j);
  const j2 = mk(); r.onMessage(j2, { t: "resume", code, id: jid, token: jtoken });
  assert.strictEqual(last(j2).t, "resumed"); assert.strictEqual(j2.acc.id, b2.out.account.id);

  // relay sem exigência de login (servidor antigo/sem Google) segue igual
  const open = new Relay();
  const o = mk(); open.onMessage(o, { t: "host" }); assert.strictEqual(last(o).t, "hosted"); assert.strictEqual(last(o).acc, "");

  // ---- armazenamento: arquivo e Upstash
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sino-"));
  const s1 = new Store({ dataDir: dir, redisUrl: "", redisToken: "" });
  await s1.load();
  s1.db.accounts["AAAA-BBBB"] = { id: "AAAA-BBBB", sub: "s", name: "N" }; s1.db.bySub.s = "AAAA-BBBB";
  s1.touch(); await s1.flush();
  const s2 = new Store({ dataDir: dir, redisUrl: "", redisToken: "" });
  await s2.load();
  assert.strictEqual(s2.db.accounts["AAAA-BBBB"].name, "N");
  assert.ok(!fs.existsSync(path.join(dir, "accounts.json.tmp")));
  fs.writeFileSync(path.join(dir, "accounts.json"), "{quebrado");
  await assert.rejects(() => new Store({ dataDir: dir, redisUrl: "", redisToken: "" }).load(), "arquivo corrompido não pode virar banco vazio");
  let kv = null;
  const fakeRedis = async (url, init) => {
    assert.strictEqual(init.headers.Authorization, "Bearer tok");
    if (String(url).includes("/set/")) { kv = init.body; return { ok: true, status: 200, json: async () => ({ result: "OK" }) }; }
    return { ok: true, status: 200, json: async () => ({ result: kv }) };
  };
  const u1 = new Store({ redisUrl: "https://redis.exemplo.io/", redisToken: "tok", fetch: fakeRedis });
  assert.strictEqual(u1.backend, "upstash");
  await u1.load(); u1.db.accounts["CCCC-DDDD"] = { id: "CCCC-DDDD", name: "U" }; u1.touch(); await u1.flush();
  const u2 = new Store({ redisUrl: "https://redis.exemplo.io", redisToken: "tok", fetch: fakeRedis });
  await u2.load();
  assert.strictEqual(u2.db.accounts["CCCC-DDDD"].name, "U");

  server.close();
  console.log("test-auth.js: TUDO OK");
}
main().catch((e) => { console.error(e); process.exit(1); });
