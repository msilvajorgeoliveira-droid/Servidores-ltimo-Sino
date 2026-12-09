const assert = require("assert");
const { Relay } = require("./relay-core");
const r = new Relay();
const mk = () => { const c = { room: null, id: 0, out: [], closed: false, send(o){ this.out.push(o); }, close(){ this.closed = true; } }; return c; };
const last = (c) => c.out[c.out.length - 1];
const h = mk(); r.onMessage(h, { t: "host" });
assert.strictEqual(last(h).t, "hosted"); const code = last(h).code; assert.strictEqual(code.length, 4);
const a = mk(), b = mk(), c = mk(), d = mk();
r.onMessage(a, { t: "join", code: code.toLowerCase() }); assert.strictEqual(last(a).id, 2); assert.strictEqual(last(h).t, "peer_joined");
r.onMessage(b, { t: "join", code }); assert.strictEqual(last(b).id, 3);
r.onMessage(c, { t: "join", code }); assert.strictEqual(last(c).id, 4);
r.onMessage(d, { t: "join", code }); assert.strictEqual(last(d).t, "error"); // 5º jogador
r.onMessage(d, { t: "join", code: "ZZZZ" }); assert.strictEqual(last(d).msg.includes("não encontrada"), true);
// mensagem direta e broadcast
r.onMessage(a, { t: "msg", to: 1, d: { m: "hello" } }); assert.strictEqual(last(h).from, 2);
const before = b.out.length;
r.onMessage(h, { t: "msg", to: 0, d: { m: "sync" } });
assert.strictEqual(a.out.length > 0 && last(a).d.m, "sync"); assert.strictEqual(b.out.length, before + 1);
assert.notStrictEqual(last(h).d && last(h).d.m, "sync"); // host não recebe o próprio broadcast
// mensagens da máquina de reviver usam o mesmo canal privado + broadcast do jogo
r.onMessage(a, { t: "msg", to: 1, d: { m: "revive_contribute_request", a: { amount: 10, coins: 10 } } });
assert.strictEqual(last(h).from, 2); assert.strictEqual(last(h).d.m, "revive_contribute_request");
r.onMessage(h, { t: "msg", to: 0, d: { m: "revive_progress", a: { coins: 10 } } });
assert.strictEqual(last(a).d.m, "revive_progress"); assert.strictEqual(last(c).d.a.coins, 10);
// votação de derrota: clientes enviam voto/menu ao host e recebem atualização/resultado.
r.onMessage(a, { t: "msg", to: 1, d: { m: "defeat_vote_request", a: { choice: "retry" } } });
assert.strictEqual(last(h).from, 2); assert.strictEqual(last(h).d.m, "defeat_vote_request");
r.onMessage(h, { t: "msg", to: 0, d: { m: "defeat_vote_update", a: { votes: 1, players: 3 } } });
assert.strictEqual(last(a).d.m, "defeat_vote_update"); assert.strictEqual(last(c).d.a.votes, 1);
r.onMessage(b, { t: "msg", to: 1, d: { m: "defeat_menu_request", a: {} } });
assert.strictEqual(last(h).from, 3); assert.strictEqual(last(h).d.m, "defeat_menu_request");
r.onMessage(h, { t: "msg", to: 0, d: { m: "defeat_retry", a: { seed: 12345 } } });
assert.strictEqual(last(a).d.m, "defeat_retry"); assert.strictEqual(last(c).d.a.seed, 12345);
r.onMessage(h, { t: "msg", to: 0, d: { m: "defeat_return_menu", a: {} } });
assert.strictEqual(last(a).d.m, "defeat_return_menu");
// progressão cooperativa: portas secretas, salas limpas, snapshots e troca de andar.
for (const message of ["secret_unlock_request", "secret_link_opened", "room_cleared", "world_progress_snapshot", "stage_advance_request", "stage_advance", "final_path_request", "final_path_chosen"]) {
  const previous = a.out.length;
  r.onMessage(h, { t: "msg", to: 0, d: { m: message, a: { stage: 2 } } });
  assert.strictEqual(a.out.length, previous + 1, `broadcast não encaminhou ${message}`);
  assert.strictEqual(last(a).d.m, message);
}
r.onMessage(a, { t: "msg", to: 1, d: { m: "stage_advance_request", a: { stage: 2 } } });
assert.strictEqual(last(h).d.m, "stage_advance_request");
// efeitos visuais de jogadores (tiros/habilidades): cliente -> host -> todos os outros.
r.onMessage(a, { t: "msg", to: 1, d: { m: "player_event_up", a: { k: "shot", dx: 1, dy: 0 } } });
assert.strictEqual(last(h).from, 2); assert.strictEqual(last(h).d.m, "player_event_up");
{
  const bBefore = b.out.length, cBefore = c.out.length;
  r.onMessage(h, { t: "msg", to: 0, d: { m: "player_event", a: { id: 2, k: "fx", m: "ability_burst" } } });
  assert.strictEqual(c.out.length, cBefore + 1); assert.strictEqual(last(c).d.m, "player_event");
}
// ping devolve o carimbo de tempo (o jogo mede a latência com ele)
r.onMessage(a, { t: "ping", c: 12345 }); assert.strictEqual(last(a).t, "pong"); assert.strictEqual(last(a).c, 12345);
// saída de cliente
r.onMessage(b, { t: "leave" }); assert.strictEqual(last(h).t, "peer_left"); assert.strictEqual(last(h).id, 3);
// vaga liberada permite entrar de novo
const e = mk(); r.onMessage(e, { t: "join", code }); assert.strictEqual(last(e).t, "joined");
// limite de mensagens: rajada além do balde é descartada e o balde recarrega com o tempo
const T0 = Date.now() + 10;
{
  const n0 = h.out.length;
  for (let i = 0; i < 400; i++) r.onMessage(e, { t: "msg", to: 1, d: { m: "spam" } }, T0);
  assert.ok(h.out.length - n0 <= 300 && e.dropped > 0);
  const n1 = h.out.length; r.onMessage(e, { t: "msg", to: 1, d: { m: "ok" } }, T0 + 3000); assert.strictEqual(h.out.length, n1 + 1);
}
// queda e retorno: o lugar é reservado, o jogador volta com o token e o prazo vencido libera a vaga
{
  const tok = last(e) && e.out.find(o => o.t === "joined").token, eid = e.id;
  const T1 = Date.now();
  r.onClose(e, T1); assert.strictEqual(last(h).t, "peer_lost");
  const e2 = mk(); r.onMessage(e2, { t: "resume", code, id: eid, token: "ERRADO" }); assert.strictEqual(last(e2).t, "error");
  r.onMessage(e2, { t: "resume", code, id: eid, token: tok }); assert.strictEqual(last(e2).t, "resumed"); assert.strictEqual(last(h).t, "peer_back");
  r.onClose(e2, T1); r.sweep(T1 + 21000); assert.strictEqual(last(h).t, "peer_left"); assert.strictEqual(last(h).id, eid);
}
// host sai: todos fechados e sala removida
r.onMessage(h, { t: "leave" }); assert.strictEqual(last(a).t, "closed"); assert.strictEqual(a.closed, true); assert.strictEqual(r.rooms.size, 0);
// ---- V74: salas públicas / privadas e lista de salas online
{
  const R = new Relay();
  const T = Date.now();
  const pub = mk(), priv = mk(), legacy = mk(), viewer = mk();
  R.onMessage(pub, { t: "host", public: true, name: "Ana\u0007\nBeatriz-com-nome-muito-longo", diff: 2, ver: 10 }, T);
  const pubCode = last(pub).code;
  R.onMessage(priv, { t: "host", public: false, name: "Segredo", diff: 1, ver: 10 }, T);
  const privCode = last(priv).code;
  R.onMessage(legacy, { t: "host" }, T);   // cliente antigo: sem campo "public" => privada
  const legacyCode = last(legacy).code;
  // lista: só a pública aparece (e o nome é limpo/cortado)
  R.onMessage(viewer, { t: "list" }, T + 10);
  assert.strictEqual(last(viewer).t, "rooms");
  assert.strictEqual(last(viewer).rooms.length, 1);
  const row = last(viewer).rooms[0];
  assert.strictEqual(row.code, pubCode); assert.strictEqual(row.players, 1); assert.strictEqual(row.max, 4);
  assert.strictEqual(row.diff, 2); assert.strictEqual(row.phase, "lobby"); assert.strictEqual(row.ver, 10);
  assert.ok(row.host.length <= 14 && !/[\u0000-\u001f]/.test(row.host));
  // privadas continuam acessíveis pelo código
  const guest = mk(); R.onMessage(guest, { t: "join", code: privCode }, T + 20); assert.strictEqual(last(guest).t, "joined");
  const guest2 = mk(); R.onMessage(guest2, { t: "join", code: legacyCode }, T + 20); assert.strictEqual(last(guest2).t, "joined");
  // entrar numa pública atualiza a contagem (cache expira com a mudança)
  const g3 = mk(); R.onMessage(g3, { t: "join", code: pubCode }, T + 30);
  R.onMessage(viewer, { t: "list" }, T + 40); assert.strictEqual(last(viewer).rooms[0].players, 2);
  // só o criador muda os dados; cliente comum é ignorado
  R.onMessage(g3, { t: "meta", public: false }, T + 50);
  R.onMessage(viewer, { t: "list" }, T + 60); assert.strictEqual(last(viewer).rooms.length, 1);
  R.onMessage(priv, { t: "meta", public: true, diff: 3, phase: "lobby" }, T + 70);
  R.onMessage(viewer, { t: "list" }, T + 80);
  assert.strictEqual(last(viewer).rooms.length, 2);
  assert.strictEqual(last(viewer).rooms.find(x => x.code === privCode).diff, 3);
  // partida em andamento: continua listada, mas depois das salas abertas
  R.onMessage(pub, { t: "meta", phase: "playing" }, T + 90);
  R.onMessage(viewer, { t: "list" }, T + 100);
  assert.strictEqual(last(viewer).rooms[0].code, privCode); assert.strictEqual(last(viewer).rooms[1].phase, "playing");
  // valores inválidos não quebram
  R.onMessage(pub, { t: "meta", diff: "abc", phase: "xyz", public: "sim" }, T + 110);
  R.onMessage(viewer, { t: "list" }, T + 120); assert.strictEqual(last(viewer).rooms.find(x => x.code === pubCode).phase, "playing");
  // tirar da lista: voltar a ser privada
  R.onMessage(priv, { t: "meta", public: false }, T + 130);
  R.onMessage(viewer, { t: "list" }, T + 140); assert.strictEqual(last(viewer).rooms.length, 1);
  // criador caído (aguardando voltar) não aparece; sala encerrada some
  R.onClose(pub, T + 150);
  R.onMessage(viewer, { t: "list" }, T + 160); assert.strictEqual(last(viewer).rooms.length, 0);
  // cache: duas consultas dentro de 1 s sem mudança devolvem o mesmo resultado
  const v2 = mk(); R.onMessage(v2, { t: "list" }, T + 2000); const l1 = last(v2).rooms;
  R.onMessage(v2, { t: "list" }, T + 2200); assert.strictEqual(last(v2).rooms, l1);
  // quem está numa sala não recebe lista
  const n = guest.out.length; R.onMessage(guest, { t: "list" }, T + 3000); assert.strictEqual(guest.out.length, n);
  assert.strictEqual(R.stats().publicRooms, 0);
}
console.log("relay: todos os testes passaram");
