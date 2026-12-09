// Relay do "O Último Sino" — WebSocket + contas Google. Uso: npm install && npm start  (porta em $PORT, padrão 8080)
// Variáveis de ambiente (veja LEIA-ME.txt): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, PUBLIC_URL, REQUIRE_LOGIN,
// DATA_DIR ou UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN.
const http = require("http");
const { WebSocketServer } = require("ws");
const { createApp } = require("./app");

(async () => {
  const app = await createApp();
  const { relay, auth, store } = app;
  const server = http.createServer(app.handler);
  const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

  wss.on("connection", (ws) => {
    const conn = { room: null, id: 0, acc: null, send: (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }, close: () => ws.close() };
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    ws.on("message", (data) => {
      let m = null;
      try { m = JSON.parse(data.toString()); } catch (e) { return; }
      relay.onMessage(conn, m);
    });
    ws.on("close", () => relay.onClose(conn));
    ws.on("error", () => {});
  });

  // derruba conexões mortas (celular que perdeu o sinal)
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false; ws.ping();
    }
  }, 30000);

  setInterval(() => relay.sweep(Date.now()), 2000);
  setInterval(() => auth.sweep(), 60000);

  // O Render avisa com SIGTERM antes de desligar: grava as contas pendentes.
  const bye = () => { store.flush().catch(() => {}).finally(() => process.exit(0)); };
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);

  const port = process.env.PORT || 8080;
  server.listen(port, () => {
    console.log("Relay ouvindo na porta " + port);
    console.log("Contas: armazenamento = " + store.backend + "; login Google = " + (auth.enabled ? "LIGADO" : "desligado (faltam GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / PUBLIC_URL)") + "; login obrigatório online = " + app.requireLogin);
    if (store.backend === "arquivo" && process.env.RENDER) console.warn("AVISO: no Render o disco é apagado a cada reinício — configure o Upstash (veja LEIA-ME.txt) ou as contas serão perdidas.");
  });
})().catch((e) => { console.error("Falha ao iniciar:", e); process.exit(1); });
