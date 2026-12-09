
const crypto = require("crypto");
const https = require("https");

const sessions = new Map();
const STATE_TTL = 10 * 60 * 1000;

function randomToken() {
  return crypto.randomBytes(32).toString("hex");
}

function send(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}

function parseCookies(req) {
  const result = {};
  for (const item of (req.headers.cookie || "").split(";")) {
    const index = item.indexOf("=");
    if (index > 0) {
      result[item.slice(0, index).trim()] =
        decodeURIComponent(item.slice(index + 1).trim());
    }
  }
  return result;
}

function requestJson(url, data) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(data).toString();
    const req = https.request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body)
      }
    }, response => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => raw += chunk);
      response.on("end", () => {
        try {
          const json = JSON.parse(raw);
          if (response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error("Falha na autenticação Google"));
          } else {
            resolve(json);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function createAuth() {
  const states = new Map();

  return {
    async handle(req, res, url) {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
      const publicUrl = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
      const redirectUri = publicUrl + "/auth/google/callback";

      if (url.pathname === "/auth/config") {
        return send(res, 200, {
          enabled: !!(clientId && clientSecret && publicUrl),
          provider: "Google"
        });
      }

      if (url.pathname === "/auth/google") {
        if (!clientId || !clientSecret || !publicUrl) {
          return send(res, 503, { error: "Login Google não configurado." });
        }

        const state = randomToken();
        states.set(state, Date.now() + STATE_TTL);

        const googleUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        googleUrl.searchParams.set("client_id", clientId);
        googleUrl.searchParams.set("redirect_uri", redirectUri);
        googleUrl.searchParams.set("response_type", "code");
        googleUrl.searchParams.set("scope", "openid email profile");
        googleUrl.searchParams.set("state", state);

        res.writeHead(302, {
          Location: googleUrl.toString(),
          "Cache-Control": "no-store"
        });
        return res.end();
      }

      if (url.pathname === "/auth/google/callback") {
        const state = url.searchParams.get("state");
        const expires = states.get(state);
        states.delete(state);

        if (!state || !expires || expires < Date.now()) {
          return send(res, 400, { error: "Login expirado. Tente novamente." });
        }

        if (url.searchParams.get("error")) {
          return send(res, 400, { error: "Login cancelado." });
        }

        try {
          const token = await requestJson(
            "https://oauth2.googleapis.com/token",
            {
              code: url.searchParams.get("code") || "",
              client_id: clientId,
              client_secret: clientSecret,
              redirect_uri: redirectUri,
              grant_type: "authorization_code"
            }
          );

          const info = await new Promise((resolve, reject) => {
            https.get(
              "https://openidconnect.googleapis.com/v1/userinfo",
              { headers: { Authorization: "Bearer " + token.access_token } },
              response => {
                let raw = "";
                response.on("data", chunk => raw += chunk);
                response.on("end", () => {
                  try {
                    if (response.statusCode !== 200) throw new Error("Perfil inválido");
                    resolve(JSON.parse(raw));
                  } catch (error) { reject(error); }
                });
              }
            ).on("error", reject);
          });

          if (!info.sub || !info.email || info.email_verified !== true) {
            return send(res, 403, { error: "Conta Google não verificada." });
          }

          const session = randomToken();
          sessions.set(session, {
            id: info.sub,
            email: info.email,
            name: info.name || "Jogador",
            expires: Date.now() + 7 * 24 * 60 * 60 * 1000
          });

          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Set-Cookie": "sino_session=" + session +
              "; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800",
            "Cache-Control": "no-store"
          });
          return res.end(
            "<h2>Login realizado!</h2><p>Volte ao jogo O Último Sino.</p>"
          );
        } catch (error) {
          console.error("Erro OAuth:", error.message);
          return send(res, 500, { error: "Não foi possível concluir o login." });
        }
      }

      if (url.pathname === "/auth/me") {
        const session = parseCookies(req).sino_session;
        const user = sessions.get(session);
        if (!user || user.expires < Date.now()) {
          sessions.delete(session);
          return send(res, 401, { authenticated: false });
        }
        return send(res, 200, {
          authenticated: true,
          id: user.id,
          email: user.email,
          name: user.name
        });
      }

      if (url.pathname === "/auth/logout") {
        const session = parseCookies(req).sino_session;
        sessions.delete(session);
        res.writeHead(200, {
          "Set-Cookie": "sino_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
          "Content-Type": "application/json"
        });
        return res.end('{"ok":true}');
      }

      return false;
    },

    authenticate(req) {
      const session = parseCookies(req).sino_session;
      const user = sessions.get(session);
      if (!user || user.expires < Date.now()) return null;
      return user;
    }
  };
}

module.exports = { createAuth };
