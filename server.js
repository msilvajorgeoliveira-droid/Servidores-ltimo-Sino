// Relay do "O Último Sino" — WebSocket. Uso: npm install && npm start  (porta em $PORT, padrão 8080)
const http = require("http");
const { WebSocketServer } = require("ws");
const { Relay } = require("./relay-core");
const { createAuth } = require("./auth");

const relay = new Relay();
const auth = createAuth();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));

  try {
    const handled = await auth.handle(req, res, url);
    if (handled !== false) return;
  } catch (error) {
    console.error("Erro HTTP:", error);
    if (!res.headersSent) {
      res.writeHead(500);
      res.end("Erro interno do servidor.");
    }
    return;
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("O Ultimo Sino relay: ok (" + relay.rooms.size + " salas)\n");
  }

  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Rota não encontrada.");
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on("connection", (ws, req) => {
  const user = auth.authenticate(req);

  if (process.env.REQUIRE_LOGIN === "1" && !user) {
    ws.close(1008, "Login Google obrigatório");
    return;
  }

  const conn = {
    room: null,
    id: 0,
    user,
    send: (o) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(o));
    },
    close: () => ws.close()
  };

  ws.isAlive = true;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (data) => {
    let m = null;
    try {
      m = JSON.parse(data.toString());
    } catch (error) {
      return;
    }
    relay.onMessage(conn, m);
  });

  ws.on("close", () => relay.onClose(conn));
  ws.on("error", () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

const port = process.env.PORT || 8080;

server.listen(port, () => {
  console.log("Relay ouvindo na porta " + port);
});
