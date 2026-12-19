// The Big Chat: one public chat room. No dependencies. Run with: node server.js
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const history = [];          // last 200 messages, cleared when the server restarts
const clients = new Map();   // open connection -> user
const users = new Map();     // token -> { name, sent: [] }
const shares = new Set();    // users currently sharing their screen

const validAvatar = a =>
  typeof a === "string" && a.length < 25000 &&
  /^data:image\/jpeg;base64,[A-Za-z0-9+\/]+={0,2}$/.test(a) &&
  Buffer.from(a.slice(23, 31), "base64")[0] === 0xff;

const clean = (s, max) =>
  String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, max);

function send(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients.keys()) res.write(line);
}
function voiceList() {
  return [...users.values()].filter(u => u.voice).map(u => ({ id: u.id, name: u.name, avatar: u.avatar }));
}
function sendTo(user, event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [res, u] of clients) if (u === user) res.write(line);
}
function leaveVoice(user) {
  if (!user.voice) return;
  user.voice = false;
  send("voice", voiceList());
}
function shareList() {
  return [...shares].map(u => ({ id: u.id, name: u.name }));
}
function stopShare(user) {
  if (!shares.delete(user)) return;
  send("share", shareList());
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
  req.on("data", c => { raw += c; if (raw.length > limit) req.destroy(); });
  req.on("end", () => {
    let b;
    try { b = JSON.parse(raw); } catch { return json(res, 400, { error: "Bad request" }); }
    if (!b || typeof b !== "object") return json(res, 400, { error: "Bad request" });
    cb(b);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }

  if (req.method === "POST" && url.pathname === "/join") {
    return readBody(req, res, b => {
      const name = clean(b.name, 24);
      if (name.length < 2) return json(res, 400, { error: "Pick a name with at least 2 characters." });
      const key = name.normalize("NFKC").toLowerCase();
      for (const u of users.values())
        if (u.name.normalize("NFKC").toLowerCase() === key)
          return json(res, 409, { error: "That name is taken. Try another." });
      if (b.avatar != null && !validAvatar(b.avatar)) return json(res, 400, { error: "That profile picture didn't work." });
      if (users.size > 5000) return json(res, 503, { error: "The chat is full." });
      const token = crypto.randomUUID();
      const avatar = b.avatar || null;
      const user = { id: crypto.randomUUID().slice(0, 8), name, sent: [], seen: Date.now(), voice: false, avatar };
      users.set(token, user);
      json(res, 200, { token, name, id: user.id });
    }, 40000);
  }

  if (req.method === "GET" && url.pathname === "/events") {
    const user = users.get(url.searchParams.get("token"));
    if (!user) return json(res, 401, { error: "Join first" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: history\ndata: ${JSON.stringify(history)}\n\n`);
    res.write(`event: voice\ndata: ${JSON.stringify(voiceList())}\n\n`);
    res.write(`event: share\ndata: ${JSON.stringify(shareList())}\n\n`);
    clients.set(res, user);
    online();
    res.on("close", () => {
      clients.delete(res);
      user.seen = Date.now();
      if (![...clients.values()].includes(user)) { leaveVoice(user); stopShare(user); }
      online();
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/message") {
    return readBody(req, res, b => {
      const user = users.get(b.token);
      if (!user) return json(res, 401, { error: "Please pick your name again." });
      const text = clean(b.text, 500);
      let image = null;
      if (b.image != null) {
        const m = typeof b.image === "string" && /^data:image\/jpeg;base64,([A-Za-z0-9+\/]+={0,2})$/.exec(b.image);
        if (!m || b.image.length > 300000 || Buffer.from(m[1].slice(0, 8), "base64")[0] !== 0xff)
          return json(res, 400, { error: "That image didn't work. Try a different one." });
        image = b.image;
      }
      if (!text && !image) return json(res, 400, { error: "Message is empty." });
      const now = Date.now();
      user.seen = now;
      user.sent = user.sent.filter(t => now - t < 10000);
      if (user.sent.length >= 8) return json(res, 429, { error: "Slow down a second." });
      user.sent.push(now);
      const msg = { name: user.name, text, time: now };
      if (user.avatar) msg.avatar = user.avatar;
      if (image) msg.image = image;
      history.push(msg);
      if (history.length > 200) history.shift();
      // Only keep pictures for the 20 most recent image messages, to save memory.
      let seen = 0;
      for (let i = history.length - 1; i >= 0; i--) {
        if (!history[i].image) continue;
        if (++seen > 20) { delete history[i].image; history[i].text = history[i].text || "[image expired]"; }
      }
      send("message", msg);
      json(res, 200, { ok: true });
    }, 400000);
  }

  if (req.method === "POST" && url.pathname.startsWith("/voice/")) {
    return readBody(req, res, b => {
      const user = users.get(b.token);
      if (!user) return json(res, 401, { error: "Please pick your name again." });
      user.seen = Date.now();
      if (url.pathname === "/voice/join") {
        if (!user.voice && voiceList().length >= 8)
          return json(res, 409, { error: "Voice is full (8 people max)." });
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
        const target = [...users.values()].find(u => u.id === b.to && u.voice);
        if (!user.voice || !target) return json(res, 404, { error: "Not in voice" });
        sendTo(target, "signal", { from: user.id, data: b.data });
        return json(res, 200, { ok: true });
      }
      json(res, 404, { error: "Not found" });
    });
  }

  if (req.method === "POST" && url.pathname === "/avatar") {
    return readBody(req, res, b => {
      const user = users.get(b.token);
      if (!user) return json(res, 401, { error: "Please pick your name again." });
      if (!validAvatar(b.avatar)) return json(res, 400, { error: "That picture didn't work." });
      user.avatar = b.avatar;
      user.seen = Date.now();
      if (user.voice) send("voice", voiceList());
      json(res, 200, { ok: true });
    }, 40000);
  }

  if (req.method === "POST" && url.pathname.startsWith("/share/")) {
    return readBody(req, res, b => {
      const user = users.get(b.token);
      if (!user) return json(res, 401, { error: "Please pick your name again." });
      user.seen = Date.now();
      if (url.pathname === "/share/start") {
        if (!shares.has(user) && shares.size >= 4)
          return json(res, 409, { error: "4 people are already sharing. Wait for one to finish." });
        shares.add(user);
        send("share", shareList());
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/share/stop") {
        stopShare(user);
        return json(res, 200, { ok: true });
      }
      if (url.pathname === "/share/signal") {
        // Only messages between the sharer and a viewer are passed along.
        const target = [...users.values()].find(u => u.id === b.to);
        if (!target || (!shares.has(user) && !shares.has(target)))
          return json(res, 404, { error: "Not sharing" });
        sendTo(target, "sharesig", { from: user.id, data: b.data });
        return json(res, 200, { ok: true });
      }
      json(res, 404, { error: "Not found" });
    });
  }

  json(res, 404, { error: "Not found" });
}).listen(PORT, () => console.log(`Chat running at http://localhost:${PORT}`));

// Keep connections alive, and free up names unused for 30 minutes.
setInterval(() => {
  for (const res of clients.keys()) res.write(": ping\n\n");
  const active = new Set(clients.values());
  for (const [token, u] of users)
    if (!active.has(u) && Date.now() - u.seen > 30 * 60 * 1000) users.delete(token);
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
  .msg { display: flex; gap: 10px; }
  .content { min-width: 0; }
  .av { width: 36px; height: 36px; border-radius: 50%; flex: none; object-fit: cover; display: flex; align-items: center; justify-content: center; font-weight: 700; color: #fff; user-select: none; }
  .av.sm { width: 28px; height: 28px; font-size: 13px; }
  #voicenames { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .vp { display: flex; align-items: center; gap: 6px; color: #f2f0f7; background: #2a2640; padding: 3px 10px 3px 3px; border-radius: 99px; }
  .vp .av { box-shadow: 0 0 0 2px transparent; transition: box-shadow .1s; }
  .vp.speaking .av { box-shadow: 0 0 0 3px #5ee0a0; }
  #pick { width: 96px; height: 96px; border-radius: 50%; padding: 0; align-self: center; background: #24212f; color: #aaa3bd; font-size: 13px; overflow: hidden; }
  #pick img { width: 100%; height: 100%; object-fit: cover; display: block; }
  #myav { padding: 0; background: none; border-radius: 50%; margin-right: 10px; }
  header > div { display: flex; align-items: center; }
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
  #voicebar .watch { background: #2f9e6e; }
  #screens { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 8px; max-height: 50dvh; overflow-y: auto; }
  #screens:not(:empty) { margin-bottom: 8px; }
  .screen { background: #000; border-radius: 12px; overflow: hidden; position: relative; }
  .screen video { display: block; width: 100%; max-height: 40dvh; object-fit: contain; }
  .screen button { position: absolute; top: 8px; right: 8px; padding: 6px 12px; font-size: 13px; background: rgba(0,0,0,.6); }
  .screen .slabel { position: absolute; top: 8px; left: 8px; padding: 4px 10px; font-size: 13px; background: rgba(0,0,0,.6); border-radius: 8px; }
  #watchbtns { display: contents; }
  #voicenames { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .vp { display: flex; align-items: center; gap: 6px; color: #f2f0f7; background: #2a2640; padding: 3px 10px 3px 3px; border-radius: 99px; }
  .vp .av { box-shadow: 0 0 0 2px transparent; transition: box-shadow .1s; }
  .vp.speaking .av { box-shadow: 0 0 0 3px #5ee0a0; }
  #pick { width: 96px; height: 96px; border-radius: 50%; padding: 0; align-self: center; background: #24212f; color: #aaa3bd; font-size: 13px; overflow: hidden; }
  #pick img { width: 100%; height: 100%; object-fit: cover; display: block; }
  #myav { padding: 0; background: none; border-radius: 50%; margin-right: 10px; }
  header > div { display: flex; align-items: center; }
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
  #voicebar .watch { background: #2f9e6e; }
  #screen { background: #000; border-radius: 12px; margin-bottom: 8px; overflow: hidden; position: relative; }
  #screen video { display: block; width: 100%; max-height: 50dvh; object-fit: contain; }
  #screen button { position: absolute; top: 8px; right: 8px; padding: 6px 12px; font-size: 13px; background: rgba(0,0,0,.6); }
  #voicenames { flex: 1; min-width: 120px; color: #aaa3bd; }
</style>
<div id="join">
  <h1>The Big Chat</h1>
  <p>One room. Everyone's in it. What should we call you?</p>
  <form id="joinForm">
    <button id="pick" type="button" title="Choose a profile picture">+ Photo</button>
    <input id="avfile" type="file" accept="image/*" hidden>
    <input id="name" placeholder="Your name" maxlength="24" autocomplete="off" autofocus>
    <button>Join the chat</button>
  </form>
  <div class="error" id="joinError"></div>
</div>
<div id="chat" hidden>
  <header><div><button id="myav" type="button" title="Change your profile picture"></button><b>The Big Chat</b></div><span id="online"></span></header>
  <div id="voicebar">
    <button id="vjoin">🎙 Join voice</button>
    <button id="vmute" class="alt" hidden>Mute</button>
    <button id="vleave" class="leave" hidden>Leave voice</button>
    <button id="sshare" class="alt">🖥 Share screen</button>
    <button id="sstop" class="leave" hidden>Stop sharing</button>
    <span id="watchbtns"></span>
    <div id="voicenames"></div>
  </div>
  <div id="screens"></div>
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
<input id="avfile2" type="file" accept="image/*" hidden>
<div id="zoom" hidden><img alt=""></div>
<script>
  const $ = id => document.getElementById(id);
  let joinAvatar = null, myAvatar = null, token, me, myId, stream, voice = null, voiceUsers = [], share = [], sharing = null, watching = new Map();

  async function post(path, body) {
    try {
      const r = await fetch(path, { method: "POST", body: JSON.stringify(body) });
      return { status: r.status, ...(await r.json()) };
    } catch { return { error: "Can't reach the server. Try again." }; }
  }
  function avatarEl(name, src, size) {
    if (src) {
      const i = document.createElement("img");
      i.className = "av" + (size < 36 ? " sm" : ""); i.src = src; i.alt = "";
      return i;
    }
    const d = document.createElement("div");
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.codePointAt(0)) % 360;
    d.className = "av" + (size < 36 ? " sm" : "");
    d.style.background = "hsl(" + h + ",55%,42%)";
    d.textContent = [...name][0].toUpperCase();
    return d;
  }
  async function cropAvatar(file) {
    const bmp = await createImageBitmap(file);
    const s = Math.min(bmp.width, bmp.height), c = document.createElement("canvas");
    c.width = c.height = 112;
    const g = c.getContext("2d");
    g.fillStyle = "#fff"; g.fillRect(0, 0, 112, 112);
    g.drawImage(bmp, (bmp.width - s) / 2, (bmp.height - s) / 2, s, s, 0, 0, 112, 112);
    return c.toDataURL("image/jpeg", 0.8);
  }
  function showMyAvatar() { $("myav").replaceChildren(avatarEl(me || "?", myAvatar, 36)); }
  function showPick() {
    if (joinAvatar) { const i = document.createElement("img"); i.src = joinAvatar; i.alt = ""; $("pick").replaceChildren(i); }
    else $("pick").textContent = "+ Photo";
  }
  function add(m) {
    const list = $("list");
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    const el = document.createElement("div");
    el.className = "msg" + (m.name === me ? " me" : "");
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = m.name + " · " + new Date(m.time).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"});
    const body = document.createElement("div");
    body.textContent = m.text;
    const box = document.createElement("div");
    box.className = "content";
    el.append(avatarEl(m.name, m.avatar, 36), box);
    box.append(meta);
    if (m.text) box.append(body);
    if (m.image) {
      const img = document.createElement("img");
      img.src = m.image;
      img.alt = "Picture from " + m.name;
      img.onclick = () => { $("zoom").firstElementChild.src = m.image; $("zoom").hidden = false; };
      box.append(img);
    }
    list.append(el);
    while (list.children.length > 300) list.firstChild.remove();
    if (atBottom || m.name === me) list.scrollTop = list.scrollHeight;
  }
  function kick(msg) {
    stopVoice(); stopShare(); stopAllWatching();
    stream?.close();
    $("chat").hidden = true;
    $("join").hidden = false;
    $("joinError").textContent = msg;
  }
  $("avfile2").onchange = async () => {
    const f = $("avfile2").files[0]; $("avfile2").value = "";
    if (!f || !f.type.startsWith("image/")) return;
    try {
      const a = await cropAvatar(f);
      const r = await post("/avatar", { token, avatar: a });
      if (r.status === 401) return kick(r.error);
      if (r.error) return $("chatError").textContent = r.error;
      myAvatar = a; showMyAvatar(); $("chatError").textContent = "";
    } catch { $("chatError").textContent = "Couldn't use that picture."; }
  };
  $("pick").onclick = () => $("avfile").click();
  $("avfile").onchange = async () => {
    const f = $("avfile").files[0]; $("avfile").value = "";
    if (!f || !f.type.startsWith("image/")) return;
    try { joinAvatar = await cropAvatar(f); showPick(); $("joinError").textContent = ""; }
    catch { $("joinError").textContent = "Couldn't use that picture."; }
  };
  $("myav").onclick = () => $("avfile2").click();
  $("joinForm").onsubmit = async e => {
    e.preventDefault();
    const r = await post("/join", { name: $("name").value, avatar: joinAvatar });
    if (r.error) return $("joinError").textContent = r.error;
    token = r.token; me = r.name; myId = r.id; myAvatar = joinAvatar; showMyAvatar();
    $("join").hidden = true; $("chat").hidden = false; $("text").focus();
    stream = new EventSource("/events?token=" + token);
    stream.addEventListener("history", e => { $("list").replaceChildren(); JSON.parse(e.data).forEach(add); });
    stream.addEventListener("message", e => add(JSON.parse(e.data)));
    stream.addEventListener("online", e => $("online").textContent = "● " + e.data + " online");
    stream.addEventListener("voice", e => { voiceUsers = JSON.parse(e.data); renderVoice(); });
    stream.addEventListener("signal", e => onSignal(JSON.parse(e.data)));
    stream.addEventListener("share", e => { share = JSON.parse(e.data) || []; renderShare(); });
    stream.addEventListener("sharesig", e => onShareSig(JSON.parse(e.data)));
    stream.onerror = () => { if (stream.readyState === 2) kick("You got disconnected. Pick your name again."); };
  };
  // ---- Voice chat (WebRTC mesh: everyone connects directly to everyone) ----
  const ICE = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }] };

  function renderVoice() {
    const inVoice = !!voice;
    $("vjoin").hidden = inVoice;
    $("vmute").hidden = !inVoice;
    $("vleave").hidden = !inVoice;
    const box = $("voicenames");
    if (!voiceUsers.length) box.textContent = "Nobody in voice yet";
    else box.replaceChildren(...voiceUsers.map(u => {
      const t = document.createElement("div");
      t.className = "vp"; t.dataset.id = u.id;
      const n = document.createElement("span");
      n.textContent = u.id === myId ? u.name + " (you)" : u.name;
      t.append(avatarEl(u.name, u.avatar, 28), n);
      return t;
    }));
    if (voice) for (const id of [...voice.peers.keys()])
      if (!voiceUsers.some(u => u.id === id)) closePeer(id);
  }
  function watchLevel(id, stream) {
    if (!voice?.ctx) return;
    try {
      const an = voice.ctx.createAnalyser();
      an.fftSize = 512;
      voice.ctx.createMediaStreamSource(stream).connect(an);
      voice.an.set(id, { an, buf: new Uint8Array(an.fftSize) });
    } catch {}
  }
  function speakTick() {
    if (!voice) return;
    for (const [id, x] of voice.an) {
      x.an.getByteTimeDomainData(x.buf);
      let max = 0;
      for (const v of x.buf) max = Math.max(max, Math.abs(v - 128));
      const tile = $("voicenames").querySelector('[data-id="' + id + '"]');
      if (tile) tile.classList.toggle("speaking", max > 8);
    }
  }
  function signal(to, data) {
    return post("/voice/signal", { token, to, data });
  }
  function getPeer(id) {
    let p = voice.peers.get(id);
    if (p) return p;
    const pc = new RTCPeerConnection(ICE);
    p = { pc, queue: [], audio: document.createElement("audio") };
    p.audio.autoplay = true;
    pc.addEventListener("track", e => watchLevel(id, e.streams[0]));
    $("audios").append(p.audio);
    voice.stream.getTracks().forEach(t => pc.addTrack(t, voice.stream));
    pc.onicecandidate = e => { if (e.candidate) signal(id, { candidate: e.candidate }); };
    pc.ontrack = e => { p.audio.srcObject = e.streams[0]; p.audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") $("chatError").textContent = "Couldn't connect audio with someone (strict network?)."; };
    voice.peers.set(id, p);
    return p;
  }
  function closePeer(id) {
    voice?.an.delete(id);
    const p = voice?.peers.get(id);
    if (!p) return;
    p.pc.close(); p.audio.remove();
    voice.peers.delete(id);
  }
  async function onSignal(m) {
    if (!voice) return;
    const p = getPeer(m.from), d = m.data;
    try {
      if (d.sdp) {
        await p.pc.setRemoteDescription(d.sdp);
        for (const c of p.queue.splice(0)) await p.pc.addIceCandidate(c);
        if (d.sdp.type === "offer") {
          await p.pc.setLocalDescription(await p.pc.createAnswer());
          signal(m.from, { sdp: p.pc.localDescription });
        }
      } else if (d.candidate) {
        if (p.pc.remoteDescription) await p.pc.addIceCandidate(d.candidate);
        else p.queue.push(d.candidate);
      }
    } catch (err) { console.warn(err); }
  }
  async function startVoice() {
    if (voice) return;
    if (!navigator.mediaDevices?.getUserMedia) return $("chatError").textContent = "Your browser can't do voice here.";
    let mic;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { return $("chatError").textContent = "Couldn't use your microphone. Allow access and try again."; }
    voice = { stream: mic, peers: new Map(), an: new Map() };
    try {
      voice.ctx = new AudioContext(); voice.ctx.resume();
      watchLevel(myId, mic);
      voice.timer = setInterval(speakTick, 120);
    } catch {}
    const r = await post("/voice/join", { token });
    if (r.error) { stopVoice(); return $("chatError").textContent = r.error; }
    $("chatError").textContent = "";
    // Newcomer calls everyone already in voice.
    for (const peer of r.peers) {
      const p = getPeer(peer.id);
      await p.pc.setLocalDescription(await p.pc.createOffer());
      signal(peer.id, { sdp: p.pc.localDescription });
    }
    renderVoice();
  }
  function stopVoice() {
    if (!voice) return;
    for (const id of [...voice.peers.keys()]) closePeer(id);
    voice.stream.getTracks().forEach(t => t.stop());
    clearInterval(voice.timer);
    voice.ctx?.close().catch(() => {});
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

  // ---- Pictures: shrunk and re-saved as JPEG in the browser before sending ----
  let pendingImage = null;
  $("zoom").onclick = () => $("zoom").hidden = true;
  function setImage(dataUrl) {
    pendingImage = dataUrl;
    $("preview").hidden = !dataUrl;
    if (dataUrl) $("previewImg").src = dataUrl;
  }
  async function shrink(file) {
    const bmp = await createImageBitmap(file);
    let side = 1280, q = 0.82;
    for (let i = 0; i < 8; i++) {
      const k = Math.min(1, side / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(bmp.width * k));
      c.height = Math.max(1, Math.round(bmp.height * k));
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      const url = c.toDataURL("image/jpeg", q);
      if (url.length < 280000) return url;
      side *= 0.8; q = Math.max(0.5, q - 0.06);
    }
    throw new Error("too big");
  }
  async function pickImage(file) {
    if (!file || !file.type.startsWith("image/")) return;
    try { setImage(await shrink(file)); $("chatError").textContent = ""; }
    catch { $("chatError").textContent = "Couldn't use that picture."; }
  }
  $("attach").onclick = () => $("file").click();
  $("file").onchange = () => { pickImage($("file").files[0]); $("file").value = ""; };
  $("previewX").onclick = () => setImage(null);
  $("text").addEventListener("paste", e => {
    const f = [...e.clipboardData.files].find(f => f.type.startsWith("image/"));
    if (f) { e.preventDefault(); pickImage(f); }
  });

  // ---- Screen sharing: each sharer sends video straight to each viewer ----
  // Messages are tagged r:"s" (from a sharer) or r:"v" (from a viewer), because
  // two people can be sharing to and watching each other at once.
  const MAX_VIEWERS = 6;
  const shareSig = (to, data, r) => post("/share/signal", { token, to, data: { ...data, r } });

  function renderShare() {
    for (const id of [...watching.keys()]) if (!share.some(s => s.id === id)) stopWatching(id, true);
    const mine = !!sharing;
    $("sshare").hidden = mine || !navigator.mediaDevices?.getDisplayMedia;
    $("sstop").hidden = !mine;
    $("watchbtns").replaceChildren(...share.filter(s => s.id !== myId && !watching.has(s.id)).map(s => {
      const b = document.createElement("button");
      b.className = "watch";
      b.textContent = "Watch " + s.name + "'s screen";
      b.onclick = () => watch(s);
      return b;
    }));
  }
  function makeViewerPc(id) {
    const pc = new RTCPeerConnection(ICE);
    const v = { pc, queue: [] };
    pc.onicecandidate = e => { if (e.candidate) shareSig(id, { candidate: e.candidate }, "s"); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") dropViewer(id);
    };
    sharing.viewers.set(id, v);
    return v;
  }
  function dropViewer(id) {
    const v = sharing?.viewers.get(id);
    if (!v) return;
    v.pc.close();
    sharing.viewers.delete(id);
  }
  async function startShare() {
    if (sharing) return;
    let display;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
    } catch { return; }   // they cancelled the picker
    const r = await post("/share/start", { token });
    if (r.error) { display.getTracks().forEach(t => t.stop()); return $("chatError").textContent = r.error; }
    $("chatError").textContent = "";
    sharing = { stream: display, viewers: new Map() };
    const vt = display.getVideoTracks()[0];
    try { vt.contentHint = "detail"; } catch {}
    vt.onended = stopShare;   // the browser's own "Stop sharing" button
    renderShare();
  }
  function stopShare() {
    if (!sharing) return;
    for (const id of [...sharing.viewers.keys()]) dropViewer(id);
    sharing.stream.getTracks().forEach(t => { t.onended = null; t.stop(); });
    sharing = null;
    post("/share/stop", { token });
    renderShare();
  }
  function watch(s) {
    if (watching.has(s.id) || s.id === myId) return;
    const id = s.id, pc = new RTCPeerConnection(ICE);
    const tile = document.createElement("div"), video = document.createElement("video");
    const label = document.createElement("span"), x = document.createElement("button");
    tile.className = "screen"; label.className = "slabel";
    video.autoplay = true; video.playsInline = true; video.controls = true;
    label.textContent = s.name + "'s screen";
    x.textContent = "Stop watching"; x.onclick = () => stopWatching(id);
    tile.append(video, label, x);
    $("screens").append(tile);
    watching.set(id, { pc, queue: [], tile });
    pc.onicecandidate = e => { if (e.candidate) shareSig(id, { candidate: e.candidate }, "v"); };
    pc.ontrack = e => {
      if (!video.srcObject) video.srcObject = e.streams[0];
      video.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") $("chatError").textContent = "Couldn't connect to " + s.name + "'s screen (strict network?)."; };
    shareSig(id, { watch: true }, "v");
    renderShare();
  }
  function stopWatching(id, fromServer) {
    const w = watching.get(id);
    if (!w) return;
    if (!fromServer) shareSig(id, { stop: true }, "v");
    w.pc.close();
    w.tile.remove();
    watching.delete(id);
    renderShare();
  }
  function stopAllWatching() { for (const id of [...watching.keys()]) stopWatching(id); }
  async function onShareSig(m) {
    const d = m.data;
    try {
      if (d.r === "v" && sharing) {                     // a viewer is talking to me, the sharer
        if (d.watch) {
          if (sharing.viewers.size >= MAX_VIEWERS) return shareSig(m.from, { full: true }, "s");
          dropViewer(m.from);
          const v = makeViewerPc(m.from);
          sharing.stream.getTracks().forEach(t => v.pc.addTrack(t, sharing.stream));
          await v.pc.setLocalDescription(await v.pc.createOffer());
          for (const s of v.pc.getSenders()) {
            if (s.track?.kind !== "video") continue;
            const p = s.getParameters();
            if (p.encodings?.length) { p.encodings[0].maxBitrate = 2500000; s.setParameters(p).catch(() => {}); }
          }
          shareSig(m.from, { sdp: v.pc.localDescription }, "s");
        } else if (d.stop) dropViewer(m.from);
        else {
          const v = sharing.viewers.get(m.from);
          if (!v) return;
          if (d.sdp) {
            await v.pc.setRemoteDescription(d.sdp);
            for (const c of v.queue.splice(0)) await v.pc.addIceCandidate(c);
          } else if (d.candidate) {
            if (v.pc.remoteDescription) await v.pc.addIceCandidate(d.candidate); else v.queue.push(d.candidate);
          }
        }
      } else if (d.r === "s" && watching.has(m.from)) {  // a sharer is talking to me, the viewer
        const w = watching.get(m.from);
        if (d.full) { $("chatError").textContent = "That screen share is full right now."; stopWatching(m.from, true); }
        else if (d.sdp) {
          await w.pc.setRemoteDescription(d.sdp);
          for (const c of w.queue.splice(0)) await w.pc.addIceCandidate(c);
          await w.pc.setLocalDescription(await w.pc.createAnswer());
          shareSig(m.from, { sdp: w.pc.localDescription }, "v");
        } else if (d.candidate) {
          if (w.pc.remoteDescription) await w.pc.addIceCandidate(d.candidate); else w.queue.push(d.candidate);
        }
      }
    } catch (err) { console.warn(err); }
  }
  $("sshare").onclick = startShare;
  $("sstop").onclick = stopShare;
  renderShare();

  $("send").onsubmit = async e => {
    e.preventDefault();
    const text = $("text").value, image = pendingImage;
    if (!text.trim() && !image) return;
    $("text").value = ""; setImage(null);
    const r = await post("/message", { token, text, image });
    if (r.status === 401) return kick(r.error);
    $("chatError").textContent = r.error || "";
    if (r.error) { if (!$("text").value) $("text").value = text; if (!pendingImage) setImage(image); }
  };
</script>
</html>`;
