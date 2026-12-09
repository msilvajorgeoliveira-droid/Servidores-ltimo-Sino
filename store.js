// Armazenamento das contas. Sem dependências.
//
// Guarda tudo em memória e grava no disco (arquivo JSON, escrita atômica) ou, se configurado, no Upstash Redis
// (gratuito, via HTTP) — necessário em hospedagens cujo disco é apagado a cada reinício (ex.: Render grátis).
//
//   DATA_DIR                    pasta do arquivo accounts.json (padrão: ./data)
//   UPSTASH_REDIS_REST_URL      \ se os dois existirem, usa o Upstash em vez do arquivo
//   UPSTASH_REDIS_REST_TOKEN    /
const fs = require("fs");
const path = require("path");

const REDIS_KEY = "ultimo_sino:accounts:v1";

function emptyDb() {
  // accounts: id -> {id, sub, email, name, created, lastLogin}
  // bySub:    sub do Google -> id da conta
  // sessions: sha256(token) -> {id, created, last}
  return { v: 1, accounts: {}, bySub: {}, sessions: {} };
}

class Store {
  constructor(opts) {
    opts = opts || {};
    this.dir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, "data");
    this.file = path.join(this.dir, "accounts.json");
    this.redisUrl = (opts.redisUrl !== undefined ? opts.redisUrl : process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
    this.redisToken = opts.redisToken !== undefined ? opts.redisToken : process.env.UPSTASH_REDIS_REST_TOKEN || "";
    this.fetch = opts.fetch || (typeof fetch === "function" ? fetch : null);
    this.memoryOnly = opts.memoryOnly === true;   // testes
    this.db = emptyDb();
    this._dirty = false;
    this._writing = false;
    this._timer = null;
  }

  get backend() {
    if (this.memoryOnly) return "memória";
    return this.redisUrl && this.redisToken ? "upstash" : "arquivo";
  }

  async load() {
    try {
      let raw = null;
      if (this.backend === "upstash") {
        const res = await this.fetch(this.redisUrl + "/get/" + encodeURIComponent(REDIS_KEY), { headers: { Authorization: "Bearer " + this.redisToken } });
        const j = await res.json();
        raw = j && typeof j.result === "string" ? j.result : null;
      } else if (this.backend === "arquivo" && fs.existsSync(this.file)) {
        raw = fs.readFileSync(this.file, "utf8");
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.accounts) {
          this.db = Object.assign(emptyDb(), parsed);
        }
      }
    } catch (e) {
      console.error("[store] não foi possível carregar as contas:", e.message);
      throw e;   // melhor não subir do que subir vazio e sobrescrever as contas existentes
    }
  }

  // Agenda uma gravação (várias mudanças seguidas viram uma só).
  touch() {
    this._dirty = true;
    if (this.memoryOnly || this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.flush().catch((e) => console.error("[store] erro ao gravar:", e.message)); }, 300);
    if (this._timer.unref) this._timer.unref();
  }

  async flush() {
    if (this.memoryOnly || !this._dirty || this._writing) return;
    this._writing = true;
    this._dirty = false;
    try {
      const json = JSON.stringify(this.db);
      if (this.backend === "upstash") {
        const res = await this.fetch(this.redisUrl + "/set/" + encodeURIComponent(REDIS_KEY), {
          method: "POST", headers: { Authorization: "Bearer " + this.redisToken }, body: json,
        });
        if (!res.ok) throw new Error("Upstash respondeu " + res.status);
      } else {
        fs.mkdirSync(this.dir, { recursive: true });
        const tmp = this.file + ".tmp";
        fs.writeFileSync(tmp, json);
        fs.renameSync(tmp, this.file);
      }
    } catch (e) {
      this._dirty = true;   // tenta de novo na próxima mudança
      throw e;
    } finally {
      this._writing = false;
    }
    if (this._dirty) this.touch();
  }
}

module.exports = { Store, emptyDb };
