
// The Big Chat: one public chat room. No dependencies. Run with: node server.js
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;

// Discord visitor notifications
async function notifyWebsiteVisit(req) {
  const webhook = process.env.DISCORD_WEBHOOK;
  if (!webhook) return;

  const forwardedFor = req.headers["x-forwarded-for"];
  const ip =
    (typeof forwardedFor === "string" && forwardedFor.split(",")[0].trim()) ||
    req.socket.remoteAddress ||
    "Unknown";

  const userAgent = String(req.headers["user-agent"] || "Unknown").slice(0, 500);

  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: "New website visit",
          color: 0x8b6cff,
          fields: [
            { name: "IP address", value: ip.slice(0, 100), inline: true },
            { name: "Time (UTC)", value: new Date().toISOString(), inline: true },
            { name: "Browser", value: userAgent, inline: false }
          ]
        }]
      })
    });

    if (!response.ok) {
      console.error("Discord notification failed:", response.status);
    }
  } catch (error) {
    console.error("Discord notification error:", error.message);
  }
}

const history = [];
const clients = new Map();
const users = new Map();

const clean = (s, max) =>
  String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, max);

function send(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients.keys()) res.write(line);
}

function voiceList() {
  return [...users.values()]
    .filter(u => u.voice)
    .map(u => ({ id: u.id, name: u.name }));
}

function sendTo(user, event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, u] of clients) {
    if (u === user) res.write(line);
  }
}

function leaveVoice(user) {
  if (!user.voice) return;
  user.voice = false;
  send("voice", voiceList());
}

function online() {
  send("online", new Set(clients.values()).size);
}

function json(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req, res, cb) {
  let raw = "";

  req.on("data", c => {
    raw += c;
    if (raw.length > 30000) req.destroy();
  });

  req.on("end", () => {
    let b;

    try {
      b = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: "Bad request" });
    }

    if (!b || typeof b !== "object") {
      return json(res, 400, { error: "Bad request" });
    }

    cb(b);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && url.pathname === "/") {
    // Notify Discord once when someone opens the homepage.
    void notifyWebsiteVisit(req);

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8"
    });

    return res.end(PAGE);
  }

  if (req.method === "POST" && url.pathname === "/join") {
    return readBody(req, res, b => {
      const name = clean(b.name, 24);

      if (name.length < 2) {
        return json(res, 400, {
          error: "Pick a name with at least 2 characters."
        });
      }

      const key = name.normalize("NFKC").toLowerCase();

      for (const u of users.values()) {
        if (u.name.normalize("NFKC").toLowerCase() === key) {
          return json(res, 409, {
            error: "That name is taken. Try another."
          });
        }
      }

      if (users.size > 5000) {
        return json(res, 503, { error: "The chat is full." });
      }

      const token = crypto.randomUUID();

      const user = {
        id: crypto.randomUUID().slice(0, 8),
        name,
        sent: [],
        seen: Date.now(),
        voice: false
      };

      users.set(token, user);
      json(res, 200, { token, name, id: user.id });
    });
  }

  if (req.method === "GET" && url.pathname === "/events") {
    const user = users.get(url.searchParams.get("token"));

    if (!user) return json(res, 401, { error: "Join first" });

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no"
    });

    res.write(`event: history\ndata: ${JSON.stringify(history)}\n\n`);
    res.write(`event: voice\ndata: ${JSON.stringify(voiceList())}\n\n`);

    clients.set(res, user);
    online();

    res.on("close", () => {
      clients.delete(res);
      user.seen = Date.now();

      if (![...clients.values()].includes(user)) {
        leaveVoice(user);
      }

      online();
    });

    return;
  }

  if (req.method === "POST" && url.pathname === "/message") {
    return readBody(req, res, b => {
      const user = users.get(b.token);

      if (!user) {
        return json(res, 401, {
          error: "Please pick your name again."
        });
      }

      const text = clean(b.text, 500);

      if (!text) {
        return json(res, 400, { error: "Message is empty." });
      }

      const now = Date.now();
      user.seen = now;
      user.sent = user.sent.filter(t => now - t < 10000);

      if (user.sent.length >= 8) {
        return json(res, 429, { error: "Slow down a second." });
      }

      user.sent.push(now);

      const msg = {
        name: user.name,
        text,
        time: now
      };

      history.push(msg);

      if (history.length > 200) history.shift();

      send("message", msg);
      json(res, 200, { ok: true });
    });
  }

  if (req.method === "POST" && url.pathname.startsWith("/voice/")) {
    return readBody(req, res, b => {
      const user = users.get(b.token);

      if (!user) {
        return json(res, 401, {
          error: "Please pick your name again."
        });
      }

      user.seen = Date.now();

      if (url.pathname === "/voice/join") {
        if (!user.voice && voiceList().length >= 8) {
          return json(res, 409, {
            error: "Voice is full (8 people max)."
          });
        }

        const peers = voiceList().filter(p => p.id !== user.id);

        user.voice = true;
        send("voice", voiceList());

        return json(res, 200, { peers });
      }

      if (url.pathname === "/voice/leave") {
        leaveVoice(user);
        return json(res, 200, { ok: true });
      }

      if (url.pathname === "/voice/signal") {
        const target = [...users.values()].find(
          u => u.id === b.to && u.voice
        );

        if (!user.voice || !target) {
          return json(res, 404, { error: "Not in voice" });
        }

        sendTo(target, "signal", {
          from: user.id,
          data: b.data
        });

        return json(res, 200, { ok: true });
      }

      json(res, 404, { error: "Not found" });
    });
  }

  json(res, 404, { error: "Not found" });

}).listen(PORT, () => {
  console.log(`Chat running at http://localhost:${PORT}`);
});

// Keep connections alive, and free up names unused for 30 minutes.
setInterval(() => {
  for (const res of clients.keys()) {
    res.write(": ping\n\n");
  }

  const active = new Set(clients.values());

  for (const [token, u] of users) {
    if (!active.has(u) && Date.now() - u.seen > 30 * 60 * 1000) {
      users.delete(token);
    }
  }
}, 25000);

// Your existing PAGE HTML and browser JavaScript go below.
// Keep your existing PAGE template exactly as it is.
