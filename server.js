// Payment details collector. Zero dependencies. Node 18+.
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const readFile = n => { try { return fs.readFileSync(path.join(__dirname, n), "utf8").trim(); } catch { return ""; } };
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || readFile("password.txt");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB = path.join(DATA_DIR, "submissions.json");
if (!ADMIN_PASSWORD) { console.error("No password found. Create a file called password.txt next to server.js containing your password (one line, nothing else)."); process.exit(1); }
const PSK = process.env.PAYSTACK_SECRET_KEY || readFile("paystack-key.txt");
const PS_BASE = process.env.PAYSTACK_BASE || "https://api.paystack.co";
const CSRF = crypto.randomBytes(16).toString("hex");
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(DATA_DIR, { recursive: true });
let rows = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, "utf8")) : [];
const save = () => { fs.writeFileSync(DB + ".tmp", JSON.stringify(rows)); fs.renameSync(DB + ".tmp", DB); };
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const same = (a, b) => { const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest(); return crypto.timingSafeEqual(x, y); };

function authed(req) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const [u, ...p] = Buffer.from(h.slice(6), "base64").toString().split(":");
  return same(u, ADMIN_USER) && same(p.join(":"), ADMIN_PASSWORD);
}
const hits = new Map(); // simple rate limit: 20 submissions / 10 min / IP
function limited(ip) {
  const now = Date.now(), a = (hits.get(ip) || []).filter(t => now - t < 600000);
  a.push(now); hits.set(ip, a); return a.length > 20;
}
function send(res, code, body, type = "text/plain; charset=utf-8", extra = {}) {
  res.writeHead(code, { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...extra });
  res.end(body);
}
function readBody(req, max = 10000) {
  return new Promise((ok, no) => { let d = ""; req.on("data", c => { d += c; if (d.length > max) { no(new Error("big")); req.destroy(); } }); req.on("end", () => ok(d)); });
}

// ---------- Paystack ----------
async function ps(method, p, body) {
  let r;
  try { r = await fetch(PS_BASE + p, { method, headers: { Authorization: "Bearer " + PSK, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { return { net: true }; }
  let j = {}; try { j = await r.json(); } catch {}
  return { http: r.status, ok: r.ok && j.status !== false, j };
}
const BLOCK = new Set(["queued", "received", "pending", "processing", "success", "unknown", "otp"]);
const locked = r => r.pay && BLOCK.has(r.pay.status);
const eligible = r => PSK && r.rcp && (r.nameOk || r.approved) && r.amount > 0 && !locked(r);
const ALIAS = { "Access Bank": "access bank", "Citibank": "citibank", "Ecobank": "ecobank", "Fidelity Bank": "fidelity", "First Bank": "first bank of nigeria", "FCMB": "first city monument", "GTBank": "guaranty trust", "Heritage Bank": "heritage", "Keystone Bank": "keystone", "Kuda": "kuda", "Moniepoint": "moniepoint", "OPay": "opay", "PalmPay": "palmpay", "Polaris Bank": "polaris", "Providus Bank": "providus", "Stanbic IBTC": "stanbic", "Standard Chartered": "standard chartered", "Sterling Bank": "sterling", "Union Bank": "union bank", "UBA": "united bank for africa", "Unity Bank": "unity", "Wema Bank": "wema", "Zenith Bank": "zenith" };
let banks = null;
async function getBanks() {
  if (banks) return banks;
  let all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await ps("GET", `/bank?country=nigeria&currency=NGN&perPage=100&page=${page}`);
    if (!r.ok) return null;
    const d = r.j.data || []; all = all.concat(d); if (d.length < 100) break;
  }
  return (banks = all);
}
function bankCode(name) {
  const k = (ALIAS[name] || "\u0000" + name).toLowerCase();
  const m = banks.filter(b => b.name.toLowerCase().includes(k)).sort((a, b) => a.name.length - b.name.length);
  return m[0] && m[0].code;
}
const toks = s => String(s).toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(t => t.length > 1);
function nameMatch(a, b) { const A = toks(a), B = toks(b), hit = A.filter(t => B.includes(t)).length; return hit > 0 && hit >= Math.min(2, A.length); }

async function verifyAll() {
  if (!PSK) return "Paystack key is not set.";
  if (!(await getBanks())) return "Could not reach Paystack. Check your secret key.";
  const todo = rows.filter(r => !r.rcp && !locked(r)).sort((a, b) => !!a.err - !!b.err).slice(0, 40);
  for (const r of todo) {
    const code = bankCode(r.bank);
    if (!code) { r.err = "Bank not recognised"; continue; }
    const x = await ps("POST", "/transferrecipient", { type: "nuban", name: r.name, account_number: r.acct, bank_code: code, currency: "NGN" });
    if (!x.ok) { r.err = (x.j && x.j.message) || "Could not verify"; continue; }
    r.err = null; r.rcp = x.j.data.recipient_code;
    r.resolved = (x.j.data.details || {}).account_name || ""; r.nameOk = nameMatch(r.name, r.resolved); r.approved = false;
    await sleep(150);
  }
  save();
  return todo.length ? `Checked ${todo.length} entries. Click again if some are still unverified.` : "Nothing left to verify.";
}
async function refreshAll() {
  let n = 0;
  for (const r of rows) {
    if (!r.pay || ["success", "failed", "reversed"].includes(r.pay.status)) continue;
    const x = await ps("GET", "/transfer/verify/" + r.pay.ref);
    if (x.net) continue;
    if (x.http === 404) { r.pay.status = "failed"; r.pay.msg = "Not found at Paystack"; }
    else if (x.ok && x.j.data) { r.pay.status = x.j.data.status; r.pay.code = x.j.data.transfer_code; }
    n++; await sleep(150);
  }
  save(); return `Checked ${n} payments.`;
}
let sending = false;
async function sendAll(expected) {
  if (sending) return "A send is already running.";
  sending = true;
  try {
    const el = rows.filter(eligible), total = el.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    if (!el.length) return "Nothing to send.";
    if (total !== expected) return "The list changed since you reviewed it. Review and try again.";
    let sent = 0;
    for (let i = 0; i < el.length; i += 100) {
      const chunk = el.slice(i, i + 100);
      chunk.forEach(r => { r.pay = { ref: "pf_" + crypto.randomUUID(), status: "queued" }; });
      save(); // record references BEFORE sending so nothing can be paid twice
      const x = await ps("POST", "/transfer/bulk", { currency: "NGN", source: "balance",
        transfers: chunk.map(r => ({ amount: Math.round(r.amount * 100), reference: r.pay.ref, reason: "Payment", recipient: r.rcp })) });
      if (x.net || x.http >= 500) { chunk.forEach(r => { r.pay.status = "unknown"; }); save(); return `Connection problem: some payments may or may not have gone through. Click "Refresh statuses" before doing anything else. ${sent} confirmed submitted earlier.`; }
      if (!x.ok) { const msg = (x.j && x.j.message) || "Rejected"; chunk.forEach(r => { r.pay.status = "failed"; r.pay.msg = msg; }); save(); return `Paystack refused the batch: ${msg}. ${sent} submitted before that.`; }
      const by = new Map((x.j.data || []).map(d => [d.reference, d]));
      chunk.forEach(r => { const d = by.get(r.pay.ref); r.pay.status = d ? d.status : "unknown"; r.pay.code = d && d.transfer_code; });
      save(); sent += chunk.length;
      if (i + 100 < el.length) await sleep(5000);
    }
    return `${sent} payments submitted. Statuses update as banks process them (click "Refresh statuses").`;
  } finally { sending = false; }
}
const naira = k => "\u20a6" + (k / 100).toLocaleString("en-NG", { minimumFractionDigits: 2 });
let flash = "";
const csv = () => ["Name,Bank,Account Number,Phone,Amount,Submitted"].concat(rows.map(r =>
  [r.name, r.bank, r.acct, r.phone, r.amount || "", new Date(r.at).toISOString()].map(v => '"' + String(v).replace(/"/g, '""') + '"').join(","))).join("\n");

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, fs.readFileSync(path.join(__dirname, "public/index.html")), "text/html; charset=utf-8");
    if (req.method === "POST" && url.pathname === "/api/submit") {
      const ip = req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
      if (limited(ip)) return send(res, 429, JSON.stringify({ error: "Too many attempts. Try later." }), "application/json");
      let b; try { b = JSON.parse(await readBody(req)); } catch { return send(res, 400, JSON.stringify({ error: "Bad request" }), "application/json"); }
      const r = { name: String(b.name || "").trim().slice(0, 100), bank: String(b.bank || "").trim().slice(0, 60),
        acct: String(b.acct || "").trim(), phone: String(b.phone || "").trim().slice(0, 20), at: Date.now() };
      if (r.name.length < 3) return send(res, 400, JSON.stringify({ error: "Enter your full name." }), "application/json");
      if (!r.bank) return send(res, 400, JSON.stringify({ error: "Choose your bank." }), "application/json");
      if (!/^\d{10}$/.test(r.acct)) return send(res, 400, JSON.stringify({ error: "Account number must be 10 digits." }), "application/json");
      if (!/^[+\d][\d\s-]{6,}$/.test(r.phone)) return send(res, 400, JSON.stringify({ error: "Enter a valid phone number." }), "application/json");
      const old = rows.find(x => x.acct === r.acct && x.bank === r.bank);
      if (old && locked(old)) return send(res, 200, JSON.stringify({ ok: true }), "application/json");
      if (old) r.amount = old.amount;
      rows = rows.filter(x => x !== old); // resubmitting replaces
      rows.push(r); save();
      return send(res, 200, JSON.stringify({ ok: true }), "application/json");
    }
    if (req.method === "POST" && url.pathname === "/webhook/paystack") {
      const raw = await readBody(req, 1e6);
      const sig = crypto.createHmac("sha512", PSK || "x").update(raw).digest("hex");
      if (!PSK || !same(sig, String(req.headers["x-paystack-signature"] || ""))) return send(res, 401, "bad signature");
      try {
        const ev = JSON.parse(raw), m = { "transfer.success": "success", "transfer.failed": "failed", "transfer.reversed": "reversed" }[ev.event];
        const r = m && rows.find(x => x.pay && x.pay.ref === ev.data.reference);
        if (r) { r.pay.status = m; save(); }
      } catch {}
      return send(res, 200, "ok");
    }
    if (url.pathname.startsWith("/admin")) {
      if (!authed(req)) return send(res, 401, "Login required", "text/plain", { "WWW-Authenticate": 'Basic realm="Admin"' });
      if (url.pathname === "/admin/export.csv") return send(res, 200, csv(), "text/csv; charset=utf-8", { "Content-Disposition": "attachment; filename=account-details.csv" });
      if (req.method === "POST") {
        const p = new URLSearchParams(await readBody(req, 600000));
        if (p.get("csrf") !== CSRF) return send(res, 403, "Session expired. Go back and reload the admin page.");
        const go = m => { flash = m || ""; return send(res, 303, "", "text/plain", { Location: "/admin" }); };
        const at = p.get("at");
        if (url.pathname === "/admin/delete") { rows = rows.filter(x => String(x.at) !== at || locked(x)); save(); return go(); }
        if (url.pathname === "/admin/approve") { const r = rows.find(x => String(x.at) === at); if (r && r.rcp) { r.approved = true; save(); } return go(); }
        if (url.pathname === "/admin/amounts") {
          const def = parseFloat(p.get("default"));
          rows.forEach(r => {
            if (locked(r)) return;
            const v = p.has("amt_" + r.at) && p.get("amt_" + r.at) !== "" ? parseFloat(p.get("amt_" + r.at)) : def;
            if (Number.isFinite(v) && v >= 0 && v <= 10000000) r.amount = Math.round(v * 100) / 100;
          });
          save(); return go("Amounts saved.");
        }
        if (url.pathname === "/admin/verify") return go(await verifyAll());
        if (url.pathname === "/admin/refresh") return go(await refreshAll());
        if (url.pathname === "/admin/send") {
          if (p.get("confirm") !== "PAY") return go("Payment not sent: you must type PAY to confirm.");
          return go(await sendAll(parseInt(p.get("expected"), 10)));
        }
        return send(res, 404, "Not found");
      }
      const el = rows.filter(eligible), total = el.reduce((s, r) => s + Math.round(r.amount * 100), 0);
      const status = r => r.pay ? `${esc(r.pay.status)}${r.pay.msg ? " – " + esc(r.pay.msg) : ""}`
        : r.err ? `<span style="color:#c33">${esc(r.err)}</span>`
        : !r.rcp ? "Not verified"
        : r.nameOk ? "Verified: " + esc(r.resolved)
        : r.approved ? "Approved: " + esc(r.resolved)
        : `<b style="color:#c33">Name mismatch</b>: Paystack says ${esc(r.resolved)}`;
      const post = (act, r, label) => `<form method="post" action="/admin/${act}" style="display:inline"${act === "delete" ? ` onsubmit="return confirm('Delete this entry?')"` : ""}><input type="hidden" name="csrf" value="${CSRF}"><input type="hidden" name="at" value="${r.at}"><button>${label}</button></form>`;
      const tr = rows.slice().sort((a, b) => a.name.localeCompare(b.name)).map(r =>
        `<tr><td>${esc(r.name)}</td><td>${esc(r.bank)}</td><td>${esc(r.acct)}</td><td>${esc(r.phone)}</td>` +
        `<td><input form="amts" name="amt_${r.at}" value="${r.amount || ""}" size="8" inputmode="decimal" ${locked(r) ? "disabled" : ""}></td>` +
        `<td>${status(r)}</td><td>${r.rcp && !r.nameOk && !r.approved && !locked(r) ? post("approve", r, "Approve") : ""} ${locked(r) ? "" : post("delete", r, "Delete")}</td></tr>`).join("");
      const ctl = (act, label) => `<form method="post" action="/admin/${act}" style="display:inline"><input type="hidden" name="csrf" value="${CSRF}"><button>${label}</button></form> `;
      return send(res, 200, `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin</title>
<style>
:root{--bg:#f4f6f3;--card:#fff;--text:#18241d;--mute:#5d6a62;--line:#dde3dd;--accent:#1f7a4d;--on:#fff;--soft:#e8f3ec;--warn:#b3261e;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--bg:#111614;--card:#1a211d;--text:#e6eee8;--mute:#98a59d;--line:#2c3731;--accent:#4cc38a;--on:#0b1a12;--soft:#22302a;--warn:#f2867f;color-scheme:dark}}
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);max-width:1100px;margin:0 auto;padding:20px 14px 60px;line-height:1.5}
h1{font-size:1.6rem;margin:6px 0 14px}h3{margin:0 0 10px;font-size:1.1rem}
.box{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}
.f{background:var(--soft);border-left:4px solid var(--accent);padding:10px 12px;border-radius:6px}
ol{padding-left:20px}li{margin:10px 0}
button,a.b{display:inline-block;background:var(--accent);color:var(--on);border:0;border-radius:8px;padding:9px 14px;font-size:.9rem;font-weight:600;cursor:pointer;text-decoration:none}
button:hover,a.b:hover{opacity:.88}
td button{background:transparent;color:var(--warn);border:1px solid var(--line);padding:5px 10px;font-size:.8rem}
input{padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text);font-size:.95rem}
input:disabled{opacity:.5}
.w{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:12px}
table{border-collapse:collapse;width:100%;font-size:.88rem}
th{background:var(--soft);text-align:left;padding:10px;font-size:.78rem;text-transform:uppercase;letter-spacing:.04em;color:var(--mute);white-space:nowrap}
td{text-align:left;padding:10px;border-top:1px solid var(--line);vertical-align:middle}
tr:hover td{background:var(--soft)}
</style>
<h1>Submissions (${rows.length})</h1>${flash ? `<p class="f">${esc(flash)}</p>` : ""}<p><a class="b" href="/admin/export.csv">Download CSV</a></p>
<div class="box"><h3>Pay everyone</h3>${PSK ? "" : "<p><b>Paystack is not connected.</b> Set PAYSTACK_SECRET_KEY to enable payments.</p>"}
<ol><li>Set amounts: <form id="amts" method="post" action="/admin/amounts" style="display:inline"><input type="hidden" name="csrf" value="${CSRF}">
Same amount for anyone left blank (\u20a6): <input name="default" size="8" inputmode="decimal"> <button>Save amounts</button></form></li>
<li>${ctl("verify", "Verify accounts")}checks each account with Paystack and shows the real account name. Mismatches are blocked until you approve them.</li>
<li>Review the table below, then send.</li></ol>
${el.length ? `<form method="post" action="/admin/send"><input type="hidden" name="csrf" value="${CSRF}"><input type="hidden" name="expected" value="${total}">
<p><b>Ready: ${el.length} people, total ${naira(total)}.</b> Make sure your Paystack balance covers this. This cannot be undone.</p>
Type <b>PAY</b> to confirm: <input name="confirm" size="6" autocomplete="off"> <button>Send ${naira(total)} now</button></form>` : "<p>Nothing ready to send yet.</p>"}
<p>${ctl("refresh", "Refresh statuses")}</p></div>
<div class="w"><table><tr><th>Name</th><th>Bank</th><th>Account</th><th>Phone</th><th>Amount (\u20a6)</th><th>Status</th><th></th></tr>${tr}</table></div>`, "text/html; charset=utf-8");
    }
    send(res, 404, "Not found");
  } catch (e) { console.error(e); send(res, 500, "Server error"); }
}).listen(PORT, () => console.log("Running on port " + PORT));
