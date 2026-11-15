// Núcleo do relay (sem dependências): salas de até 4 jogadores. O criador é sempre o jogador 1.
const MAX_PLAYERS = 4;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sem 0/O/1/I para não confundir

class Relay {
  constructor() { this.rooms = new Map(); }

  _code() {
    for (let tries = 0; tries < 200; tries++) {
      let c = "";
      for (let i = 0; i < 4; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
      if (!this.rooms.has(c)) return c;
    }
    return null;
  }

  // conn = { send(obj), close(), room: null, id: 0 }
  onMessage(conn, m) {
    if (!m || typeof m !== "object") return;
    switch (m.t) {
      case "ping": conn.send({ t: "pong" }); return;
      case "host": {
        if (conn.room) return conn.send({ t: "error", msg: "Você já está numa sala." });
        const code = this._code();
        if (!code) return conn.send({ t: "error", msg: "Servidor cheio, tente de novo." });
        const room = { code, host: conn, peers: new Map(), nextId: 2 };
        room.peers.set(1, conn);
        conn.room = room; conn.id = 1;
        this.rooms.set(code, room);
        conn.send({ t: "hosted", code });
        return;
      }
      case "join": {
        if (conn.room) return conn.send({ t: "error", msg: "Você já está numa sala." });
        const code = String(m.code || "").toUpperCase().trim();
        const room = this.rooms.get(code);
        if (!room) return conn.send({ t: "error", msg: "Sala não encontrada. Confira o código." });
        if (room.peers.size >= MAX_PLAYERS) return conn.send({ t: "error", msg: "Sala cheia (4/4)." });
        const id = room.nextId++;
        room.peers.set(id, conn);
        conn.room = room; conn.id = id;
        conn.send({ t: "joined", id });
        room.host.send({ t: "peer_joined", id });
        return;
      }
      case "msg": {
        const room = conn.room;
        if (!room || typeof m.d !== "object") return;
        const out = { t: "msg", from: conn.id, d: m.d };
        const to = Number(m.to) | 0;
        if (to === 0) {
          for (const [id, c] of room.peers) if (id !== conn.id) c.send(out);
        } else {
          const target = room.peers.get(to);
          if (target) target.send(out);
        }
        return;
      }
    }
  }

  onClose(conn) {
    const room = conn.room;
    if (!room) return;
    conn.room = null;
    if (conn.id === 1) {
      for (const [id, c] of room.peers) if (id !== 1) { c.room = null; c.send({ t: "closed" }); c.close(); }
      this.rooms.delete(room.code);
    } else {
      room.peers.delete(conn.id);
      for (const [, c] of room.peers) c.send({ t: "peer_left", id: conn.id });
    }
  }
}

module.exports = { Relay, MAX_PLAYERS };
