// Relay do "O Último Sino" — WebSocket. Uso: npm install && npm start  (porta em $PORT, padrão 8080)
const http = require("http");
const { WebSocketServer } = require("ws");
const { Relay } = require("./relay-core");

const relay = new Relay();
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("O Ultimo Sino relay: ok (" + relay.rooms.size + " salas)\n");
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on("connection", (ws) => {
  const conn = { room: null, id: 0, send: (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }, close: () => ws.close() };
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

const port = process.env.PORT || 8080;
server.listen(port, () => console.log("Relay ouvindo na porta " + port));
