// Amizades do "O Último Sino". Sem dependências.
//
// Dados (dentro do mesmo banco das contas, store.db.social):
//   social[idDaConta] = { friends: [ids], incoming: [ids], outgoing: [ids] }
//   friends  = amigos confirmados (a relação é sempre dos dois lados)
//   incoming = pedidos que EU recebi e ainda não respondi
//   outgoing = pedidos que EU enviei e ainda não foram respondidos
//
// Adicionar alguém = enviar um PEDIDO. A pessoa precisa aceitar (assim ninguém recebe convite de estranhos).
// Se os dois se adicionarem ao mesmo tempo, vira amizade na hora.
const MAX_FRIENDS = 50;
const MAX_PENDING = 30;
const QUERY_MAX = 40;
const PICK_MAX = 6;
const SEARCH_MAX = 8;
// Perfil publicado pelo jogo (cosmético): conjunto de banner+foto equipado e estatísticas.
const SET_RE = /^[a-z0-9_]{1,32}$/;
const STAT_KEYS = ["level", "wins", "deaths", "bosses", "kills", "runs", "total_seconds", "best_win_seconds", "best_easy", "best_normal", "best_hard", "best_sinner"];
const STAT_MAX = 99999999;
const ID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

const EMPTY = Object.freeze({ friends: [], incoming: [], outgoing: [] });

class Friends {
  constructor(opts) {
    this.store = opts.store;
  }

  get _social() {
    const db = this.store.db;
    if (!db.social || typeof db.social !== "object") db.social = {};
    return db.social;
  }

  // Leitura sem criar registro.
  _peek(id) { return this._social[id] || EMPTY; }

  // Escrita: cria o registro se faltar.
  _mut(id) {
    const s = this._social;
    if (!s[id]) s[id] = { friends: [], incoming: [], outgoing: [] };
    return s[id];
  }

  _acc(id) { return this.store.db.accounts[id] || null; }

  static _drop(list, id) {
    const i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1);
    return i >= 0;
  }

  areFriends(a, b) { return a !== b && this._peek(a).friends.includes(b); }

  friendIds(id) { return this._peek(id).friends.slice(); }

  // ---------------------------------------------------------------- busca por ID ou nome
  // Devolve { id } (achou um só), { pick: [{id,name}] } (vários com o mesmo nome) ou { error }.
  find(query, selfId) {
    const raw = String(query === undefined || query === null ? "" : query).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, QUERY_MAX);
    if (raw.length < 2) return { error: "Digite o ID ou o nome do jogador." };
    const accounts = this.store.db.accounts;

    // 1) ID (K7M2-9QXA ou K7M29QXA)
    const compact = raw.toUpperCase().replace(/[\s-]/g, "");
    if (/^[A-Z0-9]{8}$/.test(compact)) {
      const id = compact.slice(0, 4) + "-" + compact.slice(4);
      if (ID_RE.test(id) && accounts[id]) {
        if (id === selfId) return { error: "Esse é o seu próprio ID." };
        return { id };
      }
    }

    // 2) nome exato (sem diferenciar maiúsculas/minúsculas)
    const lower = raw.toLowerCase();
    const hits = [];
    for (const acc of Object.values(accounts)) {
      if (acc.id !== selfId && String(acc.name || "").toLowerCase() === lower) hits.push(acc);
    }
    if (hits.length === 1) return { id: hits[0].id };
    if (hits.length > 1) {
      hits.sort((x, y) => (x.id < y.id ? -1 : 1));
      return { pick: hits.slice(0, PICK_MAX).map((a) => ({ id: a.id, name: a.name })), more: hits.length > PICK_MAX };
    }
    if (lower === String((accounts[selfId] || {}).name || "").toLowerCase()) return { error: "Esse é o seu próprio nome." };
    return { error: "Nenhum jogador encontrado com esse ID ou nome." };
  }

  // ---------------------------------------------------------------- perfil (conjunto equipado + estatísticas)
  // O jogo envia o próprio perfil; aqui só se limpa e guarda. Devolve true se o CONJUNTO mudou (para avisar os amigos).
  setProfile(accId, payload) {
    const acc = this._acc(accId);
    if (!acc) return false;
    const p = payload && typeof payload === "object" ? payload : {};
    let set = String(p.set === undefined || p.set === null ? "" : p.set);
    if (!SET_RE.test(set)) set = "";
    const raw = p.stats && typeof p.stats === "object" ? p.stats : {};
    const stats = {};
    for (const k of STAT_KEYS) {
      const v = Number(raw[k]);
      stats[k] = Number.isFinite(v) ? Math.max(0, Math.min(STAT_MAX, Math.floor(v))) : 0;
    }
    const before = acc.profile ? acc.profile.set : undefined;
    const same = acc.profile && acc.profile.set === set && STAT_KEYS.every((k) => acc.profile.stats[k] === stats[k]);
    if (same) return false;
    acc.profile = { set, stats };
    this.store.touch();
    return before !== set;
  }

  // Só o próprio dono e os AMIGOS veem o perfil. Devolve { ok, id, name, set, stats, empty } ou { ok:false, msg }.
  getProfile(viewerId, targetId) {
    const acc = this._acc(targetId);
    if (!acc) return { ok: false, msg: "Jogador não encontrado." };
    if (viewerId !== targetId && !this.areFriends(viewerId, targetId)) return { ok: false, msg: "Só dá para ver o perfil de amigos." };
    const prof = acc.profile;
    const stats = {};
    for (const k of STAT_KEYS) stats[k] = prof ? prof.stats[k] || 0 : 0;
    return { ok: true, id: acc.id, name: acc.name, set: prof ? prof.set : "", stats, empty: !prof };
  }

  // ---------------------------------------------------------------- busca (só contas que EXISTEM)
  // Devolve { list: [{id, name}] } (até 8), melhor combinação primeiro. Nome: igual > começa com > contém (3+ letras).
  // ID: a partir de 4 caracteres (prefixo). Nunca devolve a própria conta.
  search(query, selfId) {
    const raw = String(query === undefined || query === null ? "" : query).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, QUERY_MAX);
    if (raw.length < 2) return { list: [] };
    const lower = raw.toLowerCase();
    const compact = raw.toUpperCase().replace(/[\s-]/g, "");
    const found = [];
    for (const acc of Object.values(this.store.db.accounts)) {
      if (acc.id === selfId) continue;
      const name = String(acc.name || "").toLowerCase();
      let score = -1;
      if (name === lower) score = 0;
      else if (name.startsWith(lower)) score = 1;
      else if (lower.length >= 3 && name.includes(lower)) score = 2;
      if (compact.length >= 4 && /^[A-Z0-9]+$/.test(compact) && acc.id.replace("-", "").startsWith(compact)) {
        const idScore = compact.length >= 8 ? 0 : 1;
        score = score < 0 ? idScore : Math.min(score, idScore);
      }
      if (score >= 0) found.push({ id: acc.id, name: acc.name, score });
    }
    found.sort((a, b) => a.score - b.score || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || (a.id < b.id ? -1 : 1));
    return { list: found.slice(0, SEARCH_MAX).map((f) => ({ id: f.id, name: f.name })) };
  }

  // ---------------------------------------------------------------- pedidos
  // Devolve { ok, status: "sent" | "friends", other, msg } ou { ok:false, msg }.
  request(me, otherId) {
    const other = this._acc(otherId);
    if (!this._acc(me) || !other) return { ok: false, msg: "Jogador não encontrado." };
    if (me === otherId) return { ok: false, msg: "Você não pode adicionar a si mesmo." };
    const mine = this._mut(me);
    if (mine.friends.includes(otherId)) return { ok: false, msg: other.name + " já é seu amigo." };
    if (mine.outgoing.includes(otherId)) return { ok: false, msg: "Você já enviou um pedido para " + other.name + "." };
    if (mine.incoming.includes(otherId)) return this.accept(me, otherId);   // ele já tinha me adicionado: vira amizade
    const theirs = this._mut(otherId);
    if (mine.friends.length >= MAX_FRIENDS) return { ok: false, msg: "Sua lista de amigos está cheia (" + MAX_FRIENDS + ")." };
    if (mine.outgoing.length >= MAX_PENDING) return { ok: false, msg: "Você tem pedidos demais pendentes. Aguarde respostas." };
    if (theirs.incoming.length >= MAX_PENDING || theirs.friends.length >= MAX_FRIENDS) return { ok: false, msg: other.name + " não pode receber pedidos agora." };
    mine.outgoing.push(otherId);
    theirs.incoming.push(me);
    this.store.touch();
    return { ok: true, status: "sent", other: otherId, msg: "Pedido enviado para " + other.name + "." };
  }

  accept(me, fromId) {
    const from = this._acc(fromId);
    const mine = this._mut(me);
    if (!from || !mine.incoming.includes(fromId)) return { ok: false, msg: "Esse pedido não existe mais." };
    const theirs = this._mut(fromId);
    if (mine.friends.length >= MAX_FRIENDS) return { ok: false, msg: "Sua lista de amigos está cheia (" + MAX_FRIENDS + ")." };
    if (theirs.friends.length >= MAX_FRIENDS) return { ok: false, msg: from.name + " está com a lista de amigos cheia." };
    Friends._drop(mine.incoming, fromId); Friends._drop(theirs.outgoing, me);
    Friends._drop(mine.outgoing, fromId); Friends._drop(theirs.incoming, me);
    if (!mine.friends.includes(fromId)) mine.friends.push(fromId);
    if (!theirs.friends.includes(me)) theirs.friends.push(me);
    this.store.touch();
    return { ok: true, status: "friends", other: fromId, msg: "Agora você e " + from.name + " são amigos!" };
  }

  // Recusa um pedido recebido OU cancela um pedido enviado.
  dismiss(me, otherId) {
    const mine = this._peek(me);
    if (!mine.incoming.includes(otherId) && !mine.outgoing.includes(otherId)) return { ok: false, msg: "Esse pedido não existe mais." };
    const m = this._mut(me), t = this._mut(otherId);
    Friends._drop(m.incoming, otherId); Friends._drop(m.outgoing, otherId);
    Friends._drop(t.incoming, me); Friends._drop(t.outgoing, me);
    this.store.touch();
    return { ok: true, other: otherId, msg: "" };
  }

  remove(me, otherId) {
    if (!this._peek(me).friends.includes(otherId)) return { ok: false, msg: "Essa pessoa não está na sua lista." };
    Friends._drop(this._mut(me).friends, otherId);
    Friends._drop(this._mut(otherId).friends, me);
    this.store.touch();
    return { ok: true, other: otherId, msg: "Amigo removido." };
  }

  // Conta apagada: some de todas as listas. Devolve os ids que precisam atualizar a tela.
  purge(id) {
    const mine = this._social[id];
    const touched = new Set();
    if (mine) {
      for (const k of ["friends", "incoming", "outgoing"]) {
        for (const other of mine[k]) {
          touched.add(other);
          const t = this._social[other];
          if (t) for (const kk of ["friends", "incoming", "outgoing"]) Friends._drop(t[kk], id);
        }
      }
      delete this._social[id];
      this.store.touch();
    }
    return [...touched];
  }

  // ---------------------------------------------------------------- o que o jogo recebe
  // isOnline(id) -> bool. Contas apagadas somem sozinhas das listas.
  snapshot(me, isOnline) {
    const mine = this._peek(me);
    const pub = (id) => { const a = this._acc(id); return a ? { id: a.id, name: a.name } : null; };
    const friends = [];
    for (const id of mine.friends) {
      const p = pub(id);
      if (p) friends.push({ id: p.id, name: p.name, online: !!isOnline(id), set: (this._acc(id).profile || {}).set || "" });
    }
    friends.sort((a, b) => (a.online === b.online ? a.name.toLowerCase().localeCompare(b.name.toLowerCase()) : a.online ? -1 : 1));
    return {
      friends,
      incoming: mine.incoming.map(pub).filter(Boolean),
      outgoing: mine.outgoing.map(pub).filter(Boolean),
      max: MAX_FRIENDS,
    };
  }
}

module.exports = { Friends, MAX_FRIENDS, MAX_PENDING };
