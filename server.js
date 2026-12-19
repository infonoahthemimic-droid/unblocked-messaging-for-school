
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

function readBody(req, res, cb, limit = 30000) {
  let raw = "";

  req.on("data", c => {
    raw += c;
    if (raw.length > limit) req.destroy();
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
    // Notify Discord only for homepage visits.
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
      let image = null;

      if (b.image != null) {
        const m = typeof b.image === "string" &&
          /^data:image\/jpeg;base64,([A-Za-z0-9+\/]+={0,2})$/.exec(b.image);

        if (
          !m ||
          b.image.length > 300000 ||
          Buffer.from(m[1].slice(0, 8), "base64")[0] !== 0xff
        ) {
          return json(res, 400, {
            error: "That image didn't work. Try a different one."
          });
        }

        image = b.image;
      }

      if (!text && !image) {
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

      if (image) msg.image = image;

      history.push(msg);

      if (history.length > 200) history.shift();

      // Only keep pictures for the 20 most recent image messages.
      let seen = 0;

      for (let i = history.length - 1; i >= 0; i--) {
        if (!history[i].image) continue;

        if (++seen > 20) {
          delete history[i].image;
          history[i].text = history[i].text || "[image expired]";
        }
      }

      send("message", msg);
      json(res, 200, { ok: true });
    }, 400000);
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

const PAGE = `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The Big Chat</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; height: 100dvh; font: 16px system-ui, sans-serif; background: #12111a; color: #f2f0f7; display: flex; justify-content: center; }
  [hidden] { display: none !important; }
  input, button { font: inherit; border-radius: 12px; border: 0; padding: 12px 16px; }
  input { background: #24212f; color: inherit; min-width: 0; flex: 1; outline: 2px solid transparent; }
  input:focus { outline-color: #8b6cff; }
  button { background: #8b6cff; color: white; font-weight: 600; cursor: pointer; }
  #join { align-self: center; width: min(400px, 90%); text-align: center; }
  #join h1 { font-size: 40px; margin: 0 0 8px; }
  #join p { color: #aaa3bd; }
  #join form { display: flex; flex-direction: column; gap: 10px; margin-top: 24px; }
  #join input { flex: none; }
  .error { color: #ff8b9a; min-height: 1.4em; font-size: 14px; margin: 8px 0; }
  #chat { width: min(800px, 100%); display: flex; flex-direction: column; padding: 0 12px 8px; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 16px 4px; }
  header b { font-size: 20px; }
  #online { color: #5ee0a0; font-size: 14px; }
  #list { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 4px; }
  .msg { background: #1d1a28; padding: 8px 12px; border-radius: 14px; align-self: flex-start; max-width: 85%; overflow-wrap: anywhere; }
  .msg.me { background: #3a2c78; align-self: flex-end; }
  .meta { font-size: 12px; color: #aaa3bd; margin-bottom: 2px; }
  #send { display: flex; gap: 8px; }
  #send .alt { background: #3a3550; padding: 12px 14px; }
  .msg img { display: block; max-width: 100%; max-height: 300px; border-radius: 10px; margin-top: 6px; cursor: zoom-in; }
  #preview { display: flex; align-items: center; gap: 10px; padding: 6px 4px; font-size: 14px; color: #aaa3bd; }
  #preview img { height: 56px; border-radius: 8px; }
  #preview button { padding: 6px 10px; background: #3a3550; font-size: 13px; }
  #zoom { position: fixed; inset: 0; background: rgba(0,0,0,.85); display: flex; align-items: center; justify-content: center; cursor: zoom-out; z-index: 10; }
  #zoom img { max-width: 95vw; max-height: 95vh; }
  #voicebar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 8px 12px; background: #1d1a28; border-radius: 12px; margin-bottom: 8px; font-size: 14px; }
  #voicebar button { padding: 8px 12px; font-size: 14px; }
  #voicebar .alt { background: #3a3550; }
  #voicebar .leave { background: #d94b64; }
  #voicenames { color: #5ee0a0; flex: 1; min-width: 120px; }
</style>
<div id="join">
  <h1>The Big Chat</h1>
  <p>One room. Everyone's in it. What should we call you?</p>
  <form id="joinForm">
    <input id="name" placeholder="Your name" maxlength="24" autocomplete="off" autofocus>
    <button>Join the chat</button>
  </form>
  <div class="error" id="joinError"></div>
</div>
<div id="chat" hidden>
  <header><b>The Big Chat</b><span id="online"></span></header>
  <div id="voicebar">
    <button id="vjoin">🎙 Join voice</button>
    <button id="vmute" class="alt" hidden>Mute</button>
    <button id="vleave" class="leave" hidden>Leave voice</button>
    <span id="voicenames"></span>
  </div>
  <div id="audios" hidden></div>
  <div id="list"></div>
  <div class="error" id="chatError"></div>
  <div id="preview" hidden><img id="previewImg" alt=""><button id="previewX" type="button">Remove</button></div>
  <form id="send">
    <button class="alt" id="attach" type="button" title="Add a picture">📎</button>
    <input id="file" type="file" accept="image/*" hidden>
    <input id="text" placeholder="Say something..." maxlength="500" autocomplete="off">
    <button>Send</button>
  </form>
</div>
<div id="zoom" hidden><img alt=""></div>
<script>
  const $ = id => document.getElementById(id);
  let token, me, myId, stream, voice = null, voiceUsers = [];

  async function post(path, body) {
    try {
      const r = await fetch(path, {
        method: "POST",
        body: JSON.stringify(body)
      });

      return { status: r.status, ...(await r.json()) };
    } catch {
      return { error: "Can't reach the server. Try again." };
    }
  }

  function add(m) {
    const list = $("list");
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;

    const el = document.createElement("div");
    el.className = "msg" + (m.name === me ? " me" : "");

    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = m.name + " · " +
      new Date(m.time).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
      });

    const body = document.createElement("div");
    body.textContent = m.text;

    el.append(meta);
    if (m.text) el.append(body);

    if (m.image) {
      const img = document.createElement("img");
      img.src = m.image;
      img.alt = "Picture from " + m.name;

      img.onclick = () => {
        $("zoom").firstElementChild.src = m.image;
        $("zoom").hidden = false;
      };

      el.append(img);
    }

    list.append(el);

    while (list.children.length > 300) {
      list.firstChild.remove();
    }

    if (atBottom || m.name === me) {
      list.scrollTop = list.scrollHeight;
    }
  }

  function kick(msg) {
    stopVoice();
    stream?.close();
    $("chat").hidden = true;
    $("join").hidden = false;
    $("joinError").textContent = msg;
  }

  $("joinForm").onsubmit = async e => {
    e.preventDefault();

    const r = await post("/join", { name: $("name").value });

    if (r.error) {
      return $("joinError").textContent = r.error;
    }

    token = r.token;
    me = r.name;
    myId = r.id;

    $("join").hidden = true;
    $("chat").hidden = false;
    $("text").focus();

    stream = new EventSource("/events?token=" + token);

    stream.addEventListener("history", e => {
      $("list").replaceChildren();
      JSON.parse(e.data).forEach(add);
    });

    stream.addEventListener("message", e => add(JSON.parse(e.data)));

    stream.addEventListener("online", e => {
      $("online").textContent = "● " + e.data + " online";
    });

    stream.addEventListener("voice", e => {
      voiceUsers = JSON.parse(e.data);
      renderVoice();
    });

    stream.addEventListener("signal", e => onSignal(JSON.parse(e.data)));

    stream.onerror = () => {
      if (stream.readyState === 2) {
        kick("You got disconnected. Pick your name again.");
      }
    };
  };

  // ---- Voice chat (WebRTC mesh) ----
  const ICE = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" }
    ]
  };

  function renderVoice() {
    const inVoice = !!voice;

    $("vjoin").hidden = inVoice;
    $("vmute").hidden = !inVoice;
    $("vleave").hidden = !inVoice;

    $("voicenames").textContent = voiceUsers.length
      ? "In voice: " + voiceUsers.map(u =>
          u.id === myId ? u.name + " (you)" : u.name
        ).join(", ")
      : "Nobody in voice yet";

    if (voice) {
      for (const id of [...voice.peers.keys()]) {
        if (!voiceUsers.some(u => u.id === id)) closePeer(id);
      }
    }
  }

  function signal(to, data) {
    return post("/voice/signal", { token, to, data });
  }

  function getPeer(id) {
    let p = voice.peers.get(id);
    if (p) return p;

    const pc = new RTCPeerConnection(ICE);
    p = {
      pc,
      queue: [],
      audio: document.createElement("audio")
    };

    p.audio.autoplay = true;
    $("audios").append(p.audio);

    voice.stream.getTracks().forEach(t => pc.addTrack(t, voice.stream));

    pc.onicecandidate = e => {
      if (e.candidate) signal(id, { candidate: e.candidate });
    };

    pc.ontrack = e => {
      p.audio.srcObject = e.streams[0];
      p.audio.play().catch(() => {});
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") {
        $("chatError").textContent =
          "Couldn't connect audio with someone (strict network?).";
      }
    };

    voice.peers.set(id, p);
    return p;
  }

  function closePeer(id) {
    const p = voice?.peers.get(id);
    if (!p) return;

    p.pc.close();
    p.audio.remove();
    voice.peers.delete(id);
  }

  async function onSignal(m) {
    if (!voice) return;

    const p = getPeer(m.from);
    const d = m.data;

    try {
      if (d.sdp) {
        await p.pc.setRemoteDescription(d.sdp);

        for (const c of p.queue.splice(0)) {
          await p.pc.addIceCandidate(c);
        }

        if (d.sdp.type === "offer") {
          await p.pc.setLocalDescription(await p.pc.createAnswer());
          signal(m.from, { sdp: p.pc.localDescription });
        }
      } else if (d.candidate) {
        if (p.pc.remoteDescription) {
          await p.pc.addIceCandidate(d.candidate);
        } else {
          p.queue.push(d.candidate);
        }
      }
    } catch (err) {
      console.warn(err);
    }
  }

  async function startVoice() {
    if (voice) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      return $("chatError").textContent =
        "Your browser can't do voice here.";
    }

    let mic;

    try {
      mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch {
      return $("chatError").textContent =
        "Couldn't use your microphone. Allow access and try again.";
    }

    voice = { stream: mic, peers: new Map() };

    const r = await post("/voice/join", { token });

    if (r.error) {
      stopVoice();
      return $("chatError").textContent = r.error;
    }

    $("chatError").textContent = "";

    for (const peer of r.peers) {
      const p = getPeer(peer.id);

      await p.pc.setLocalDescription(await p.pc.createOffer());
      signal(peer.id, { sdp: p.pc.localDescription });
    }

    renderVoice();
  }

  function stopVoice() {
    if (!voice) return;

    for (const id of [...voice.peers.keys()]) {
      closePeer(id);
    }

    voice.stream.getTracks().forEach(t => t.stop());
    voice = null;

    $("vmute").textContent = "Mute";

    if (token) post("/voice/leave", { token });

    renderVoice();
  }

  $("vjoin").onclick = startVoice;
  $("vleave").onclick = stopVoice;

  $("vmute").onclick = () => {
    const track = voice?.stream.getAudioTracks()[0];
    if (!track) return;

    track.enabled = !track.enabled;
    $("vmute").textContent = track.enabled ? "Mute" : "Unmute";
  };

  renderVoice();

  // ---- Pictures ----
  let pendingImage = null;

  $("zoom").onclick = () => {
    $("zoom").hidden = true;
  };

  function setImage(dataUrl) {
    pendingImage = dataUrl;
    $("preview").hidden = !dataUrl;

    if (dataUrl) {
      $("previewImg").src = dataUrl;
    }
  }

  async function shrink(file) {
    const bmp = await createImageBitmap(file);

    let side = 1280;
    let q = 0.82;

    for (let i = 0; i < 8; i++) {
      const k = Math.min(1, side / Math.max(bmp.width, bmp.height));

      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(bmp.width * k));
      c.height = Math.max(1, Math.round(bmp.height * k));

      const g = c.getContext("2d");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);

      const url = c.toDataURL("image/jpeg", q);

      if (url.length < 280000) {
        bmp.close?.();
        return url;
      }

      side *= 0.8;
      q = Math.max(0.5, q - 0.06);
    }

    bmp.close?.();
    throw new Error("too big");
  }

  async function pickImage(file) {
    if (!file || !file.type.startsWith("image/")) return;

    try {
      setImage(await shrink(file));
      $("chatError").textContent = "";
    } catch {
      $("chatError").textContent = "Couldn't use that picture.";
    }
  }

  $("attach").onclick = () => $("file").click();

  $("file").onchange = () => {
    pickImage($("file").files[0]);
    $("file").value = "";
  };

  $("previewX").onclick = () => setImage(null);

  $("text").addEventListener("paste", e => {
    const f = [...e.clipboardData.files].find(
      f => f.type.startsWith("image/")
    );

    if (f) {
      e.preventDefault();
      pickImage(f);
    }
  });

  $("send").onsubmit = async e => {
    e.preventDefault();

    const text = $("text").value;
    const image = pendingImage;

    if (!text.trim() && !image) return;

    $("text").value = "";
    setImage(null);

    const r = await post("/message", { token, text, image });

    if (r.status === 401) return kick(r.error);

    $("chatError").textContent = r.error || "";

    if (r.error) {
      if (!$("text").value) $("text").value = text;
      if (!pendingImage) setImage(image);
    }
  };
</script>
</html>`;
