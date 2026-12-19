
// The Big Chat: one public chat room. No dependencies.
// Run with: node server.js

const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const history = [];
const clients = new Map();
const users = new Map();

const clean = (s, max) =>
  String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, max);

function send(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients.keys()) res.write(line);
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
    if (raw.length > 5000) req.destroy();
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

// DISCORD VISITOR TRACKER
async function notifyWebsiteVisit(req, url) {
  if (
    req.method !== "GET" ||
    url.pathname !== "/" ||
    !process.env.DISCORD_WEBHOOK
  ) {
    return;
  }

  const forwardedFor = req.headers["x-forwarded-for"];

  const visitorIP = forwardedFor
    ? String(forwardedFor).split(",")[0].trim()
    : req.socket.remoteAddress || "Unknown";

  const userAgent = String(
    req.headers["user-agent"] || "Unknown"
  ).slice(0, 1024);

  const payload = {
    embeds: [{
      title: "🌐 New Big Chat Visitor",
      color: 5793266,
      fields: [
        {
          name: "📍 IP Address",
          value: visitorIP.slice(0, 1024),
          inline: true
        },
        {
          name: "📄 Page Visited",
          value: url.pathname,
          inline: true
        },
        {
          name: "💻 Browser / Device",
          value: userAgent,
          inline: false
        }
      ],
      timestamp: new Date().toISOString(),
      footer: {
        text: "The Big Chat Visitor Tracker"
      }
    }],
    allowed_mentions: {
      parse: []
    }
  };

  // Send notification without delaying the website.
  fetch(process.env.DISCORD_WEBHOOK, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  }).then(response => {
    if (!response.ok) {
      console.error(
        "Discord notification failed:",
        response.status
      );
    }
  }).catch(error => {
    console.error("Discord error:", error.message);
  });
}

// MAIN SERVER
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  // Automatically notify Discord when someone opens the homepage.
  notifyWebsiteVisit(req, url);

  // HOMEPAGE
  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8"
    });
    return res.end(PAGE);
  }

  // JOIN CHAT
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
        return json(res, 503, {
          error: "The chat is full."
        });
      }

      const token = crypto.randomUUID();

      const user = {
        name,
        sent: [],
        seen: Date.now()
      };

      users.set(token, user);

      json(res, 200, {
        token,
        name
      });
    });
  }

  // LIVE CHAT CONNECTION
  if (req.method === "GET" && url.pathname === "/events") {
    const user = users.get(url.searchParams.get("token"));

    if (!user) {
      return json(res, 401, {
        error: "Join first"
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no"
    });

    res.write(
      `event: history\ndata: ${JSON.stringify(history)}\n\n`
    );

    clients.set(res, user);
    online();

    res.on("close", () => {
      clients.delete(res);
      user.seen = Date.now();
      online();
    });

    return;
  }

  // SEND MESSAGE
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
        return json(res, 400, {
          error: "Message is empty."
        });
      }

      const now = Date.now();

      user.seen = now;
      user.sent = user.sent.filter(t => now - t < 10000);

      if (user.sent.length >= 8) {
        return json(res, 429, {
          error: "Slow down a second."
        });
      }

      user.sent.push(now);

      const msg = {
        name: user.name,
        text,
        time: now
      };

      history.push(msg);

      if (history.length > 200) {
        history.shift();
      }

      send("message", msg);

      json(res, 200, {
        ok: true
      });
    });
  }

  json(res, 404, {
    error: "Not found"
  });

}).listen(PORT, () => {
  console.log(`Chat running on port ${PORT}`);
});

// KEEP CONNECTIONS ALIVE
setInterval(() => {
  for (const res of clients.keys()) {
    res.write(": ping\n\n");
  }

  const active = new Set(clients.values());

  for (const [token, u] of users) {
    if (
      !active.has(u) &&
      Date.now() - u.seen > 30 * 60 * 1000
    ) {
      users.delete(token);
    }
  }
}, 25000);

// THE BIG CHAT WEBSITE
const PAGE = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Big Chat</title>

<style>
  * { box-sizing: border-box; }

  body {
    margin: 0;
    height: 100dvh;
    font: 16px system-ui, sans-serif;
    background: #12111a;
    color: #f2f0f7;
    display: flex;
    justify-content: center;
  }

  [hidden] { display: none !important; }

  input, button {
    font: inherit;
    border-radius: 12px;
    border: 0;
    padding: 12px 16px;
  }

  input {
    background: #24212f;
    color: inherit;
    min-width: 0;
    flex: 1;
    outline: 2px solid transparent;
  }

  input:focus { outline-color: #8b6cff; }

  button {
    background: #8b6cff;
    color: white;
    font-weight: 600;
    cursor: pointer;
  }

  #join {
    align-self: center;
    width: min(400px, 90%);
    text-align: center;
  }

  #join h1 {
    font-size: 40px;
    margin: 0 0 8px;
  }

  #join p { color: #aaa3bd; }

  #join form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-top: 24px;
  }

  #join input { flex: none; }

  .error {
    color: #ff8b9a;
    min-height: 1.4em;
    font-size: 14px;
    margin: 8px 0;
  }

  #chat {
    width: min(800px, 100%);
    display: flex;
    flex-direction: column;
    padding: 0 12px 8px;
  }

  header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 16px 4px;
  }

  header b { font-size: 20px; }

  #online {
    color: #5ee0a0;
    font-size: 14px;
  }

  #list {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 4px;
  }

  .msg {
    background: #1d1a28;
    padding: 8px 12px;
    border-radius: 14px;
    align-self: flex-start;
    max-width: 85%;
    overflow-wrap: anywhere;
  }

  .msg.me {
    background: #3a2c78;
    align-self: flex-end;
  }

  .meta {
    font-size: 12px;
    color: #aaa3bd;
    margin-bottom: 2px;
  }

  #send {
    display: flex;
    gap: 8px;
  }
</style>

<div id="join">
  <h1>The Big Chat</h1>
  <p>One room. Everyone's in it. What should we call you?</p>

  <form id="joinForm">
    <input
      id="name"
      placeholder="Your name"
      maxlength="24"
      autocomplete="off"
      autofocus
    >
    <button>Join the chat</button>
  </form>

  <div class="error" id="joinError"></div>
</div>

<div id="chat" hidden>
  <header>
    <b>The Big Chat</b>
    <span id="online"></span>
  </header>

  <div id="list"></div>
  <div class="error" id="chatError"></div>

  <form id="send">
    <input
      id="text"
      placeholder="Say something..."
      maxlength="500"
      autocomplete="off"
    >
    <button>Send</button>
  </form>
</div>

<script>
  const $ = id => document.getElementById(id);

  let token, me, stream;

  async function post(path, body) {
    try {
      const r = await fetch(path, {
        method: "POST",
        body: JSON.stringify(body)
      });

      return {
        status: r.status,
        ...(await r.json())
      };
    } catch {
      return {
        error: "Can't reach the server. Try again."
      };
    }
  }

  function add(m) {
    const list = $("list");

    const atBottom =
      list.scrollHeight -
      list.scrollTop -
      list.clientHeight < 80;

    const el = document.createElement("div");

    el.className =
      "msg" + (m.name === me ? " me" : "");

    const meta = document.createElement("div");
    meta.className = "meta";

    meta.textContent =
      m.name + " · " +
      new Date(m.time).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
      });

    const body = document.createElement("div");
    body.textContent = m.text;

    el.append(meta, body);
    list.append(el);

    while (list.children.length > 300) {
      list.firstChild.remove();
    }

    if (atBottom || m.name === me) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function kick(msg) {
    stream?.close();

    $("chat").hidden = true;
    $("join").hidden = false;
    $("joinError").textContent = msg;
  }

  $("joinForm").onsubmit = async e => {
    e.preventDefault();

    const r = await post("/join", {
      name: $("name").value
    });

    if (r.error) {
      return $("joinError").textContent = r.error;
    }

    token = r.token;
    me = r.name;

    $("join").hidden = true;
    $("chat").hidden = false;
    $("text").focus();

    stream = new EventSource("/events?token=" + token);

    stream.addEventListener("history", e => {
      $("list").replaceChildren();
      JSON.parse(e.data).forEach(add);
    });

    stream.addEventListener("message", e => {
      add(JSON.parse(e.data));
    });

    stream.addEventListener("online", e => {
      $("online").textContent = "● " + e.data + " online";
    });

    stream.onerror = () => {
      if (stream.readyState === 2) {
        kick("You got disconnected. Pick your name again.");
      }
    };
  };

  $("send").onsubmit = async e => {
    e.preventDefault();

    const text = $("text").value;

    if (!text.trim()) return;

    $("text").value = "";

    const r = await post("/message", {
      token,
      text
    });

    if (r.status === 401) {
      return kick(r.error);
    }

    $("chatError").textContent = r.error || "";

    if (r.error && !$("text").value) {
      $("text").value = text;
    }
  };
</script>
</html>`;
