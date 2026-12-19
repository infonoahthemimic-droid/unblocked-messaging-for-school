// The Big Chat: one public chat room with accounts.
// Needs a Postgres database: set DATABASE_URL, then run: node server.js
const http = require("http");
const crypto = require("crypto");
const { promisify } = require("util");
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Paste your Postgres connection string into it (see the setup steps).");
  process.exit(1);
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
pool.on("error", e => console.error("Database error:", e.message));
const q = (text, params) => pool.query(text, params);
const scrypt = promisify(crypto.scrypt);

const PORT = process.env.PORT || 3000;
const history = [];          // the last 200 messages (kept in memory, saved in the database)
const clients = new Map();   // open connection -> user
const users = new Map();     // account id -> signed-in user (loaded when they are active)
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
// ---- accounts ----
const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const nameKey = n => n.normalize("NFKC").toLowerCase();
const tokenCache = new Map();   // session token hash -> account id
const tickets = new Map();      // short-lived pass for opening the live connection
let DUMMY_HASH = "";

async function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return salt.toString("hex") + ":" + key.toString("hex");
}
async function checkPw(pw, stored) {
  const [s, k] = String(stored).split(":");
  const key = await scrypt(pw, Buffer.from(s, "hex"), 64);
  const want = Buffer.from(k, "hex");
  return key.length === want.length && crypto.timingSafeEqual(key, want);
}
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  await q("INSERT INTO sessions (token_hash, user_id) VALUES ($1, $2)", [sha(token), userId]);
  return token;
}
async function getLive(id) {
  let u = users.get(id);
  if (u) return u;
  const { rows } = await q("SELECT id, username, avatar FROM accounts WHERE id = $1", [id]);
  if (!rows.length) return null;
  u = users.get(id);
  if (!u) {
    u = { id, name: rows[0].username, avatar: rows[0].avatar, sent: [], seen: Date.now(), voice: false };
    users.set(id, u);
  }
  return u;
}
async function auth(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  const h = sha(token);
  let id = tokenCache.get(h);
  if (!id) {
    const { rows } = await q("SELECT user_id FROM sessions WHERE token_hash = $1 AND created_at > now() - interval '60 days'", [h]);
    if (!rows.length) return null;
    id = rows[0].user_id;
    if (tokenCache.size > 10000) tokenCache.clear();
    tokenCache.set(h, id);
  }
  const u = await getLive(id);
  if (u) u.seen = Date.now();
  return u;
}
const profile = (u, token) => ({ token, id: u.id, name: u.name, avatar: u.avatar });

// Simple attempt limits (in memory): max tries per key per window.
const tries = new Map();
const limited = (key, max) => { const t = tries.get(key); return !!t && t.reset > Date.now() && t.n >= max; };
function note(key, windowMs) {
  const now = Date.now();
  let t = tries.get(key);
  if (!t || t.reset <= now) t = { n: 0, reset: now + windowMs };
  t.n++;
  tries.set(key, t);
}
const ipOf = req => (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";

async function init() {
  await q(`CREATE TABLE IF NOT EXISTS accounts (
    id text PRIMARY KEY, username text NOT NULL, username_key text NOT NULL UNIQUE,
    pass_hash text NOT NULL, avatar text, created_at timestamptz NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS messages (
    id bigserial PRIMARY KEY, user_id text, username text NOT NULL, avatar text,
    text text NOT NULL DEFAULT '', image text, created_at timestamptz NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS friendships (
    a text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    b text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    requester text NOT NULL, status text NOT NULL DEFAULT 'pending',
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (a, b), CHECK (a < b))`);
  await q("CREATE INDEX IF NOT EXISTS friendships_b ON friendships (b)");
  await q(`CREATE TABLE IF NOT EXISTS dms (
    id bigserial PRIMARY KEY, from_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    to_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    text text NOT NULL DEFAULT '', image text, seen boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now())`);
  await q("CREATE INDEX IF NOT EXISTS dms_pair ON dms (from_id, to_id, id)");
  await q("CREATE INDEX IF NOT EXISTS dms_to ON dms (to_id, from_id, id)");
  await q("DELETE FROM sessions WHERE created_at < now() - interval '60 days'");
  DUMMY_HASH = await hashPw("not-a-real-password");
  const { rows } = await q(`SELECT username, avatar, text, image,
    (extract(epoch from created_at) * 1000)::bigint AS t FROM messages ORDER BY id DESC LIMIT 200`);
  for (const r of rows.reverse()) {
    const m = { name: r.username, text: r.text, time: Number(r.t) };
    if (r.avatar) m.avatar = r.avatar;
    if (r.image) m.image = r.image;
    history.push(m);
  }
}

// ---- friends, private messages and private calls ----
const validImage = a =>
  typeof a === "string" && a.length <= 300000 &&
  /^data:image\/jpeg;base64,[A-Za-z0-9+\/]+={0,2}$/.test(a) &&
  Buffer.from(a.slice(23, 31), "base64")[0] === 0xff;
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const isOn = u => [...clients.values()].includes(u);
const calls = new Map();   // call id -> { id, a, b, state, timer }

async function areFriends(x, y) {
  if (typeof y !== "string" || x === y) return false;
  const [lo, hi] = pair(x, y);
  const { rows } = await q("SELECT 1 FROM friendships WHERE a = $1 AND b = $2 AND status = 'accepted'", [lo, hi]);
  return rows.length > 0;
}
async function pushFriends(user) {
  const { rows } = await q(`SELECT f.status, f.requester, o.id, o.username, o.avatar FROM friendships f
    JOIN accounts o ON o.id = CASE WHEN f.a = $1 THEN f.b ELSE f.a END WHERE f.a = $1 OR f.b = $1`, [user.id]);
  const un = await q("SELECT from_id, count(*)::int AS n FROM dms WHERE to_id = $1 AND NOT seen GROUP BY from_id", [user.id]);
  const unread = new Map(un.rows.map(r => [r.from_id, r.n]));
  const on = new Set([...clients.values()].map(u => u.id));
  const out = { friends: [], incoming: [], outgoing: [] };
  for (const r of rows) {
    const p = { id: r.id, name: r.username, avatar: r.avatar };
    if (r.status === "accepted") out.friends.push({ ...p, online: on.has(r.id), unread: unread.get(r.id) || 0 });
    else if (r.requester === user.id) out.outgoing.push(p);
    else out.incoming.push(p);
  }
  user.friendIds = new Set(out.friends.map(f => f.id));
  sendTo(user, "friends", out);
}
function refreshUsers(...ids) {
  for (const id of ids) {
    const u = users.get(id);
    if (u && isOn(u)) pushFriends(u).catch(() => {});
  }
}
function presence(user, online) {
  for (const id of user.friendIds || []) {
    const t = users.get(id);
    if (t) sendTo(t, "presence", { id: user.id, online });
  }
}
function endCall(call, reason) {
  clearTimeout(call.timer);
  calls.delete(call.id);
  for (const u of [call.a, call.b]) {
    if (u.call === call.id) u.call = null;
    sendTo(u, "call", { type: "ended", id: call.id, reason });
  }
}
function dropCallOf(user, reason) {
  const c = user.call && calls.get(user.call);
  if (c) endCall(c, reason);
  user.call = null;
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
    Promise.resolve().then(() => cb(b)).catch(err => {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: "Something went wrong. Try again." });
    });
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE);
  }

  if (req.method === "POST" && url.pathname === "/register") {
    return readBody(req, res, async b => {
      const ip = ipOf(req);
      if (limited("r:" + ip, 5)) return json(res, 429, { error: "Too many new accounts from your network. Try again later." });
      const name = clean(b.name, 24);
      if (!/^[\p{L}\p{N}_. -]{2,24}$/u.test(name))
        return json(res, 400, { error: "Usernames are 2 to 24 letters, numbers, spaces, dots, dashes or underscores." });
      if (typeof b.password !== "string" || b.password.length < 8 || b.password.length > 128)
        return json(res, 400, { error: "Your password needs at least 8 characters." });
      if (b.avatar != null && !validAvatar(b.avatar)) return json(res, 400, { error: "That profile picture didn't work." });
      const id = crypto.randomBytes(6).toString("hex");
      const passHash = await hashPw(b.password);
      try {
        await q("INSERT INTO accounts (id, username, username_key, pass_hash, avatar) VALUES ($1, $2, $3, $4, $5)",
          [id, name, nameKey(name), passHash, b.avatar || null]);
      } catch (e) {
        if (e.code === "23505") return json(res, 409, { error: "That username is taken. Try another." });
        throw e;
      }
      note("r:" + ip, 60 * 60 * 1000);
      const user = await getLive(id);
      json(res, 200, profile(user, await newSession(id)));
    }, 40000);
  }

  if (req.method === "POST" && url.pathname === "/login") {
    return readBody(req, res, async b => {
      const ip = ipOf(req), name = clean(b.name, 24), key = nameKey(name);
      if (limited("u:" + key, 10) || limited("i:" + ip, 40))
        return json(res, 429, { error: "Too many tries. Wait 15 minutes and try again." });
      const { rows } = await q("SELECT id, pass_hash FROM accounts WHERE username_key = $1", [key]);
      const pw = typeof b.password === "string" ? b.password.slice(0, 128) : "";
      const ok = await checkPw(pw, rows.length ? rows[0].pass_hash : DUMMY_HASH);
      if (!rows.length || !ok) {
        note("u:" + key, 15 * 60 * 1000);
        note("i:" + ip, 15 * 60 * 1000);
        return json(res, 401, { error: "Wrong username or password." });
      }
      tries.delete("u:" + key);
      const user = await getLive(rows[0].id);
      json(res, 200, profile(user, await newSession(user.id)));
    });
  }

  if (req.method === "POST" && url.pathname === "/me") {
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
      json(res, 200, profile(user, undefined));
    });
  }

  if (req.method === "POST" && url.pathname === "/logout") {
    return readBody(req, res, async b => {
      if (typeof b.token === "string") {
        const h = sha(b.token);
        tokenCache.delete(h);
        await q("DELETE FROM sessions WHERE token_hash = $1", [h]);
      }
      json(res, 200, { ok: true });
    });
  }

  // A one-use pass (valid 30 seconds) to open the live connection, so the
  // long-lived login token never appears in a web address.
  if (req.method === "POST" && url.pathname === "/ticket") {
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
      const ticket = crypto.randomBytes(16).toString("hex");
      tickets.set(ticket, { id: user.id, exp: Date.now() + 30000 });
      json(res, 200, { ticket });
    });
  }

  if (req.method === "GET" && url.pathname === "/events") {
    const t = tickets.get(url.searchParams.get("ticket"));
    tickets.delete(url.searchParams.get("ticket"));
    if (!t || t.exp < Date.now()) return json(res, 401, { error: "Log in again" });
    getLive(t.id).then(user => {
      if (!user) return json(res, 401, { error: "Log in again" });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      });
      // One live connection per account: a newer one replaces the older one.
      for (const [old, u] of [...clients]) if (u === user) {
        clients.delete(old);
        old.write("event: replaced\ndata: {}\n\n");
        old.end();
      }
      leaveVoice(user); stopShare(user); dropCallOf(user, "dropped");
      res.write(`event: history\ndata: ${JSON.stringify(history)}\n\n`);
      res.write(`event: voice\ndata: ${JSON.stringify(voiceList())}\n\n`);
      res.write(`event: share\ndata: ${JSON.stringify(shareList())}\n\n`);
      clients.set(res, user);
      online();
      pushFriends(user).then(() => presence(user, true)).catch(() => {});
      res.on("close", () => {
        clients.delete(res);
        user.seen = Date.now();
        if (![...clients.values()].includes(user)) {
          leaveVoice(user); stopShare(user); dropCallOf(user, "dropped");
          presence(user, false);
        }
        online();
      });
    }).catch(err => {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: "Something went wrong." });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/message") {
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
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
      const { rows } = await q("INSERT INTO messages (user_id, username, avatar, text, image) VALUES ($1, $2, $3, $4, $5) RETURNING id",
        [user.id, user.name, msg.avatar || null, text, image]);
      // Keep only the newest 2000 messages and the newest 20 pictures in the database.
      q("DELETE FROM messages WHERE id <= $1::bigint - 2000", [rows[0].id]).catch(() => {});
      if (image) q(`UPDATE messages SET image = NULL, text = CASE WHEN text = '' THEN '[image expired]' ELSE text END
        WHERE image IS NOT NULL AND id NOT IN (SELECT id FROM messages WHERE image IS NOT NULL ORDER BY id DESC LIMIT 20)`).catch(() => {});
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
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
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
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
      if (!validAvatar(b.avatar)) return json(res, 400, { error: "That picture didn't work." });
      await q("UPDATE accounts SET avatar = $1 WHERE id = $2", [b.avatar, user.id]);
      user.avatar = b.avatar;
      user.seen = Date.now();
      if (user.voice) send("voice", voiceList());
      refreshUsers(...(user.friendIds || []));
      json(res, 200, { ok: true });
    }, 40000);
  }

  if (req.method === "POST" && url.pathname.startsWith("/share/")) {
    return readBody(req, res, async b => {
      const user = await auth(b.token);
      if (!user) return json(res, 401, { error: "Please log in again." });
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

  const authed = (fn, limit) => readBody(req, res, async b => {
    const user = await auth(b.token);
    if (!user) return json(res, 401, { error: "Please log in again." });
    await fn(user, b);
  }, limit);

  if (req.method === "POST" && url.pathname.startsWith("/friends/")) {
    return authed(async (user, b) => {
      const act = url.pathname.slice(9);
      if (act === "request") {
        const now = Date.now();
        user.reqs = (user.reqs || []).filter(t => now - t < 10 * 60 * 1000);
        if (user.reqs.length >= 10) return json(res, 429, { error: "Slow down. Try again in a few minutes." });
        user.reqs.push(now);
        const { rows } = await q("SELECT id, username FROM accounts WHERE username_key = $1", [nameKey(clean(b.name, 24))]);
        if (!rows.length) return json(res, 404, { error: "No one has that username." });
        const other = rows[0];
        if (other.id === user.id) return json(res, 400, { error: "That's you!" });
        const [lo, hi] = pair(user.id, other.id);
        const ex = await q("SELECT status, requester FROM friendships WHERE a = $1 AND b = $2", [lo, hi]);
        if (ex.rows.length) {
          const f = ex.rows[0];
          if (f.status === "accepted") return json(res, 409, { error: "You're already friends with " + other.username + "." });
          if (f.requester === user.id) return json(res, 409, { error: "You already sent " + other.username + " a request." });
          await q("UPDATE friendships SET status = 'accepted' WHERE a = $1 AND b = $2", [lo, hi]);
          refreshUsers(user.id, other.id);
          return json(res, 200, { accepted: true, name: other.username });
        }
        const cnt = await q("SELECT count(*)::int AS n FROM friendships WHERE a = $1 OR b = $1", [user.id]);
        if (cnt.rows[0].n >= 200) return json(res, 409, { error: "Your friends list is full." });
        await q("INSERT INTO friendships (a, b, requester) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [lo, hi, user.id]);
        refreshUsers(user.id, other.id);
        return json(res, 200, { sent: true, name: other.username });
      }
      if (typeof b.id !== "string") return json(res, 400, { error: "Bad request" });
      const [lo, hi] = pair(user.id, b.id);
      if (act === "respond") {
        const ex = await q("SELECT 1 FROM friendships WHERE a = $1 AND b = $2 AND status = 'pending' AND requester = $3", [lo, hi, b.id]);
        if (!ex.rows.length) return json(res, 404, { error: "That request is gone." });
        if (b.accept) await q("UPDATE friendships SET status = 'accepted' WHERE a = $1 AND b = $2", [lo, hi]);
        else await q("DELETE FROM friendships WHERE a = $1 AND b = $2", [lo, hi]);
      } else if (act === "remove") {
        await q("DELETE FROM friendships WHERE a = $1 AND b = $2", [lo, hi]);
        const c = user.call && calls.get(user.call);
        if (c && (c.a.id === b.id || c.b.id === b.id)) endCall(c, "hangup");
      } else return json(res, 404, { error: "Not found" });
      refreshUsers(user.id, b.id);
      json(res, 200, { ok: true });
    });
  }

  if (req.method === "POST" && url.pathname.startsWith("/dm/")) {
    return authed(async (user, b) => {
      const act = url.pathname.slice(4);
      const other = act === "send" ? b.to : b.with;
      if (!(await areFriends(user.id, other))) return json(res, 403, { error: "You can only message friends." });
      const both = "((from_id = $1 AND to_id = $2) OR (from_id = $2 AND to_id = $1))";
      if (act === "history") {
        const { rows } = await q(`SELECT id, from_id, to_id, text, image, (extract(epoch from created_at) * 1000)::bigint AS t
          FROM dms WHERE ${both} ORDER BY id DESC LIMIT 100`, [user.id, other]);
        await q("UPDATE dms SET seen = true WHERE to_id = $1 AND from_id = $2 AND NOT seen", [user.id, other]);
        return json(res, 200, { messages: rows.reverse().map(r => ({
          id: r.id, from: r.from_id, to: r.to_id, text: r.text, image: r.image || undefined, time: Number(r.t) })) });
      }
      if (act === "read") {
        await q("UPDATE dms SET seen = true WHERE to_id = $1 AND from_id = $2 AND NOT seen", [user.id, other]);
        return json(res, 200, { ok: true });
      }
      if (act !== "send") return json(res, 404, { error: "Not found" });
      const text = clean(b.text, 500);
      if (b.image != null && !validImage(b.image)) return json(res, 400, { error: "That image didn't work. Try a different one." });
      const image = b.image || null;
      if (!text && !image) return json(res, 400, { error: "Message is empty." });
      const now = Date.now();
      user.dmSent = (user.dmSent || []).filter(t => now - t < 10000);
      if (user.dmSent.length >= 8) return json(res, 429, { error: "Slow down a second." });
      user.dmSent.push(now);
      const { rows } = await q("INSERT INTO dms (from_id, to_id, text, image) VALUES ($1, $2, $3, $4) RETURNING id", [user.id, other, text, image]);
      const msg = { id: rows[0].id, from: user.id, to: other, text, time: now };
      if (image) msg.image = image;
      sendTo(user, "dm", msg);
      const target = users.get(other);
      if (target) sendTo(target, "dm", msg);
      // Keep the newest 1000 messages and newest 10 pictures per conversation.
      q(`DELETE FROM dms WHERE id IN (SELECT id FROM dms WHERE ${both} ORDER BY id DESC OFFSET 1000)`, [user.id, other]).catch(() => {});
      if (image) q(`UPDATE dms SET image = NULL, text = CASE WHEN text = '' THEN '[image expired]' ELSE text END
        WHERE image IS NOT NULL AND ${both} AND id NOT IN (SELECT id FROM dms WHERE image IS NOT NULL AND ${both} ORDER BY id DESC LIMIT 10)`,
        [user.id, other]).catch(() => {});
      json(res, 200, { ok: true });
    }, 400000);
  }

  if (req.method === "POST" && url.pathname.startsWith("/call/")) {
    return authed(async (user, b) => {
      const act = url.pathname.slice(6);
      if (act === "invite") {
        if (user.call) return json(res, 409, { error: "You're already in a call." });
        if (!(await areFriends(user.id, b.to))) return json(res, 403, { error: "You can only call friends." });
        const target = users.get(b.to);
        if (!target || !isOn(target)) return json(res, 409, { error: "They're offline." });
        if (target.call) return json(res, 409, { error: target.name + " is busy." });
        const call = { id: crypto.randomBytes(6).toString("hex"), a: user, b: target, state: "ringing" };
        call.timer = setTimeout(() => { if (call.state === "ringing") endCall(call, "missed"); }, 45000);
        calls.set(call.id, call);
        user.call = target.call = call.id;
        sendTo(target, "call", { type: "incoming", id: call.id, from: { id: user.id, name: user.name, avatar: user.avatar } });
        return json(res, 200, { id: call.id });
      }
      const call = calls.get(b.id);
      if (!call || (call.a !== user && call.b !== user)) return json(res, 404, { error: "That call has ended." });
      const other = call.a === user ? call.b : call.a;
      if (act === "answer") {
        if (call.b !== user || call.state !== "ringing") return json(res, 409, { error: "That call has ended." });
        if (!b.accept) { endCall(call, "declined"); return json(res, 200, { ok: true }); }
        call.state = "active";
        clearTimeout(call.timer);
        sendTo(call.a, "call", { type: "accepted", id: call.id });
        return json(res, 200, { ok: true });
      }
      if (act === "signal") {
        if (call.state !== "active") return json(res, 409, { error: "Not connected yet." });
        sendTo(other, "callsig", { id: call.id, data: b.data });
        return json(res, 200, { ok: true });
      }
      if (act === "end") {
        endCall(call, call.state === "ringing" && call.a === user ? "cancelled" : "hangup");
        return json(res, 200, { ok: true });
      }
      json(res, 404, { error: "Not found" });
    });
  }

  json(res, 404, { error: "Not found" });
});

init()
  .then(() => server.listen(PORT, () => console.log(`Chat running at http://localhost:${PORT}`)))
  .catch(e => { console.error("Couldn't start:", e.message); process.exit(1); });

// Keep connections alive, and tidy up idle sessions and old attempts.
setInterval(() => {
  for (const res of clients.keys()) res.write(": ping\n\n");
  const active = new Set(clients.values());
  for (const [id, u] of users)
    if (!active.has(u) && Date.now() - u.seen > 30 * 60 * 1000) users.delete(id);
  const now = Date.now();
  for (const [k, t] of tickets) if (t.exp < now) tickets.delete(k);
  for (const [k, t] of tries) if (t.reset < now) tries.delete(k);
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
  #tabs { display: flex; gap: 8px; justify-content: center; margin-top: 16px; }
  #tabs button { background: #24212f; padding: 8px 14px; }
  #tabs button.on { background: #8b6cff; }
  header > div:last-child { gap: 12px; }
  #logout { padding: 6px 12px; font-size: 13px; background: #3a3550; }
  .error { color: #ff8b9a; min-height: 1.4em; font-size: 14px; margin: 8px 0; }
  #chat { width: min(1100px, 100%); display: flex; }
  #main { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 0 12px 8px; }
  #side { width: 250px; flex: none; background: #181622; padding: 12px 8px; display: flex; flex-direction: column; gap: 4px; overflow-y: auto; }
  .sitem { display: flex; align-items: center; gap: 10px; width: 100%; background: none; text-align: left; padding: 8px; border-radius: 10px; font-weight: 500; color: #f2f0f7; }
  .sitem:hover { background: #24212f; }
  .sitem.on { background: #2e2950; }
  .nm { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { background: #d94b64; border-radius: 99px; font-size: 12px; padding: 1px 7px; }
  .avwrap { position: relative; flex: none; display: flex; }
  .dot { position: absolute; right: -1px; bottom: -1px; width: 11px; height: 11px; border-radius: 50%; background: #5ee0a0; border: 2px solid #181622; }
  .shead { display: flex; align-items: center; justify-content: space-between; color: #aaa3bd; font-size: 12px; font-weight: 700; letter-spacing: .06em; padding: 10px 8px 4px; text-transform: uppercase; }
  .shead button { padding: 2px 10px; font-size: 16px; background: #3a3550; }
  .req { display: flex; align-items: center; gap: 8px; padding: 6px 8px; font-size: 14px; }
  .req button { padding: 4px 10px; font-size: 14px; background: #3a3550; }
  button.yes, .req .yes { background: #2f9e6e; }
  button.danger { background: #d94b64; }
  .sempty { color: #aaa3bd; font-size: 13px; padding: 6px 8px; }
  #menu { display: none; margin-right: 8px; padding: 6px 12px; background: #3a3550; }
  #menu.alert { box-shadow: 0 0 0 2px #d94b64; }
  #sbback { position: fixed; inset: 0; background: rgba(0,0,0,.5); z-index: 15; }
  #dmhead { display: flex; align-items: center; gap: 10px; padding: 8px 4px; border-bottom: 1px solid #24212f; margin-bottom: 6px; }
  .dmwho { display: flex; flex-direction: column; flex: 1; min-width: 0; }
  #dmstat { font-size: 12px; color: #aaa3bd; }
  #dmstat.on { color: #5ee0a0; }
  #dmcall { padding: 8px 14px; background: #2f9e6e; }
  #dmcall:disabled { opacity: .4; cursor: not-allowed; }
  #callbar { display: flex; align-items: center; gap: 10px; background: #1f3a2e; padding: 8px 12px; margin-top: 8px; border-radius: 12px; }
  #callbar button { padding: 6px 12px; font-size: 14px; }
  #callname { flex: 1; min-width: 0; }
  #dialog, #incoming { position: fixed; inset: 0; background: rgba(0,0,0,.6); display: flex; align-items: center; justify-content: center; z-index: 30; }
  #incoming { z-index: 40; }
  #dialogBox, #incomingBox { background: #1d1a28; border-radius: 16px; padding: 24px; width: min(340px, 90vw); display: flex; flex-direction: column; gap: 12px; align-items: center; text-align: center; }
  #dialogBox form { display: flex; flex-direction: column; gap: 10px; width: 100%; }
  #dialogBox h3 { margin: 0; }
  .pcard { display: flex; flex-direction: column; align-items: center; gap: 12px; }
  .pcard .av { width: 72px; height: 72px; font-size: 30px; }
  .row2 { display: flex; gap: 10px; }
  .okmsg { color: #5ee0a0; font-size: 14px; min-height: 1.4em; }
  #toast { position: fixed; bottom: 90px; left: 50%; transform: translateX(-50%); background: #3a3550; padding: 10px 16px; border-radius: 12px; z-index: 50; max-width: 90vw; }
  @media (max-width: 760px) {
    #side { position: fixed; inset: 0 auto 0 0; width: min(300px, 85vw); z-index: 20; transform: translateX(-100%); transition: transform .2s; }
    #side.open { transform: none; }
    #menu { display: inline-block; }
  }
  header { display: flex; justify-content: space-between; align-items: center; padding: 16px 4px; }
  header b { font-size: 20px; }
  #online { color: #5ee0a0; font-size: 14px; }
  #list, #dmlist { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding: 4px; }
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
  <p>One room. Everyone's in it.</p>
  <div id="tabs"><button type="button" id="tabLogin" class="on">Log in</button><button type="button" id="tabReg">Create account</button></div>
  <form id="joinForm">
    <button id="pick" type="button" title="Choose a profile picture" hidden>+ Photo</button>
    <input id="avfile" type="file" accept="image/*" hidden>
    <input id="name" placeholder="Username" maxlength="24" autocomplete="username" autofocus>
    <input id="pass" type="password" placeholder="Password" maxlength="128" autocomplete="current-password">
    <button id="joinBtn">Log in</button>
  </form>
  <div class="error" id="joinError"></div>
</div>
<div id="chat" hidden>
  <aside id="side">
    <button class="sitem" id="roomItem" type="button"><span class="avwrap"><span class="av" style="background:#8b6cff">#</span></span><span class="nm">Big Chat</span></button>
    <div class="shead"><span>Friends</span><button id="addBtn" type="button" title="Add a friend">+</button></div>
    <div id="sideList"></div>
  </aside>
  <div id="sbback" hidden></div>
  <div id="main">
  <div id="callbar" hidden><span id="callav"></span><span id="callname"></span><button id="callmute" class="alt" type="button" hidden>Mute</button><button id="callhang" class="danger" type="button">Hang up</button></div>
  <header><div><button id="menu" type="button" title="Friends">☰</button><button id="myav" type="button" title="Change your profile picture"></button><b>The Big Chat</b></div><div><span id="online"></span><button id="logout" type="button">Log out</button></div></header>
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
  <div id="dmhead" hidden><span id="dmav"></span><div class="dmwho"><b id="dmname"></b><span id="dmstat"></span></div><button id="dmcall" type="button">📞 Call</button></div>
  <div id="list"></div>
  <div id="dmlist" hidden></div>
  <div class="error" id="chatError"></div>
  <div id="preview" hidden><img id="previewImg" alt=""><button id="previewX" type="button">Remove</button></div>
  <form id="send">
    <button class="alt" id="attach" type="button" title="Add a picture">📎</button>
    <input id="file" type="file" accept="image/*" hidden>
    <input id="text" placeholder="Say something..." maxlength="500" autocomplete="off">
    <button>Send</button>
  </form>
  </div>
</div>
<div id="dialog" hidden><div id="dialogBox"></div></div>
<div id="incoming" hidden><div id="incomingBox"></div></div>
<div id="toast" hidden></div>
<input id="avfile2" type="file" accept="image/*" hidden>
<div id="zoom" hidden><img alt=""></div>
<script>
  const $ = id => document.getElementById(id);
  let friendsData = { friends: [], incoming: [], outgoing: [] }, view = null, call = null, incomingCall = null, mode = "login", joinAvatar = null, myAvatar = null, token, me, myId, stream, voice = null, voiceUsers = [], share = [], sharing = null, watching = new Map();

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
  function add(m, list = $("list")) {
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
    const av = avatarEl(m.name, m.avatar, 36);
    if (list.id === "list") {          // click a name or picture in the main chat to see their profile
      av.style.cursor = meta.style.cursor = "pointer";
      av.onclick = meta.onclick = () => openProfile(m.name, m.avatar);
    }
    el.append(av, box);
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
  function kick(msg, forget) {
    stopVoice(); stopShare(); stopAllWatching(); hangUp(); hideIncoming();
    friendsData = { friends: [], incoming: [], outgoing: [] };
    setView(null); closeDialog();
    stream?.close(); stream = null;
    if (forget) { token = null; try { localStorage.removeItem("bigchat_token"); } catch {} }
    $("chat").hidden = true;
    $("join").hidden = false;
    $("joinError").textContent = msg || "";
  }
  $("avfile2").onchange = async () => {
    const f = $("avfile2").files[0]; $("avfile2").value = "";
    if (!f || !f.type.startsWith("image/")) return;
    try {
      const a = await cropAvatar(f);
      const r = await post("/avatar", { token, avatar: a });
      if (r.status === 401) return kick(r.error, true);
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
  function setMode(m) {
    mode = m;
    $("tabLogin").classList.toggle("on", m === "login");
    $("tabReg").classList.toggle("on", m === "register");
    $("pick").hidden = m === "login";
    $("joinBtn").textContent = m === "login" ? "Log in" : "Create account";
    $("pass").autocomplete = m === "login" ? "current-password" : "new-password";
    $("pass").placeholder = m === "login" ? "Password" : "Password (8+ characters)";
    $("joinError").textContent = "";
  }
  $("tabLogin").onclick = () => setMode("login");
  $("tabReg").onclick = () => setMode("register");
  $("joinForm").onsubmit = async e => {
    e.preventDefault();
    $("joinBtn").disabled = true;
    const r = await post(mode === "login" ? "/login" : "/register",
      { name: $("name").value, password: $("pass").value, avatar: mode === "register" ? joinAvatar : undefined });
    $("joinBtn").disabled = false;
    if (r.error) return $("joinError").textContent = r.error;
    $("pass").value = "";
    enter(r);
  };
  function enter(r) {
    token = r.token || token; me = r.name; myId = r.id; myAvatar = r.avatar || null; showMyAvatar();
    try { localStorage.setItem("bigchat_token", token); } catch {}
    $("join").hidden = true; $("chat").hidden = false; $("text").focus();
    connect();
  }
  async function connect() {
    if ($("chat").hidden || !token) return;
    const t = await post("/ticket", { token });
    if (t.status === 401) return kick("Your session expired. Please log in again.", true);
    if (t.error) return setTimeout(connect, 3000);
    stream?.close();
    stream = new EventSource("/events?ticket=" + t.ticket);
    stream.addEventListener("history", e => { $("list").replaceChildren(); JSON.parse(e.data).forEach(m => add(m)); });
    stream.addEventListener("message", e => add(JSON.parse(e.data)));
    stream.addEventListener("online", e => $("online").textContent = "● " + e.data + " online");
    stream.addEventListener("voice", e => { voiceUsers = JSON.parse(e.data); renderVoice(); });
    stream.addEventListener("signal", e => onSignal(JSON.parse(e.data)));
    stream.addEventListener("share", e => { share = JSON.parse(e.data) || []; renderShare(); });
    stream.addEventListener("sharesig", e => onShareSig(JSON.parse(e.data)));
    stream.addEventListener("friends", e => {
      friendsData = JSON.parse(e.data);
      const f = view && friendById(view);
      if (view && !f) return setView(null);
      if (f) { f.unread = 0; post("/dm/read", { token, with: view }); }
      renderSide();
    });
    stream.addEventListener("presence", e => {
      const p = JSON.parse(e.data), f = friendById(p.id);
      if (f) { f.online = p.online; renderSide(); }
    });
    stream.addEventListener("dm", e => onDm(JSON.parse(e.data)));
    stream.addEventListener("call", e => onCallEvent(JSON.parse(e.data)));
    stream.addEventListener("callsig", e => onCallSig(JSON.parse(e.data)));
    stream.addEventListener("replaced", () => kick("You're logged in somewhere else. Log in again to use the chat here."));
    stream.onerror = () => {
      if (stream.readyState !== 2) return;       // the browser is retrying by itself
      stopVoice(); stopShare(); stopAllWatching(); hangUp();
      setTimeout(connect, 1500);                 // the one-use pass was spent: get a new one
    };
  }
  $("logout").onclick = async () => {
    stopVoice(); stopShare(); stopAllWatching(); hangUp();
    await post("/logout", { token });
    kick("", true);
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
    if (call) return $("chatError").textContent = "You're in a private call. Hang up first.";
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
    const r = view ? await post("/dm/send", { token, to: view, text, image })
                   : await post("/message", { token, text, image });
    if (r.status === 401) return kick(r.error, true);
    $("chatError").textContent = r.error || "";
    if (r.error) { if (!$("text").value) $("text").value = text; if (!pendingImage) setImage(image); }
  };
  // ---- Friends, private messages and private calls ----
  const friendById = id => friendsData.friends.find(f => f.id === id);
  function mk(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => t.hidden = true, 4000);
  }
  function openDialog(...nodes) { $("dialogBox").replaceChildren(...nodes); $("dialog").hidden = false; }
  function closeDialog() { $("dialog").hidden = true; }
  $("dialog").onclick = e => { if (e.target === $("dialog")) closeDialog(); };
  function openSide() { $("side").classList.add("open"); $("sbback").hidden = false; }
  function closeSide() { $("side").classList.remove("open"); $("sbback").hidden = true; }
  $("menu").onclick = openSide;
  $("sbback").onclick = closeSide;

  async function friendAct(path, body) {
    const r = await post(path, { token, ...body });
    if (r.status === 401) kick(r.error, true);
    else if (r.error) toast(r.error);
    return r;
  }
  function renderSide() {
    $("roomItem").classList.toggle("on", view === null);
    const { friends, incoming, outgoing } = friendsData, parts = [];
    if (incoming.length) {
      parts.push(mk("div", "shead", "Requests (" + incoming.length + ")"));
      for (const p of incoming) {
        const row = mk("div", "req"), yes = mk("button", "yes", "✓"), no = mk("button", "", "✕");
        yes.title = "Accept"; no.title = "Decline";
        yes.onclick = () => friendAct("/friends/respond", { id: p.id, accept: true });
        no.onclick = () => friendAct("/friends/respond", { id: p.id, accept: false });
        row.append(avatarEl(p.name, p.avatar, 28), mk("span", "nm", p.name), yes, no);
        parts.push(row);
      }
      parts.push(mk("div", "shead", "Friends"));
    }
    const sorted = [...friends].sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
    for (const f of sorted) {
      const b = mk("button", "sitem" + (view === f.id ? " on" : ""));
      b.type = "button";
      const w = mk("span", "avwrap");
      w.append(avatarEl(f.name, f.avatar, 36));
      if (f.online) w.append(mk("span", "dot"));
      b.append(w, mk("span", "nm", f.name));
      if (f.unread) b.append(mk("span", "badge", String(f.unread)));
      b.onclick = () => { setView(f.id); closeSide(); };
      parts.push(b);
    }
    if (!friends.length && !incoming.length)
      parts.push(mk("div", "sempty", "No friends yet. Press + to add someone, or click a name in the chat."));
    if (outgoing.length) {
      parts.push(mk("div", "shead", "Sent requests"));
      for (const p of outgoing) {
        const row = mk("div", "req"), x = mk("button", "", "Cancel");
        x.onclick = () => friendAct("/friends/remove", { id: p.id });
        row.append(avatarEl(p.name, p.avatar, 28), mk("span", "nm", p.name), x);
        parts.push(row);
      }
    }
    $("sideList").replaceChildren(...parts);
    $("menu").classList.toggle("alert", incoming.length > 0 || friends.some(f => f.unread));
    renderDmHead();
  }
  function renderDmHead() {
    const f = view && friendById(view);
    if (!f) return;
    $("dmav").replaceChildren(avatarEl(f.name, f.avatar, 36));
    $("dmname").textContent = f.name;
    $("dmstat").textContent = f.online ? "Online" : "Offline";
    $("dmstat").className = f.online ? "on" : "";
    $("dmcall").disabled = !f.online || !!call;
  }
  function setView(id) {
    if (id && !friendById(id)) id = null;
    view = id;
    const dm = !!id;
    $("list").hidden = dm; $("dmlist").hidden = !dm; $("dmhead").hidden = !dm;
    $("voicebar").hidden = dm; $("screens").hidden = dm;
    const f = dm && friendById(id);
    $("text").placeholder = dm ? "Message " + f.name : "Say something...";
    $("chatError").textContent = "";
    setImage(null);
    if (dm) { f.unread = 0; loadDm(id); }
    else $("list").scrollTop = $("list").scrollHeight;
    renderSide();
  }
  async function loadDm(id) {
    $("dmlist").replaceChildren();
    const r = await post("/dm/history", { token, with: id });
    if (r.status === 401) return kick(r.error, true);
    if (r.error) return $("chatError").textContent = r.error;
    if (view !== id) return;
    r.messages.forEach(addDm);
    $("dmlist").scrollTop = $("dmlist").scrollHeight;
  }
  function addDm(m) {
    const mine = m.from === myId, f = friendById(mine ? m.to : m.from);
    add({ name: mine ? me : (f ? f.name : "Friend"), avatar: mine ? myAvatar : (f && f.avatar),
          text: m.text, image: m.image, time: m.time }, $("dmlist"));
  }
  function onDm(m) {
    const other = m.from === myId ? m.to : m.from, f = friendById(other);
    if (view === other) {
      addDm(m);
      if (m.from !== myId) post("/dm/read", { token, with: other });
    } else if (m.from !== myId && f) {
      f.unread++; renderSide();
      toast("New message from " + f.name);
    }
  }
  function openAdd(prefill) {
    const form = mk("form"), input = mk("input"), msg = mk("div", "error");
    input.placeholder = "Their username"; input.maxLength = 24; input.autocomplete = "off"; input.value = prefill || "";
    form.append(mk("h3", "", "Add a friend"), input, mk("button", "", "Send friend request"), msg);
    form.onsubmit = async e => {
      e.preventDefault();
      const r = await post("/friends/request", { token, name: input.value });
      if (r.status === 401) return kick(r.error, true);
      msg.className = r.error ? "error" : "okmsg";
      msg.textContent = r.error || (r.accepted ? "You're now friends with " + r.name + "!" : "Request sent to " + r.name + ".");
      if (!r.error) input.value = "";
    };
    openDialog(form);
    input.focus();
  }
  $("addBtn").onclick = () => openAdd();
  $("roomItem").onclick = () => { setView(null); closeSide(); };
  function openProfile(name, avatar) {
    const card = mk("div", "pcard");
    card.append(avatarEl(name, avatar, 36), mk("b", "", name));
    const f = friendsData.friends.find(x => x.name === name);
    if (name === me) card.append(mk("div", "sempty", "This is you"));
    else if (f) {
      const b = mk("button", "", "Message");
      b.onclick = () => { closeDialog(); setView(f.id); };
      card.append(b);
    } else if (friendsData.outgoing.some(x => x.name === name)) card.append(mk("div", "sempty", "Friend request sent"));
    else {
      const b = mk("button", "", "Add friend");
      b.onclick = async () => {
        const r = await friendAct("/friends/request", { name });
        if (r && !r.error) { toast(r.accepted ? "You're now friends with " + name + "!" : "Friend request sent to " + name + "."); closeDialog(); }
      };
      card.append(b);
    }
    openDialog(card);
  }

  // Private calls: a direct voice connection between two friends.
  let ringTimer = null, ringCtx = null;
  function ring() {
    stopRing();
    try { ringCtx = ringCtx || new AudioContext(); ringCtx.resume(); } catch { return; }
    const beep = () => {
      const o = ringCtx.createOscillator(), g = ringCtx.createGain();
      o.frequency.value = 520; g.gain.value = 0.06;
      o.connect(g); g.connect(ringCtx.destination);
      o.start(); o.stop(ringCtx.currentTime + 0.35);
    };
    beep(); ringTimer = setInterval(beep, 1500);
  }
  function stopRing() { clearInterval(ringTimer); ringTimer = null; }
  function fmtTime(s) {
    s = Math.floor(s);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  function renderCall() {
    $("callbar").hidden = !call;
    if (call) {
      $("callav").replaceChildren(avatarEl(call.peer.name, call.peer.avatar, 28));
      $("callname").textContent = call.state === "calling" ? "Calling " + call.peer.name + "…"
        : call.state === "connecting" ? "Connecting to " + call.peer.name + "…"
        : "In a call with " + call.peer.name + " · " + fmtTime((Date.now() - call.started) / 1000);
      $("callmute").hidden = call.state !== "active";
      $("callhang").textContent = call.state === "calling" ? "Cancel" : "Hang up";
    }
    renderDmHead();
  }
  setInterval(() => { if (call && call.state === "active") renderCall(); }, 1000);

  async function getMic() {
    if (!navigator.mediaDevices?.getUserMedia) { toast("Your browser can't do calls here."); return null; }
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { toast("Couldn't use your microphone. Allow access and try again."); return null; }
  }
  function cleanupCall() {
    if (!call) return;
    call.pc?.close();
    call.stream.getTracks().forEach(t => t.stop());
    call.audio?.remove();
    call = null;
    $("callmute").textContent = "Mute";
    renderCall();
  }
  function hangUp() {
    if (!call) return;
    const id = call.id;
    cleanupCall();
    if (id && token) post("/call/end", { token, id });
  }
  async function startCall(f) {
    if (call) return toast("You're already in a call.");
    stopVoice();
    const mic = await getMic();
    if (!mic) return;
    call = { id: null, peer: f, state: "calling", stream: mic, queue: [] };
    renderCall();
    const r = await post("/call/invite", { token, to: f.id });
    if (r.status === 401) return kick(r.error, true);
    if (r.error) { cleanupCall(); return toast(r.error); }
    if (call && call.peer === f) call.id = r.id;
  }
  function beginPc(isCaller) {
    const c = call, pc = new RTCPeerConnection(ICE);
    c.pc = pc;
    c.stream.getTracks().forEach(t => pc.addTrack(t, c.stream));
    c.audio = document.createElement("audio");
    c.audio.autoplay = true;
    $("audios").append(c.audio);
    pc.onicecandidate = e => { if (e.candidate) post("/call/signal", { token, id: c.id, data: { candidate: e.candidate } }); };
    pc.ontrack = e => { c.audio.srcObject = e.streams[0]; c.audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => {
      if (call !== c) return;
      if (pc.connectionState === "connected" && c.state !== "active") { c.state = "active"; c.started = Date.now(); renderCall(); }
      if (pc.connectionState === "failed") { toast("Couldn't connect the call (strict network?)."); hangUp(); }
    };
    if (isCaller) (async () => {
      await pc.setLocalDescription(await pc.createOffer());
      post("/call/signal", { token, id: c.id, data: { sdp: pc.localDescription } });
    })();
  }
  async function onCallSig(m) {
    const c = call;
    if (!c || c.id !== m.id || !c.pc) return;
    const d = m.data, pc = c.pc;
    try {
      if (d.sdp) {
        await pc.setRemoteDescription(d.sdp);
        for (const x of c.queue.splice(0)) await pc.addIceCandidate(x);
        if (d.sdp.type === "offer") {
          await pc.setLocalDescription(await pc.createAnswer());
          post("/call/signal", { token, id: c.id, data: { sdp: pc.localDescription } });
        }
      } else if (d.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(d.candidate); else c.queue.push(d.candidate);
      }
    } catch (err) { console.warn(err); }
  }
  function onCallEvent(e) {
    if (e.type === "incoming") {
      if (call || incomingCall) return;
      incomingCall = e;
      const big = mk("div", "pcard"), acc = mk("button", "yes", "Accept"), dec = mk("button", "danger", "Decline"), row = mk("div", "row2");
      acc.onclick = acceptCall; dec.onclick = declineCall;
      row.append(acc, dec);
      big.append(avatarEl(e.from.name, e.from.avatar, 36), mk("b", "", e.from.name + " is calling you"));
      $("incomingBox").replaceChildren(big, row);
      $("incoming").hidden = false;
      ring();
    } else if (e.type === "accepted") {
      if (!call || (call.id && call.id !== e.id)) return;
      call.id = e.id; call.state = "connecting"; renderCall(); beginPc(true);
    } else if (e.type === "ended") {
      if (incomingCall && incomingCall.id === e.id) {
        const n = incomingCall.from.name;
        hideIncoming();
        if (e.reason === "cancelled" || e.reason === "missed") toast("Missed call from " + n + ".");
      }
      if (call && (call.id === e.id || !call.id)) {
        const n = call.peer.name;
        cleanupCall();
        toast(e.reason === "declined" ? n + " declined the call."
          : e.reason === "missed" ? "No answer from " + n + "."
          : e.reason === "dropped" ? "The call ended (connection lost)." : "Call ended.");
      }
    }
  }
  function hideIncoming() { stopRing(); incomingCall = null; $("incoming").hidden = true; }
  async function acceptCall() {
    const e = incomingCall;
    if (!e) return;
    hideIncoming();
    stopVoice();
    const mic = await getMic();
    if (!mic) { post("/call/answer", { token, id: e.id, accept: false }); return; }
    call = { id: e.id, peer: e.from, state: "connecting", stream: mic, queue: [] };
    renderCall();
    beginPc(false);
    const r = await post("/call/answer", { token, id: e.id, accept: true });
    if (r.error) { cleanupCall(); toast(r.error); }
  }
  function declineCall() {
    const e = incomingCall;
    hideIncoming();
    if (e) post("/call/answer", { token, id: e.id, accept: false });
  }
  $("dmcall").onclick = () => { const f = view && friendById(view); if (f) startCall(f); };
  $("callhang").onclick = hangUp;
  $("callmute").onclick = () => {
    const t = call?.stream.getAudioTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    $("callmute").textContent = t.enabled ? "Mute" : "Unmute";
  };
  renderSide();

  // Stay logged in after a refresh.
  (async () => {
    let t = null;
    try { t = localStorage.getItem("bigchat_token"); } catch {}
    if (!t) return;
    token = t;
    const r = await post("/me", { token });
    if (r.status === 401) { token = null; try { localStorage.removeItem("bigchat_token"); } catch {} return; }
    if (r.error) { token = null; $("joinError").textContent = r.error; return; }
    enter(r);
  })();
</script>
</html>`;
