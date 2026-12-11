// Testes de amigos, presença online/offline e convites para a sala (sem rede). Uso: node test-friends.js
const assert = require("assert");
const { Relay } = require("./relay-core");
const { Store } = require("./store");
const { Friends } = require("./friends");

const store = new Store({ memoryOnly: true });
const mk = (id, name) => { store.db.accounts[id] = { id, name, sub: "s-" + id, email: id + "@x.com" }; store.db.sessions["tok-" + id] = id; };
mk("AAAA-1111", "Ana");
mk("BBBB-2222", "Bia");
mk("CCCC-3333", "Zé");
mk("DDDD-4444", "zé");      // mesmo nome (sem diferenciar maiúsculas)
mk("EEEE-5555", "Edu");
const friends = new Friends({ store });
const relay = new Relay({ authenticate: (t) => { const id = store.db.sessions[t]; return id ? store.db.accounts[id] : null; }, friends });

let T = 1000;   // relógio simulado
function conn() {
  const c = { room: null, id: 0, acc: null, got: [], closed: false, send(o) { this.got.push(o); }, close() { this.closed = true; } };
  c.last = (t) => { for (let i = c.got.length - 1; i >= 0; i--) if (c.got[i].t === t) return c.got[i]; return null; };
  c.clear = () => { c.got = []; };
  return c;
}
const say = (c, m) => relay.onMessage(c, m, T);
function login(accId, social) {
  const c = conn();
  say(c, { t: "auth", token: "tok-" + accId });
  assert.strictEqual(c.last("authed").ok, true);
  if (social) say(c, { t: "social" });
  return c;
}
const names = (list) => list.map((x) => x.name + (x.online === undefined ? "" : x.online ? "+" : "-")).join(",");

// ---- sem login: nada de amigos
{
  const guest = conn();
  say(guest, { t: "social" });
  assert.ok(guest.last("friends_off"));
  say(guest, { t: "friend_add", q: "Ana" });
  assert.strictEqual(guest.last("friend_result").ok, false);
}

// ---- assinar a lista
const ana = login("AAAA-1111", true);
assert.deepStrictEqual(ana.last("friends").friends, []);
const bia = login("BBBB-2222", true);

// ---- buscas
assert.strictEqual(friends.find("Bia", "AAAA-1111").id, "BBBB-2222");
assert.strictEqual(friends.find("bia", "AAAA-1111").id, "BBBB-2222", "nome sem diferenciar maiúsculas");
assert.strictEqual(friends.find("BBBB-2222", "AAAA-1111").id, "BBBB-2222");
assert.strictEqual(friends.find("bbbb2222", "AAAA-1111").id, "BBBB-2222", "ID sem hífen e em minúsculas");
assert.ok(friends.find("Ana", "AAAA-1111").error, "o próprio nome");
assert.ok(friends.find("AAAA-1111", "AAAA-1111").error, "o próprio ID");
assert.ok(friends.find("Ninguém", "AAAA-1111").error);
assert.ok(friends.find("a", "AAAA-1111").error, "curto demais");
assert.strictEqual(friends.find("zé", "AAAA-1111").pick.length, 2, "nomes repetidos devolvem as opções");

// ---- pedido por NOME
ana.clear(); bia.clear();
say(ana, { t: "friend_add", q: "Bia" });
assert.strictEqual(ana.last("friend_result").ok, true);
assert.strictEqual(ana.last("friend_result").status, "sent");
assert.strictEqual(names(ana.last("friends").outgoing), "Bia");
assert.strictEqual(names(bia.last("friends").incoming), "Ana", "a Bia recebe o pedido na hora");
say(ana, { t: "friend_add", q: "BBBB-2222" });
assert.strictEqual(ana.last("friend_result").ok, false, "pedido repetido");

// ---- ainda não são amigos: convite bloqueado
const anaRoom = login("AAAA-1111", false);
say(anaRoom, { t: "host", public: false, name: "Ana", diff: 1, ver: 10 });
const code = anaRoom.last("hosted").code;
say(ana, { t: "invite", to: "BBBB-2222", code });
assert.strictEqual(ana.last("invite_result").ok, false);
assert.ok(!bia.last("invited"));

// ---- aceitar
say(bia, { t: "friend_accept", id: "AAAA-1111" });
assert.strictEqual(bia.last("friend_result").status, "friends");
assert.strictEqual(names(bia.last("friends").friends), "Ana+");
assert.strictEqual(names(ana.last("friends").friends), "Bia+");
assert.strictEqual(ana.last("friends").incoming.length + ana.last("friends").outgoing.length, 0);

// ---- presença: a Bia cai -> a Ana vê OFFLINE; volta -> ONLINE
relay.onClose(bia, T);
assert.strictEqual(names(ana.last("friends").friends), "Bia-");
const bia2 = login("BBBB-2222", true);
assert.strictEqual(names(ana.last("friends").friends), "Bia+");
assert.strictEqual(names(bia2.last("friends").friends), "Ana+");

// ---- uma 2ª conexão da mesma conta não derruba o ONLINE
const bia2room = login("BBBB-2222", false);
relay.onClose(bia2room, T);
assert.strictEqual(names(ana.last("friends").friends), "Bia+", "ainda tem uma conexão aberta");

// ---- auth repetido na mesma conexão não faz o amigo piscar offline/online
{
  const before = ana.got.filter((g) => g.t === "friends").length;
  say(bia2, { t: "auth", token: "tok-BBBB-2222" });
  assert.strictEqual(ana.got.filter((g) => g.t === "friends").length, before, "nenhuma atualização para os amigos");
  assert.strictEqual(names(ana.last("friends").friends), "Bia+");
}

// ---- convite
bia2.clear();
say(ana, { t: "invite", to: "BBBB-2222", code });
assert.strictEqual(ana.last("invite_result").ok, true);
const inv = bia2.last("invited");
assert.ok(inv);
assert.strictEqual(inv.code, code);
assert.strictEqual(inv.from, "AAAA-1111");
assert.strictEqual(inv.name, "Ana");
assert.strictEqual(inv.players, 1);
assert.strictEqual(inv.ver, 10);
say(ana, { t: "invite", to: "BBBB-2222", code });
assert.strictEqual(ana.last("invite_result").ok, false, "mesmo convite em menos de 4 s");
T += 5000;

// convite com sala inventada / de outra pessoa
say(ana, { t: "invite", to: "BBBB-2222", code: "ZZZZ" });
assert.strictEqual(ana.last("invite_result").ok, false);
const edu = login("EEEE-5555", true);
say(edu, { t: "invite", to: "BBBB-2222", code });
assert.strictEqual(edu.last("invite_result").ok, false, "quem não está na sala não convida");

// a Bia entra pela sala (como o jogo faz) e não pode ser convidada de novo
const biaRoom = login("BBBB-2222", false);
say(biaRoom, { t: "join", code });
assert.ok(biaRoom.last("joined"));
T += 5000;
say(ana, { t: "invite", to: "BBBB-2222", code });
assert.strictEqual(ana.last("invite_result").ok, false);
assert.ok(/já está/.test(ana.last("invite_result").msg));

// partida iniciada: não convida
say(anaRoom, { t: "meta", phase: "playing" });
mk("FFFF-6666", "Fê");
const fe = login("FFFF-6666", true);
say(fe, { t: "friend_add", q: "Ana" }); say(ana, { t: "friend_accept", id: "FFFF-6666" });
T += 5000;
say(ana, { t: "invite", to: "FFFF-6666", code });
assert.ok(/começou/.test(ana.last("invite_result").msg));
say(anaRoom, { t: "meta", phase: "lobby" });

// amigo offline não recebe
relay.onClose(fe, T);
T += 5000;
say(ana, { t: "invite", to: "FFFF-6666", code });
assert.ok(/offline/.test(ana.last("invite_result").msg));

// ---- pedido cruzado (os dois se adicionam) vira amizade; recusar e cancelar
const edu2 = login("EEEE-5555", true);
say(edu2, { t: "friend_add", q: "Ana" });
assert.strictEqual(names(ana.last("friends").incoming), "Edu");
say(ana, { t: "friend_decline", id: "EEEE-5555" });
assert.strictEqual(ana.last("friends").incoming.length, 0);
assert.strictEqual(edu2.last("friends").outgoing.length, 0, "recusado some do outro lado");
say(edu2, { t: "friend_add", q: "Ana" });
say(edu2, { t: "friend_decline", id: "AAAA-1111" });   // cancelar o que enviou
assert.strictEqual(ana.last("friends").incoming.length, 0);
say(edu2, { t: "friend_add", q: "Ana" });
say(ana, { t: "friend_add", q: "EEEE-5555" });         // ela também adiciona -> vira amizade na hora
assert.strictEqual(ana.last("friend_result").status, "friends");

// ---- nome repetido devolve opções e dá para escolher por ID
say(ana, { t: "friend_add", q: "Zé" });
const r = ana.last("friend_result");
assert.strictEqual(r.ok, false);
assert.strictEqual(r.pick.length, 2);
say(ana, { t: "friend_add", id: r.pick[0].id });
assert.strictEqual(ana.last("friend_result").ok, true);

// ---- remover (some dos dois lados)
say(ana, { t: "friend_remove", id: "EEEE-5555" });
assert.ok(!ana.last("friends").friends.some((f) => f.id === "EEEE-5555"));
assert.ok(!edu2.last("friends").friends.some((f) => f.id === "AAAA-1111"));
assert.strictEqual(friends.areFriends("AAAA-1111", "EEEE-5555"), false);

// ---- nome novo aparece para os amigos; conta apagada some das listas
store.db.accounts["BBBB-2222"].name = "Beatriz";
relay.refreshAround("BBBB-2222");
assert.ok(ana.last("friends").friends.some((f) => f.name === "Beatriz"));
const affected = friends.purge("BBBB-2222");
delete store.db.accounts["BBBB-2222"];
relay.dropAccount("BBBB-2222");
for (const id of affected) relay.pushFriends(id);
assert.ok(!ana.last("friends").friends.some((f) => f.id === "BBBB-2222"));
assert.strictEqual(friends.areFriends("AAAA-1111", "BBBB-2222"), false);
assert.strictEqual(relay.isOnline("BBBB-2222"), false);

// ---- busca ao digitar: só contas existentes, sem a própria conta
{
  const s1 = friends.search("be", "AAAA-1111").list;
  assert.ok(!s1.some((x) => x.id === "AAAA-1111"));
  say(ana, { t: "friend_search", q: "zé" });
  const r1 = ana.last("friend_results");
  assert.strictEqual(r1.q, "zé");
  assert.strictEqual(r1.list.length, 2, "as duas contas Zé");
  say(ana, { t: "friend_search", q: "ed" });
  assert.deepStrictEqual(ana.last("friend_results").list.map((x) => x.name), ["Edu"], "começa com");
  say(ana, { t: "friend_search", q: "du" });
  assert.strictEqual(ana.last("friend_results").list.length, 0, "2 letras só pegam o começo do nome");
  say(ana, { t: "friend_search", q: "dud" });
  assert.strictEqual(ana.last("friend_results").list.length, 0);
  say(ana, { t: "friend_search", q: "eeee" });
  assert.deepStrictEqual(ana.last("friend_results").list.map((x) => x.id), ["EEEE-5555"], "ID parcial (4+)");
  say(ana, { t: "friend_search", q: "EEEE-5555" });
  assert.strictEqual(ana.last("friend_results").list[0].id, "EEEE-5555");
  say(ana, { t: "friend_search", q: "xyzxyz" });
  assert.strictEqual(ana.last("friend_results").list.length, 0, "conta que não existe não aparece");
  say(ana, { t: "friend_search", q: "a" });
  assert.strictEqual(ana.last("friend_results").list.length, 0, "1 letra não busca");
  const guest2 = conn();
  say(guest2, { t: "friend_search", q: "ed" });
  assert.strictEqual(guest2.last("friend_results").list.length, 0, "sem login não busca");
  assert.ok(guest2.last("friend_results").msg);
  // limite de buscas por minuto
  const sp = login("EEEE-5555", true);
  let cut = 0;
  for (let i = 0; i < 80; i++) { say(sp, { t: "friend_search", q: "ana" + i }); if (sp.last("friend_results").msg) cut++; }
  assert.ok(cut > 0, "buscas em excesso são barradas");
}

// ---- perfil: publicar e ver (só amigos)
{
  say(ana, { t: "profile_set", set: "sakura_templo", stats: { level: 7, wins: 3, deaths: 12.9, kills: -5, bosses: "x", evil: 1 } });
  say(ana, { t: "profile_get", id: "AAAA-1111" });
  const mine = ana.last("profile");
  assert.strictEqual(mine.ok, true);
  assert.strictEqual(mine.set, "sakura_templo");
  assert.deepStrictEqual([mine.stats.level, mine.stats.wins, mine.stats.deaths, mine.stats.kills, mine.stats.bosses], [7, 3, 12, 0, 0], "números limpos; lixo vira 0");
  assert.strictEqual(mine.stats.evil, undefined, "campos desconhecidos são descartados");
  say(ana, { t: "profile_set", set: "../../etc", stats: {} });
  say(ana, { t: "profile_get", id: "AAAA-1111" });
  assert.strictEqual(ana.last("profile").set, "", "id de conjunto inválido vira vazio");
  say(ana, { t: "profile_set", set: "kabuto_carmesim", stats: { level: 9 } });
  // quem não é amigo não vê
  const fe2 = login("FFFF-6666", true);
  say(fe2, { t: "profile_get", id: "AAAA-1111" });
  assert.strictEqual(fe2.last("profile").ok, true, "a Fê é amiga da Ana");
  const eduX = login("EEEE-5555", true);
  say(eduX, { t: "friend_remove", id: "AAAA-1111" });
  say(eduX, { t: "profile_get", id: "AAAA-1111" });
  assert.strictEqual(eduX.last("profile").ok, false, "não amigo não vê o perfil");
  say(eduX, { t: "profile_get", id: "ZZZZ-0000" });
  assert.strictEqual(eduX.last("profile").ok, false);
  // o conjunto aparece na lista de amigos e é atualizado na hora
  assert.strictEqual(fe2.last("friends").friends.find((f) => f.id === "AAAA-1111").set, "kabuto_carmesim");
  const before = fe2.got.filter((g) => g.t === "friends").length;
  say(ana, { t: "profile_set", set: "torii_nevoa", stats: { level: 9 } });
  assert.ok(fe2.got.filter((g) => g.t === "friends").length > before, "amigos recebem a lista nova");
  assert.strictEqual(fe2.last("friends").friends.find((f) => f.id === "AAAA-1111").set, "torii_nevoa");
  // sem login não publica nem vê
  const g3 = conn();
  say(g3, { t: "profile_get", id: "AAAA-1111" });
  assert.strictEqual(g3.last("profile").ok, false);
  // conta sem perfil publicado
  say(fe2, { t: "profile_get", id: "FFFF-6666" });
  assert.strictEqual(fe2.last("profile").empty, true);
}

// ---- limite de buscas (anti varredura de nomes)
let blocked = 0;
for (let i = 0; i < 30; i++) { say(edu2, { t: "friend_add", q: "Fulano" + i }); if (/Muitas tentativas/.test(edu2.last("friend_result").msg)) blocked++; }
assert.ok(blocked > 0, "buscas em excesso são barradas");

// ---- limite de amigos
{
  const s2 = new Store({ memoryOnly: true });
  const f2 = new Friends({ store: s2 });
  s2.db.accounts.ME = { id: "ME", name: "Eu" };
  for (let i = 0; i < 51; i++) s2.db.accounts["U" + i] = { id: "U" + i, name: "U" + i };
  for (let i = 0; i < 50; i++) { assert.ok(f2.request("ME", "U" + i).ok); assert.ok(f2.accept("U" + i, "ME").ok); }
  const full = f2.request("ME", "U50");
  assert.strictEqual(full.ok, false);
  assert.ok(/cheia/.test(full.msg));
}

// ---- o relay continua funcionando sem o módulo de amigos
{
  const plain = new Relay({});
  const c = conn();
  plain.onMessage(c, { t: "social" });
  assert.ok(c.last("friends_off"));
  plain.onMessage(c, { t: "host", public: false, name: "X", diff: 1, ver: 10 });
  assert.ok(c.last("hosted"));
}

console.log("test-friends.js: tudo certo");
