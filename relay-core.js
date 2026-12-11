// Núcleo do relay (sem dependências): salas de até 4 jogadores. O criador é sempre o jogador 1.
const MAX_PLAYERS = 4;
const GRACE_MS = 20000;   // tempo para quem caiu voltar à sala com o mesmo lugar
const RATE_PER_SEC = 150;
const RATE_BURST = 300;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sem 0/O/1/I para não confundir
const LIST_MAX = 30;          // máximo de salas devolvidas na lista pública
const LIST_CACHE_MS = 1000;   // a lista é recalculada no máximo 1x por segundo (vale para todos)
const PHASES = ["lobby", "loading", "playing"];

class Relay {
  // opts.authenticate(token) -> conta {id, name} ou null (síncrono). opts.requireLogin: só contas logadas criam/entram em salas.
  constructor(opts) {
    opts = opts || {};
    this.rooms = new Map(); this._listCache = []; this._listAt = -1e12;
    this.authenticate = typeof opts.authenticate === "function" ? opts.authenticate : null;
    this.requireLogin = opts.requireLogin === true;
    this.friends = opts.friends || null;   // módulo de amizades (friends.js); sem ele o relay funciona como antes
    this.online = new Map();               // id da conta -> conexões vivas dessa conta (presença online/offline)
  }

  // ---------------------------------------------------------------- presença + amigos
  // Liga a conexão a uma conta. A primeira conexão da conta = ela ficou ONLINE para os amigos.
  _bind(conn, acc) {
    if (acc && conn.presOn && conn.acc && conn.acc.id === acc.id) { conn.acc.name = acc.name; return; }   // mesma conta de novo: sem piscar offline/online
    this._unbind(conn);
    if (!acc) { conn.acc = null; return; }
    conn.acc = { id: acc.id, name: acc.name };
    let set = this.online.get(acc.id);
    if (!set) { set = new Set(); this.online.set(acc.id, set); }
    set.add(conn);
    conn.presOn = true;
    if (set.size === 1) this._presence(acc.id);
  }

  // Desliga a conexão da presença (queda ou troca de conta). A última conexão da conta = OFFLINE.
  _unbind(conn) {
    if (!conn.presOn || !conn.acc) { conn.presOn = false; return; }
    conn.presOn = false;
    const set = this.online.get(conn.acc.id);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) { this.online.delete(conn.acc.id); this._presence(conn.acc.id); }
  }

  isOnline(accId) { return this.online.has(accId); }

  // Conexões "sociais" (as que assinaram a lista de amigos) de uma conta.
  _socialConns(accId) {
    const out = [];
    const set = this.online.get(accId);
    if (set) for (const c of set) if (c.social && !c.dead) out.push(c);
    return out;
  }

  // Manda a lista de amigos atualizada para a conta (todas as conexões dela).
  pushFriends(accId) {
    if (!this.friends) return;
    const conns = this._socialConns(accId);
    if (!conns.length) return;
    const snap = Object.assign({ t: "friends" }, this.friends.snapshot(accId, (id) => this.isOnline(id)));
    for (const c of conns) c.send(snap);
  }

  // Ficou online/offline: os amigos veem a mudança na hora.
  _presence(accId) {
    if (!this.friends) return;
    for (const f of this.friends.friendIds(accId)) this.pushFriends(f);
  }

  // Nome trocado / conta apagada: atualiza a própria conta e os amigos dela.
  refreshAround(accId, otherIds) {
    this.pushFriends(accId);
    for (const f of (otherIds || (this.friends ? this.friends.friendIds(accId) : []))) this.pushFriends(f);
  }

  // Conta apagada: tira a conta das conexões abertas.
  dropAccount(accId) {
    const set = this.online.get(accId);
    if (!set) return;
    for (const c of [...set]) { c.social = false; this._bind(c, null); }
    this.online.delete(accId);
  }

  _friendReply(conn, extra) { conn.send(Object.assign({ t: "friend_result" }, extra)); }

  // Limite barato para buscas/pedidos (evita varrer nomes de jogadores em massa): `max` por `windowMs`.
  _slow(conn, key, max, windowMs, now) {
    now = now === undefined ? Date.now() : now;
    conn.slow = conn.slow || {};
    let h = conn.slow[key];
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0 }; conn.slow[key] = h; }
    h.n++;
    return h.n > max;
  }

  _friendsGate(conn) {
    if (!this.friends) return "Amigos não estão disponíveis neste servidor.";
    if (!conn.acc) return "Entre com sua conta Google para usar a lista de amigos.";
    return null;
  }

  _friendDone(conn, r, otherId) {
    this._friendReply(conn, { ok: !!r.ok, msg: r.msg || "", status: r.status || "" });
    if (r.ok) { this.pushFriends(conn.acc.id); if (otherId) this.pushFriends(otherId); }
  }

  // Trava de login (criar/entrar) e de conta repetida na mesma sala. Devolve a mensagem de erro ou null.
  _gate(conn, room) {
    if (this.requireLogin && !conn.acc) return "Faça login com sua conta Google para jogar online.";
    if (room && conn.acc) {
      for (const c of room.peers.values()) if (!c.dead && c !== conn && c.acc && c.acc.id === conn.acc.id) return "Esta conta já está nesta sala.";
    }
    return null;
  }

  _token() { let t = ""; for (let i = 0; i < 16; i++) t += ALPHABET[Math.floor(Math.random() * ALPHABET.length)]; return t; }

  _code() {
    for (let tries = 0; tries < 200; tries++) {
      let c = "";
      for (let i = 0; i < 4; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
      if (!this.rooms.has(c)) return c;
    }
    return null;
  }

  // Limite por conexão (balde de fichas): ~150 mensagens/s com rajada de 300. Excesso é descartado.
  allow(conn, now) {
    now = now === undefined ? Date.now() : now;
    if (conn.tokens === undefined) { conn.tokens = RATE_BURST; conn.tokenT = now; }
    conn.tokens = Math.min(RATE_BURST, conn.tokens + ((now - conn.tokenT) / 1000) * RATE_PER_SEC);
    conn.tokenT = now;
    if (conn.tokens < 1) { conn.dropped = (conn.dropped || 0) + 1; return false; }
    conn.tokens -= 1;
    return true;
  }

  // Texto vindo do cliente: sem caracteres de controle, aparado e com tamanho máximo.
  _clean(v, max) {
    return String(v === undefined || v === null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  }

  _int(v, lo, hi, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(lo, Math.min(hi, Math.trunc(n)));
  }

  _liveCount(room) {
    let n = 0;
    for (const c of room.peers.values()) if (!c.dead) n++;
    return n;
  }

  // Salas PÚBLICAS (as privadas nunca aparecem; só entram com o código). Abertas primeiro, depois as mais cheias.
  publicRooms(now) {
    now = now === undefined ? Date.now() : now;
    if (now - this._listAt < LIST_CACHE_MS) return this._listCache;
    const out = [];
    for (const room of this.rooms.values()) {
      const meta = room.meta;
      if (!meta.public) continue;
      const host = room.peers.get(1);
      if (!host || host.dead) continue;   // criador caiu (aguardando voltar): não é uma sala entrável agora
      out.push({ code: room.code, host: meta.host, players: this._liveCount(room), max: MAX_PLAYERS,
        diff: meta.diff, phase: meta.phase, ver: meta.ver });
    }
    const open = (r) => (r.phase === "lobby" && r.players < MAX_PLAYERS ? 0 : 1);
    out.sort((a, b) => open(a) - open(b) || b.players - a.players || (a.code < b.code ? -1 : 1));
    this._listCache = out.slice(0, LIST_MAX);
    this._listAt = now;
    return this._listCache;
  }

  stats() {
    let peers = 0, pub = 0;
    for (const room of this.rooms.values()) { peers += room.peers.size; const h = room.peers.get(1); if (room.meta.public && h && !h.dead) pub++; }
    return { rooms: this.rooms.size, publicRooms: pub, players: peers, onlineAccounts: this.online.size };
  }

  // conn = { send(obj), close(), room: null, id: 0 }
  onMessage(conn, m, now) {
    if (!m || typeof m !== "object") return;
    if (m.t !== "ping" && !this.allow(conn, now)) return;
    switch (m.t) {
      case "ping": conn.send(m.c !== undefined ? { t: "pong", c: m.c } : { t: "pong" }); return;
      case "auth": {
        // O jogo manda a sessão da conta logo ao conectar. Sem sessão válida a conexão segue como visitante.
        const acc = this.authenticate ? this.authenticate(String(m.token || "")) : null;
        this._bind(conn, acc);
        conn.send(conn.acc ? { t: "authed", ok: true, acc: conn.acc.id, name: conn.acc.name } : { t: "authed", ok: false });
        return;
      }
      case "host": {
        if (conn.room) return conn.send({ t: "error", msg: "Você já está numa sala." });
        const blocked = this._gate(conn, null);
        if (blocked) return conn.send({ t: "error", msg: blocked });
        const code = this._code();
        if (!code) return conn.send({ t: "error", msg: "Servidor cheio, tente de novo." });
        const meta = { public: m.public === true, host: this._clean(m.name, 14) || "Jogador",
          diff: this._int(m.diff, 0, 3, 1), phase: "lobby", ver: this._int(m.ver, 0, 9999, 0) };
        const room = { code, host: conn, peers: new Map(), nextId: 2, tokens: new Map(), lost: new Map(), meta };
        room.peers.set(1, conn);
        conn.room = room; conn.id = 1;
        const token = this._token(); room.tokens.set(1, token);
        this.rooms.set(code, room);
        this._listAt = -1e12;
        conn.send({ t: "hosted", code, token, acc: conn.acc ? conn.acc.id : "" });
        return;
      }
      case "join": {
        if (conn.room) return conn.send({ t: "error", msg: "Você já está numa sala." });
        const code = String(m.code || "").toUpperCase().trim();
        const room = this.rooms.get(code);
        if (!room) return conn.send({ t: "error", msg: "Sala não encontrada. Confira o código." });
        if (room.peers.size >= MAX_PLAYERS) return conn.send({ t: "error", msg: "Sala cheia (4/4)." });
        const blocked = this._gate(conn, room);
        if (blocked) return conn.send({ t: "error", msg: blocked });
        const id = room.nextId++;
        room.peers.set(id, conn);
        conn.room = room; conn.id = id;
        const token = this._token(); room.tokens.set(id, token);
        this._listAt = -1e12;
        conn.send({ t: "joined", id, token, acc: conn.acc ? conn.acc.id : "" });
        // O criador recebe o ID/nome VERIFICADOS da conta de quem entrou (o jogador não consegue fingir ser outra conta).
        room.host.send({ t: "peer_joined", id, acc: conn.acc ? conn.acc.id : "", an: conn.acc ? conn.acc.name : "" });
        return;
      }
      case "list": {
        // Quem já está numa sala não precisa da lista.
        if (conn.room) return;
        conn.send({ t: "rooms", rooms: this.publicRooms(now) });
        return;
      }
      case "meta": {
        // Só o criador publica/atualiza os dados da sala (pública/privada, dificuldade, fase).
        const room = conn.room;
        if (!room || conn.id !== 1) return;
        const meta = room.meta;
        if (typeof m.public === "boolean") meta.public = m.public;
        if (m.name !== undefined) meta.host = this._clean(m.name, 14) || meta.host;
        if (m.diff !== undefined) meta.diff = this._int(m.diff, 0, 3, meta.diff);
        if (m.ver !== undefined) meta.ver = this._int(m.ver, 0, 9999, meta.ver);
        if (PHASES.includes(m.phase)) meta.phase = m.phase;
        this._listAt = -1e12;   // a lista pública muda na hora
        return;
      }
      // ---------------------------------------------------------- amigos
      case "social": {
        // O jogo assina a lista de amigos logo que conecta (precisa estar logado).
        if (!this.friends || !conn.acc) return conn.send({ t: "friends_off", msg: this._friendsGate(conn) });
        conn.social = true;
        this.pushFriends(conn.acc.id);
        return;
      }
      case "friends": {
        if (this._friendsGate(conn) || !conn.social) return;
        this.pushFriends(conn.acc.id);
        return;
      }
      case "friend_add": {
        const blocked = this._friendsGate(conn);
        if (blocked) return this._friendReply(conn, { ok: false, msg: blocked });
        if (this._slow(conn, "add", 12, 60000, now)) return this._friendReply(conn, { ok: false, msg: "Muitas tentativas. Aguarde um minuto." });
        let id = String(m.id || "").toUpperCase().trim();
        if (!id) {
          const f = this.friends.find(m.q, conn.acc.id);
          if (f.error) return this._friendReply(conn, { ok: false, msg: f.error });
          if (f.pick) return this._friendReply(conn, { ok: false, msg: "Há vários jogadores com esse nome. Escolha um:", pick: f.pick, more: !!f.more });
          id = f.id;
        }
        const r = this.friends.request(conn.acc.id, id);
        return this._friendDone(conn, r, r.other);
      }
      case "friend_search": {
        // Busca ao digitar: devolve só contas que existem (nome ou ID). O texto volta junto para o jogo descartar respostas velhas.
        const blocked = this._friendsGate(conn);
        const q = String(m.q === undefined ? "" : m.q).slice(0, 40);
        if (blocked) return conn.send({ t: "friend_results", q, list: [], msg: blocked });
        if (this._slow(conn, "search", 60, 60000, now)) return conn.send({ t: "friend_results", q, list: [], msg: "Muitas buscas. Aguarde um instante." });
        return conn.send({ t: "friend_results", q, list: this.friends.search(q, conn.acc.id).list });
      }
      case "profile_set": {
        // O jogo publica o próprio perfil (conjunto equipado + estatísticas). Só vale para a conta logada.
        if (this._friendsGate(conn)) return;
        if (this._slow(conn, "prof", 8, 60000, now)) return;
        if (this.friends.setProfile(conn.acc.id, m)) this.refreshAround(conn.acc.id);   // trocou de conjunto: os amigos veem na hora
        return;
      }
      case "profile_get": {
        const blocked = this._friendsGate(conn);
        const id = String(m.id || "").toUpperCase().trim();
        if (blocked) return conn.send({ t: "profile", ok: false, id, msg: blocked });
        if (this._slow(conn, "profget", 40, 60000, now)) return conn.send({ t: "profile", ok: false, id, msg: "Muitas consultas. Aguarde um instante." });
        const r = this.friends.getProfile(conn.acc.id, id);
        if (r.ok) r.online = this.isOnline(id);
        return conn.send(Object.assign({ t: "profile", id }, r));
      }
      case "friend_accept": {
        const blocked = this._friendsGate(conn);
        if (blocked) return this._friendReply(conn, { ok: false, msg: blocked });
        const other = String(m.id || "").toUpperCase().trim();
        return this._friendDone(conn, this.friends.accept(conn.acc.id, other), other);
      }
      case "friend_decline": {
        const blocked = this._friendsGate(conn);
        if (blocked) return this._friendReply(conn, { ok: false, msg: blocked });
        const other = String(m.id || "").toUpperCase().trim();
        return this._friendDone(conn, this.friends.dismiss(conn.acc.id, other), other);
      }
      case "friend_remove": {
        const blocked = this._friendsGate(conn);
        if (blocked) return this._friendReply(conn, { ok: false, msg: blocked });
        const other = String(m.id || "").toUpperCase().trim();
        return this._friendDone(conn, this.friends.remove(conn.acc.id, other), other);
      }
      case "invite": {
        // Convite para a sala: quem convida precisa estar NA sala (conferido aqui), o convidado precisa ser amigo e estar online.
        const fail = (msg) => conn.send({ t: "invite_result", ok: false, to: String(m.to || ""), msg });
        const blocked = this._friendsGate(conn);
        if (blocked) return fail(blocked);
        const to = String(m.to || "").toUpperCase().trim();
        const room = this.rooms.get(String(m.code || "").toUpperCase().trim());
        if (!room) return fail("A sala não existe mais.");
        let inside = false, targetInside = false;
        for (const c of room.peers.values()) {
          if (c.dead || !c.acc) continue;
          if (c.acc.id === conn.acc.id) inside = true;
          if (c.acc.id === to) targetInside = true;
        }
        if (!inside) return fail("Você não está nessa sala.");
        if (!this.friends.areFriends(conn.acc.id, to)) return fail("Só dá para convidar quem está na sua lista de amigos.");
        if (targetInside) return fail("Esse amigo já está na sala.");
        if (room.meta.phase !== "lobby") return fail("A partida já começou.");
        if (this._liveCount(room) >= MAX_PLAYERS) return fail("Sala cheia (4/4).");
        const targets = this._socialConns(to);
        if (!targets.length) return fail("Esse amigo está offline.");
        if (this._slow(conn, "inv:" + to, 1, 4000, now)) return fail("Aguarde alguns segundos para convidar de novo.");
        if (this._slow(conn, "inv", 20, 60000, now)) return fail("Muitos convites. Aguarde um minuto.");
        const invite = { t: "invited", from: conn.acc.id, name: conn.acc.name, code: room.code,
          host: room.meta.host, diff: room.meta.diff, players: this._liveCount(room), ver: room.meta.ver };
        for (const c of targets) c.send(invite);
        conn.send({ t: "invite_result", ok: true, to, msg: "Convite enviado." });
        return;
      }
      case "leave": { this._remove(conn); return; }
      case "resume": {
        if (conn.room) return conn.send({ t: "error", msg: "Você já está numa sala." });
        const room = this.rooms.get(String(m.code || "").toUpperCase().trim());
        const id = Number(m.id) | 0;
        if (!room || !room.tokens.has(id) || room.tokens.get(id) !== String(m.token || "")) return conn.send({ t: "error", msg: "Não foi possível voltar à sala (ela acabou)." });
        const old = room.peers.get(id);
        if (old && old.acc && !conn.acc) this._bind(conn, old.acc);   // o lugar é da mesma conta (a chave da sala já foi conferida)
        if (old && old !== conn) { old.room = null; old.dead = true; if (old.close) old.close(); }
        this._listAt = -1e12;
        room.lost.delete(id);
        room.peers.set(id, conn);
        conn.room = room; conn.id = id; conn.dead = false;
        conn.send({ t: "resumed", id });
        for (const [pid, c] of room.peers) if (pid !== id && !c.dead) c.send({ t: "peer_back", id });
        return;
      }
      case "msg": {
        const room = conn.room;
        if (!room || typeof m.d !== "object") return;
        const out = { t: "msg", from: conn.id, d: m.d };
        const to = Number(m.to) | 0;
        if (to === 0) {
          for (const [id, c] of room.peers) if (id !== conn.id && !c.dead) c.send(out);
        } else {
          const target = room.peers.get(to);
          if (target && !target.dead) target.send(out);
        }
        return;
      }
    }
  }

  // Queda inesperada: o lugar fica reservado por GRACE_MS (o jogo tenta reconectar sozinho).
  onClose(conn, now) {
    this._unbind(conn);   // a conta pode ter outras conexões abertas; só fica OFFLINE quando a última cai
    const room = conn.room;
    if (!room) return;
    now = now === undefined ? Date.now() : now;
    this._listAt = -1e12;
    conn.dead = true;
    room.lost.set(conn.id, now + GRACE_MS);
    for (const [pid, c] of room.peers) if (pid !== conn.id && !c.dead) c.send({ t: "peer_lost", id: conn.id });
  }

  // Remove de vez (saída voluntária ou prazo vencido).
  _remove(conn) {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    this._drop(room, conn.id);
  }

  _drop(room, id) {
    this._listAt = -1e12;
    room.lost.delete(id); room.tokens.delete(id);
    if (id === 1) {
      for (const [pid, c] of room.peers) if (pid !== 1) { c.room = null; if (!c.dead) c.send({ t: "closed" }); if (c.close) c.close(); }
      this.rooms.delete(room.code);
    } else {
      room.peers.delete(id);
      for (const [, c] of room.peers) if (!c.dead) c.send({ t: "peer_left", id });
    }
  }

  sweep(now) {
    now = now === undefined ? Date.now() : now;
    for (const room of [...this.rooms.values()]) {
      for (const [id, until] of [...room.lost]) {
        if (now >= until && this.rooms.has(room.code)) this._drop(room, id);
      }
    }
  }
}

module.exports = { Relay, MAX_PLAYERS };
