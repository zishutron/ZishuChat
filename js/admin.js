// ZishuChat admin panel. Talks straight to Firebase (Auth + Firestore); the Firestore rules decide who may read or write,
// so even though this page is public, only accounts listed in admins/{uid} can see anything.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithPopup, signInWithRedirect,
  signInWithEmailAndPassword, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, collectionGroup, doc, getDoc as _getDoc, getDocs as _getDocs, query, where,
  setDoc as _setDoc, updateDoc as _updateDoc, deleteDoc as _deleteDoc, serverTimestamp, Timestamp, writeBatch as _writeBatch, deleteField, runTransaction, increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// ---- the admin panel's own Firestore usage (estimate, counted here; shown on the Limits page)
const selfDayKey = () => { const d = new Date(); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
const SELF = (() => {
  let o = null;
  try { o = JSON.parse(localStorage.getItem("zishu_admin_usage") || "null"); } catch (e) { o = null; }
  if (!o || o.day !== selfDayKey()) o = { day: selfDayKey(), r: 0, w: 0, days: (o && o.days) || {} };
  return o;
})();
let selfDirty = false;
function selfCount(r, w) {
  if (SELF.day !== selfDayKey()) { SELF.day = selfDayKey(); SELF.r = 0; SELF.w = 0; }
  SELF.r += r; SELF.w += w; selfDirty = true;
  SELF.days[SELF.day] = { r: SELF.r, w: SELF.w };
  const ks = Object.keys(SELF.days).sort(); while (ks.length > 14) delete SELF.days[ks.shift()];
  try { localStorage.setItem("zishu_admin_usage", JSON.stringify(SELF)); } catch (e) { /* ignore */ }
}
const getDocs = async (q) => { const sn = await _getDocs(q); selfCount(Math.max(1, sn.size), 0); return sn; };
const getDoc = async (r) => { const sn = await _getDoc(r); selfCount(1, 0); return sn; };
const setDoc = (r, d, o) => { selfCount(0, 1); return _setDoc(r, d, o); };
const updateDoc = (r, d) => { selfCount(0, 1); return _updateDoc(r, d); };
const deleteDoc = (r) => { selfCount(0, 1); return _deleteDoc(r); };
const writeBatch = (d) => {
  const b = _writeBatch(d); let n = 0;
  const w = { set: (...a) => { n++; b.set(...a); return w; }, update: (...a) => { n++; b.update(...a); return w; }, delete: (...a) => { n++; b.delete(...a); return w; },
    commit: () => { selfCount(0, n); return b.commit(); } };
  return w;
};

// Same Firebase project as the Android app (values from AppConfig.java).
const CONFIG = {
  apiKey: "AIzaSyBbvNQh58euLimEMa8oj0PHzFs2Ofh2WFA",
  authDomain: "zishu-chat.firebaseapp.com",
  projectId: "zishu-chat",
  appId: "1:201443012538:android:176892c5f8d6716d397783"
};

const app = initializeApp(CONFIG);
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
const PAGE = 50;
const DAY = 86400000;

// ------------------------------------------------------------------ small helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const toDate = (v) => (v && typeof v.toDate === "function") ? v.toDate() : (v instanceof Date ? v : null);
const fmt = (d) => d ? d.toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
function ago(d) {
  if (!d) return "—";
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago";
  if (s < 86400 * 30) return Math.floor(s / 86400) + " d ago";
  return fmt(d);
}
function toast(msg, bad) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "ad-toast" + (bad ? " err" : "");
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 3200);
}
function show(view) {
  $("viewBoot").hidden = true;
  for (const id of ["viewLogin", "viewDenied", "viewApp"]) $(id).hidden = id !== view;
  if (view !== "viewApp") $("detail").hidden = true;
}
function friendlyError(e) {
  const c = (e && e.code) || "";
  if (c === "auth/unauthorized-domain") return "This website address is not authorised for sign-in. Firebase console > Authentication > Settings > Authorized domains > add this domain.";
  if (c === "auth/invalid-credential" || c === "auth/wrong-password" || c === "auth/user-not-found" || c === "auth/invalid-login-credentials") return "Wrong email or password.";
  if (c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return "";
  if (c === "auth/too-many-requests") return "Too many tries. Wait a little and try again.";
  if (c === "auth/network-request-failed") return "No internet connection.";
  if (c === "permission-denied") return "Firestore refused this request. Publish the latest Firestore rules and make sure this account is listed in admins.";
  return (e && e.message) || "Something went wrong.";
}

// ------------------------------------------------------------------ state
let me = null;
const users = new Map();   // uid -> { uid, ...profile, account }
const bans = new Map();    // uid -> ban data
let needle = "";
let reports = [];
let reportFilter = "open";
let reportsError = "";
let shown = PAGE;
let loadingAccounts = 0;
let accountFails = 0;
let allContacts = null;    // [{ owner, id }] once loaded (collection group)

function banInfo(uid) {
  const b = bans.get(uid);
  if (!b) return null;
  const until = toDate(b.until);
  const active = !until || until.getTime() > Date.now();
  return { status: until ? "suspended" : "banned", active, until, reason: b.reason || "", by: b.byEmail || b.by || "", at: toDate(b.at) };
}
function statusOf(uid) {
  const b = banInfo(uid);
  return b && b.active ? b.status : "ok";
}
const nameOf = (u) => (u && ((u.name || "").trim() || u.username)) || "Unnamed user";

// ------------------------------------------------------------------ sign in
$("btnGoogle").addEventListener("click", async () => {
  $("loginErr").hidden = true;
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (e) {
    if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) {
      try { await signInWithRedirect(auth, provider); return; } catch (e2) { e = e2; }
    }
    const m = friendlyError(e);
    if (m) { $("loginErr").textContent = m; $("loginErr").hidden = false; }
  }
});
$("formLogin").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("loginErr").hidden = true;
  $("btnLogin").disabled = true;
  try {
    await signInWithEmailAndPassword(auth, $("inEmail").value.trim(), $("inPass").value);
  } catch (e) {
    $("loginErr").textContent = friendlyError(e);
    $("loginErr").hidden = false;
  }
  $("btnLogin").disabled = false;
});
$("btnSignOut").addEventListener("click", () => { clearCache(); signOut(auth); });
$("btnDeniedOut").addEventListener("click", () => { clearCache(); signOut(auth); });
$("btnCopyUid").addEventListener("click", () => copy($("deniedUid").textContent));
$("btnRefresh").addEventListener("click", () => loadAll());

function copy(text) {
  const done = () => toast("Copied");
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, done); else done();
}

// ---- local cache: show the last known data instantly, refresh in the background
const CACHE_KEY = "zc_admin_cache_v2";
const packVal = (v) => (v && typeof v.toDate === "function") ? { __t: v.toDate().getTime() } : (v instanceof Date ? { __t: v.getTime() } : v);
const packObj = (o) => { const r = {}; for (const k in o) if (k !== "account" && k !== "uid") r[k] = packVal(o[k]); return r; };
const reviveObj = (o) => { const r = {}; for (const k in o) { const v = o[k]; r[k] = (v && typeof v === "object" && typeof v.__t === "number") ? new Date(v.__t) : v; } return r; };
let savedAt = 0;
function saveCache() {
  try {
    if (!me || !users.size) return;
    const payload = {
      uid: me.uid, t: Date.now(),
      users: [...users.values()].map((u) => ({ uid: u.uid, d: packObj(u), a: u.account ? packObj(u.account) : null })),
      bans: [...bans.entries()].map(([id, b]) => [id, packObj(b)])
    };
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch (e) { /* storage full or blocked: just skip caching */ }
}
function clearCache() { try { localStorage.removeItem(CACHE_KEY); } catch (e) {} }
function readCache(uid) {
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
    if (!c || c.uid !== uid || !Array.isArray(c.users)) return false;
    users.clear(); bans.clear();
    for (const r of c.users) users.set(r.uid, { uid: r.uid, ...reviveObj(r.d), account: r.a ? reviveObj(r.a) : null });
    for (const [id, b] of c.bans || []) bans.set(id, reviveObj(b));
    savedAt = c.t || 0;
    return users.size > 0;
  } catch (e) { return false; }
}

onAuthStateChanged(auth, async (u) => {
  me = u;
  if (!u) { users.clear(); bans.clear(); show("viewLogin"); return; }
  // cached data from a previous (verified) visit: open the panel immediately, verify + refresh behind it
  const cached = readCache(u.uid);
  if (cached) {
    $("adminEmail").textContent = u.email || "";
    show("viewApp");
    route();
  }
  let isAdmin = false;
  try {
    isAdmin = (await getDoc(doc(db, "admins", u.uid))).exists();
  } catch (e) { isAdmin = cached; }   // offline: keep showing what we have
  if (!isAdmin) {
    clearCache(); users.clear(); bans.clear();
    $("deniedEmail").textContent = u.email || u.phoneNumber || u.uid;
    $("deniedUid").textContent = u.uid;
    show("viewDenied");
    return;
  }
  $("adminEmail").textContent = u.email || "";
  show("viewApp");
  await loadAll();
  if (!cached) route();
});

// ------------------------------------------------------------------ data
async function loadAll() {
  const msg = users.size ? "Updating\u2026" : "Loading users\u2026"; $("dashSub").textContent = msg; $("listSub").textContent = msg;
  try {
    const [us, bs] = await Promise.all([getDocs(collection(db, "users")), getDocs(collection(db, "bans"))]);
    const keep = new Map(users);
    users.clear();
    us.forEach((d) => {
      const old = keep.get(d.id);
      users.set(d.id, { uid: d.id, ...d.data(), account: old ? old.account : null });
    });
    bans.clear();
    bs.forEach((d) => bans.set(d.id, d.data()));
    allContacts = null;
    allBlocked = null;
  } catch (e) {
    $("dashSub").textContent = friendlyError(e); $("listSub").textContent = friendlyError(e);
    toast(friendlyError(e), true);
    return;
  }
  await loadReports();
  await loadPlus();
  await loadRefunds();
  await loadFeedback();
  savedAt = Date.now();
  render();
  saveCache();
  await loadAccounts();
  saveCache();
}

async function loadReports() {
  try {
    const rs = await getDocs(collection(db, "reports"));
    reports = rs.docs.map((d) => ({ id: d.id, ...d.data() }));
    reports.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    reportsError = "";
  } catch (e) {
    reports = [];
    reportsError = /permission/i.test(String(e && (e.code || e.message))) ? "Reports are not readable yet. Publish the latest Firestore rules (v10)." : friendlyError(e);
  }
}

// e-mail / phone / device live in users/{uid}/private/account; fetched in the background a few at a time
async function loadAccounts() {
  const todo = [...users.values()].filter((u) => !u.account);
  accountFails = 0;
  loadingAccounts = todo.length;
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const u = todo[i++];
      try {
        const s = await getDoc(doc(db, "users", u.uid, "private", "account"));
        u.account = s.exists() ? s.data() : {};
      } catch (e) { accountFails++; u.account = {}; }
      loadingAccounts--;
      if (loadingAccounts % 10 === 0 || loadingAccounts === 0) { updateInfo(); if (needle) renderList(); }
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker));
  loadingAccounts = 0;
  render();
}

// ------------------------------------------------------------------ screens & routing
const ICONS = {
  dashboard: "M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z",
  users: "M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3zM8 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3zm0 2c-2.3 0-7 1.2-7 3.5V19h14v-2.5C15 14.2 10.3 13 8 13zm8 0c-.3 0-.6 0-1 .1 1.2.8 2 1.9 2 3.4V19h6v-2.5c0-2.3-4.7-3.5-7-3.5z",
  online: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm0 5a3 3 0 1 1 0 6 3 3 0 0 1 0-6z",
  suspended: "M9 5H6v14h3zm9 0h-3v14h3z",
  banned: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM4 12a8 8 0 0 1 12.9-6.3L5.7 16.9A7.9 7.9 0 0 1 4 12zm8 8a7.9 7.9 0 0 1-4.9-1.7L18.3 7.1A8 8 0 0 1 12 20z",
  download: "M5 20h14v-2H5zM19 9h-4V3H9v6H5l7 7z",
  refresh: "M17.65 6.35A8 8 0 1 0 19.7 14h-2.1a6 6 0 1 1-1.4-6.2L13 11h7V4z",
  search: "M15.5 14h-.8l-.3-.3A6.5 6.5 0 1 0 14 15.5l.3.3v.8l5 5 1.5-1.5zm-6 0a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z",
  logout: "M10 17l1.4-1.4L8.8 13H20v-2H8.8l2.6-2.6L10 7l-5 5zM4 5h8V3H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8v-2H4z",
  plus: "M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z",
  refund: "M12 5V1L7 6l5 5V7c3.3 0 6 2.7 6 6s-2.7 6-6 6-6-2.7-6-6H4c0 4.4 3.6 8 8 8s8-3.6 8-8-3.6-8-8-8z",
  limits: "M12 4a9 9 0 0 0-9 9h2a7 7 0 0 1 14 0h2a9 9 0 0 0-9-9zm1 9.3V8h-2v6.7l-3.4 3.4 1.4 1.4z",
  feedback: "M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-7 12h-2v-2h2zm0-4h-2V6h2z",
  arrow: "M9 6l6 6-6 6",
  flag: "M14.4 6 14 4H5v17h2v-7h5.6l.4 2h7V6z",
  down: "M12 3v12m0 0l-4-4m4 4l4-4M5 19h14",
  tag: "M21.4 11.6l-9-9A2 2 0 0 0 11 2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 .6 1.4l9 9a2 2 0 0 0 2.8 0l7-7a2 2 0 0 0 0-2.8zM6.5 8A1.5 1.5 0 1 1 8 6.5 1.5 1.5 0 0 1 6.5 8z",
  support: "M12 2a8 8 0 0 0-8 8v6a3 3 0 0 0 3 3h2v-7H6v-2a6 6 0 0 1 12 0v2h-3v7h4v1h-5v2h5a2 2 0 0 0 2-2v-9a8 8 0 0 0-8-8z",
};
function icon(name, size) {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", size || 22); s.setAttribute("height", size || 22); s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", ICONS[name]);
  if (name === "arrow") { p.setAttribute("fill", "none"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "2.2"); p.setAttribute("stroke-linecap", "round"); p.setAttribute("stroke-linejoin", "round"); }
  else p.setAttribute("fill", "currentColor");
  s.append(p);
  return s;
}

const isNew = (u, ms) => { const c = toDate(u.createdAt); return !!c && Date.now() - c.getTime() < ms; };
const SCREENS = {
  dashboard: { title: "Dashboard", icon: "dashboard", menu: true },
  users: { title: "All Users", icon: "users", menu: true, pred: () => true, empty: "No users found." },
  online: { title: "Online users", icon: "online", menu: true, pred: (u) => !!u.online, empty: "Nobody is online right now." },
  suspended: { title: "Suspended users", icon: "suspended", menu: true, pred: (u) => statusOf(u.uid) === "suspended", empty: "Nobody is suspended." },
  banned: { title: "Banned users", icon: "banned", menu: true, pred: (u) => statusOf(u.uid) === "banned", empty: "Nobody is banned." },
  reports: { title: "Reports", icon: "flag", menu: true, pred: () => true, empty: "No reports here." },
  plus: { title: "Plus orders", icon: "plus", menu: true },
  refunds: { title: "Refund requests", icon: "refund", menu: true },
  feedback: { title: "Feedback", icon: "feedback", menu: true },
  limits: { title: "Limits", icon: "limits", menu: true },
  promos: { title: "Promo codes", icon: "tag", menu: true },
  apk: { title: "App download", icon: "download", menu: true },
  support: { title: "Support chat", icon: "support", menu: true },
  new1: { title: "New users · last 24 hours", pred: (u) => isNew(u, DAY), empty: "Nobody joined in the last 24 hours." },
  new7: { title: "New users · last 7 days", pred: (u) => isNew(u, 7 * DAY), empty: "Nobody joined in the last 7 days." },
};
let current = "dashboard";
let cameFromApp = false;
let rangeDays = 14;

function parseHash() {
  const m = /^#\/([a-z0-9]+)(?:\/(.+))?$/.exec(location.hash);
  const screen = m && SCREENS[m[1]] ? m[1] : "dashboard";
  return { screen, uid: m && m[2] ? decodeURIComponent(m[2]) : null };
}
const go = (screen) => { location.hash = "#/" + screen; };
function openUser(uid) { cameFromApp = true; location.hash = "#/" + (current === "reports" || current === "plus" || current === "refunds" || current === "feedback" ? "users" : current) + "/" + encodeURIComponent(uid); }
function openReport(id) { cameFromApp = true; location.hash = "#/reports/" + encodeURIComponent(id); }
window.addEventListener("hashchange", route);
$("btnBack").addEventListener("click", () => { if (cameFromApp) history.back(); else go(current); });
function closeDetail() { $("detail").hidden = true; document.body.style.overflow = ""; }

function route() {
  if ($("viewApp").hidden) { closeDetail(); return; }
  const { screen, uid } = parseHash();
  if (screen !== current || $("navItems").childElementCount === 0) {
    current = screen;
    needle = ""; $("search").value = ""; shown = PAGE;
    supportLoaded = false;
    window.scrollTo(0, 0);
  }
  closeMenu();
  $("scrDash").hidden = screen !== "dashboard";
  $("scrList").hidden = screen === "dashboard" || screen === "support" || screen === "promos" || screen === "apk" || screen === "limits";
  $("scrPromo").hidden = screen !== "promos";
  $("scrApk").hidden = screen !== "apk";
  $("scrLimits").hidden = screen !== "limits";
  $("scrSupport").hidden = screen !== "support";
  if (screen === "support") supportView = uid || "home";
  render();
  if (screen === "support") { supportView = uid || "home"; closeDetail(); }
  else if (uid && uid.startsWith("g~")) openGroupDetail(uid.slice(2));
  else if (uid && screen === "plus") openPlusDetail(uid);
  else if (uid && screen === "refunds") openRefundDetail(uid);
  else if (uid && screen === "feedback") openFeedbackDetail(uid);
  else if (uid && screen === "reports") openReportDetail(uid); else if (uid) openDetail(uid); else closeDetail();
}

// ------------------------------------------------------------------ menu (hamburger drawer)
function openMenu() { $("drawer").classList.add("open"); $("drawer").setAttribute("aria-hidden", "false"); $("scrim").hidden = false; $("btnMenu").setAttribute("aria-expanded", "true"); }
function closeMenu() { $("drawer").classList.remove("open"); $("drawer").setAttribute("aria-hidden", "true"); $("scrim").hidden = true; $("btnMenu").setAttribute("aria-expanded", "false"); }
$("btnMenu").addEventListener("click", () => ($("drawer").classList.contains("open") ? closeMenu() : openMenu()));
$("scrim").addEventListener("click", closeMenu);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

function counts() {
  const c = { users: users.size, online: 0, suspended: 0, banned: 0, reports: reports.filter((r) => (r.status || "open") === "open").length, plus: plusOrders.filter((o) => (o.status || "pending") === "pending").length, refunds: refunds.filter((r) => (r.status || "pending") === "pending").length, feedback: feedbackList.filter((f) => feedbackStatus(f) === "new").length };
  for (const u of users.values()) {
    if (u.online) c.online++;
    const st = statusOf(u.uid);
    if (st === "suspended") c.suspended++;
    if (st === "banned") c.banned++;
  }
  return c;
}
function menu() {
  const c = counts();
  const items = Object.entries(SCREENS).filter(([, d]) => d.menu).map(([k, d]) => {
    const a = h("a", { class: "ad-nav" + (k === current || (!SCREENS[current].menu && k === "users") ? " on" : ""), href: "#/" + k }, icon(d.icon), h("span", null, d.title), c[k] != null ? h("span", { class: "n" }, c[k]) : null);
    return a;
  });
  $("navItems").replaceChildren(...items);
  $("btnCsv").replaceChildren(icon("download"), h("span", null, "Export all users (CSV)"));
  $("btnSignOut").replaceChildren(icon("logout"), h("span", null, "Sign out"));
}

// ------------------------------------------------------------------ limits (estimated Firestore usage)
// Free (Spark) plan daily quotas. The numbers shown are counted by the apps themselves, so they are estimates:
// Firebase does not give the real project total to apps. The exact total is in Firebase Console > Firestore > Usage.
const QUOTA = { r: 50000, w: 20000 };
let limUsage = null, limCfg = { saver: false, userReads: 0, userWrites: 0, restricted: [] }, limErr = "", limLoading = false;
const nf = (n) => Number(n || 0).toLocaleString();
const dayNum = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
function bar(used, cap, label) {
  const pct = cap > 0 ? Math.min(100, Math.round(used * 100 / cap)) : 0;
  const cls = pct >= 90 ? "bad" : pct >= 70 ? "warn" : "ok";
  return h("div", { class: "lm-bar", title: label || "" }, h("i", { class: cls, style: "width:" + pct + "%" }));
}
async function loadLimits() {
  if (limLoading) return;
  limLoading = true;
  try {
    const [u, c] = await Promise.all([getDocs(collection(db, "usage")), getDoc(doc(db, "config", "limits"))]);
    limUsage = u.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (c.exists()) { const x = c.data(); limCfg = { saver: x.saver === true, userReads: Number(x.userReads) || 0, userWrites: Number(x.userWrites) || 0, restricted: Array.isArray(x.restricted) ? x.restricted : [] }; }
    limErr = "";
  } catch (e) {
    limErr = /permission/i.test(String(e && (e.code || e.message))) ? "Not allowed yet. Publish the latest Firestore rules (v31)." : friendlyError(e);
  }
  limLoading = false;
  renderLimits(true);
}
async function saveLimits(patch) {
  limCfg = { ...limCfg, ...patch };
  try { await setDoc(doc(db, "config", "limits"), { ...limCfg, updatedAt: serverTimestamp(), by: me.email || me.uid }); toast("Limits saved. Apps pick this up within moments."); }
  catch (e) { toast(friendlyError(e), true); }
  renderLimits(true);
}
function renderLimits(loaded) {
  const box = $("limitsBody");
  if (!loaded && limUsage === null) { box.replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "Loading…")); loadLimits(); return; }
  if (limErr) { box.replaceChildren(h("p", { class: "ad-muted", style: "padding:20px;color:var(--danger)" }, limErr), h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { limUsage = null; renderLimits(); } }, "Try again")); return; }
  const today = dayNum(new Date());
  const rows = (limUsage || []).filter((x) => !String(x.id).startsWith("admin_"));
  const todayOf = (x) => (Number(x.day) === today ? { r: Number(x.reads) || 0, w: Number(x.writes) || 0 } : { r: 0, w: 0 });
  const dayVal = (x, d) => { const v = x.days && x.days[d]; return v ? { r: Number(v.r) || 0, w: Number(v.w) || 0 } : { r: 0, w: 0 }; };
  let tr = 0, tw = 0; rows.forEach((x) => { const t = todayOf(x); tr += t.r; tw += t.w; });
  const adminTodayDay = String(today);
  const self = SELF.day === today ? { r: SELF.r, w: SELF.w } : { r: 0, w: 0 };
  const fromAdminDocs = (limUsage || []).filter((x) => String(x.id).startsWith("admin_") && Number(x.day) === today);
  let ar = self.r, aw = self.w;
  fromAdminDocs.forEach((x) => { if (x.id !== "admin_" + (me && me.uid)) { ar += Number(x.reads) || 0; aw += Number(x.writes) || 0; } });
  const allR = tr + ar, allW = tw + aw;

  const stat = (label, used, cap) => h("div", { class: "ad-card ad-pad lm-stat" },
    h("span", { class: "ad-label" }, label),
    h("div", { class: "lm-big" }, nf(used), h("small", null, " / " + nf(cap))),
    bar(used, cap, ""),
    h("small", { class: "ad-muted" }, nf(Math.max(0, cap - used)) + " left today (" + Math.round(used * 100 / cap) + "% used)"));

  const sumCard = h("div", { class: "lm-grid" },
    stat("Reads today (apps + admin)", allR, QUOTA.r), stat("Writes today (apps + admin)", allW, QUOTA.w));
  const split = h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Where it comes from"),
    h("dl", { style: "margin:0" },
      kv("All app users", nf(tr) + " reads · " + nf(tw) + " writes"),
      kv("This admin panel", nf(ar) + " reads · " + nf(aw) + " writes"),
      kv("Users reporting today", String(rows.filter((x) => Number(x.day) === today).length) + " of " + rows.length)),
    h("p", { class: "ad-note", style: "margin:10px 0 0" }, "These are estimates counted by the app and this panel (apps report every ~10 minutes). Firebase does not tell apps the real total. For the exact number open Firebase Console → Firestore → Usage. The daily quota resets at about 1:30 pm India time (midnight Pacific)."));

  // 7-day totals
  const days = []; for (let i = 6; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000); days.push(dayNum(d)); }
  const dTot = days.map((d) => rows.reduce((a, x) => { const v = dayVal(x, d); return { r: a.r + v.r, w: a.w + v.w }; }, { r: 0, w: 0 }));
  const maxR = Math.max(1, ...dTot.map((t) => t.r));
  const hist = h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Last 7 days (all app users)"),
    h("div", { class: "lm-days" }, days.map((d, i) => h("div", { class: "lm-day", title: nf(dTot[i].r) + " reads, " + nf(dTot[i].w) + " writes" },
      h("i", { style: "height:" + Math.max(3, Math.round(dTot[i].r * 100 / maxR)) + "%" }),
      h("small", null, String(d).slice(6)), h("small", { class: "ad-muted" }, nf(dTot[i].r))))));

  // controls
  const saver = h("input", { type: "checkbox" }); saver.checked = limCfg.saver === true;
  const cr = h("input", { class: "ad-input", type: "number", min: "0", step: "100", placeholder: "0 = no cap", value: limCfg.userReads || "" });
  const cw = h("input", { class: "ad-input", type: "number", min: "0", step: "50", placeholder: "0 = no cap", value: limCfg.userWrites || "" });
  const ctl = h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Control"),
    h("label", { style: "display:flex;gap:10px;align-items:flex-start;margin:6px 0 14px" }, saver,
      h("span", null, h("b", null, "Data saver for everyone"), h("br"), h("small", { class: "ad-muted" }, "Apps send fewer background updates (typing, online status, refresh). Messages, calls and payments always work."))),
    h("div", { class: "lm-grid" },
      h("div", null, h("span", { class: "ad-label" }, "Daily reads per user"), cr),
      h("div", null, h("span", { class: "ad-label" }, "Daily writes per user"), cw)),
    h("small", { class: "ad-muted" }, "When a user passes a cap, only their app switches to data saver for the rest of the day. They are never blocked from messaging."),
    h("div", { class: "ad-actions" }, h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => saveLimits({ saver: saver.checked, userReads: Math.max(0, parseInt(cr.value, 10) || 0), userWrites: Math.max(0, parseInt(cw.value, 10) || 0) }) }, "Save limits"),
      h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { limUsage = null; renderLimits(); } }, "Refresh (reads " + rows.length + ")")));

  // per-user table
  const list = rows.map((x) => ({ x, t: todayOf(x), restricted: limCfg.restricted.includes(x.uid || x.id) }))
    .sort((a, b) => (b.t.r + b.t.w * 3) - (a.t.r + a.t.w * 3));
  const topR = Math.max(1, ...list.map((o) => o.t.r));
  const capR = limCfg.userReads || topR, capW = limCfg.userWrites || Math.max(1, ...list.map((o) => o.t.w));
  const urow = (o) => {
    const uid = o.x.uid || o.x.id;
    const u = users.get(uid);
    const name = u ? nameOf(u) : (o.x.name || uid);
    const left = limCfg.userReads ? Math.max(0, limCfg.userReads - o.t.r) : null;
    const leftW = limCfg.userWrites ? Math.max(0, limCfg.userWrites - o.t.w) : null;
    const wk = days.reduce((a, d) => { const v = dayVal(o.x, d); return { r: a.r + v.r, w: a.w + v.w }; }, { r: 0, w: 0 });
    const flag = o.restricted ? h("span", { class: "ad-badge banned" }, "Restricted") : (o.x.limited && Number(o.x.day) === today ? h("span", { class: "ad-badge suspended" }, "Saver on") : h("span", { class: "ad-badge ok" }, "Normal"));
    const btn = h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: (e) => { e.stopPropagation(); const set = new Set(limCfg.restricted); if (o.restricted) set.delete(uid); else set.add(uid); saveLimits({ restricted: [...set] }); } }, o.restricted ? "Remove restriction" : "Restrict");
    return h("div", { class: "ad-row lm-row", style: "cursor:default" },
      u ? avatar(u) : h("div", { class: "ad-av" }, (name || "?").slice(0, 1).toUpperCase()),
      h("div", { class: "ad-who", style: "min-width:0" }, h("b", null, name), h("span", null, "@" + ((u && u.username) || o.x.username || "") + " · 7 days: " + nf(wk.r) + " reads, " + nf(wk.w) + " writes"),
        h("div", { class: "lm-two" },
          h("div", null, h("small", null, "Reads " + nf(o.t.r) + (left !== null ? " · " + nf(left) + " left" : "")), bar(o.t.r, capR)),
          h("div", null, h("small", null, "Writes " + nf(o.t.w) + (leftW !== null ? " · " + nf(leftW) + " left" : "")), bar(o.t.w, capW)))),
      h("div", { class: "ad-side" }, flag, h("small", null, o.x.updatedAt ? ago(toDate(o.x.updatedAt)) : ""), btn));
  };
  const table = h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Users (" + list.length + ")"),
    list.length ? h("div", { class: "ad-list" }, list.slice(0, 200).map(urow)) : h("p", { class: "ad-muted" }, "No usage reported yet. Users appear here after they open the updated app."));
  box.replaceChildren(sumCard, split, hist, ctl, table);
  // upload this panel's own total so it can be seen from other devices
  if (selfDirty && me) { selfDirty = false; _setDoc(doc(db, "usage", "admin_" + me.uid), { uid: me.uid, name: "Admin panel", username: "admin", day: today, reads: SELF.r, writes: SELF.w, limited: false, updatedAt: serverTimestamp(), days: SELF.days }, { merge: true }).catch(() => {}); }
}

// ------------------------------------------------------------------ dashboard
function stats() {
  const c = counts();
  const mk = (n, label, to, ic, cls) => h("button", { class: "ad-stat " + (cls || ""), type: "button", onclick: () => go(to), "aria-label": label + ": " + n },
    icon(ic, 20), h("b", null, n), h("span", null, label));
  let d1 = 0, d7 = 0;
  for (const u of users.values()) { if (isNew(u, DAY)) d1++; if (isNew(u, 7 * DAY)) d7++; }
  $("stats").replaceChildren(
    mk(c.users, "Total users", "users", "users"),
    mk(c.online, "Online now", "online", "online", "good"),
    mk(d1, "New in 24 hours", "new1", "plus"),
    mk(d7, "New in 7 days", "new7", "plus"),
    mk(c.suspended, "Suspended", "suspended", "suspended", c.suspended ? "hot" : ""),
    mk(c.banned, "Banned", "banned", "banned", c.banned ? "hot" : ""),
    mk(c.reports, "Open reports", "reports", "flag", c.reports ? "hot" : ""));
  $("dashSub").textContent = users.size ? "Tap any card to open that list." + (savedAt ? " \u00b7 Updated " + ago(new Date(savedAt)) : "") : "";
}
const RANGES = [7, 14, 30, 90];
function rangeChips() {
  $("range").replaceChildren(...RANGES.map((d) => h("button", { class: "ad-chip", role: "tab", "aria-selected": String(rangeDays === d), onclick: () => { rangeDays = d; rangeChips(); charts(); } }, d + " days")));
}
function dayKey(d) { return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); }
function series(days) {
  const out = [];
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) { const d = new Date(today); d.setDate(d.getDate() - i); out.push({ d, key: dayKey(d), n: 0, total: 0 }); }
  const first = out[0].key;
  let before = 0;
  const idx = new Map(out.map((o, i) => [o.key, i]));
  for (const u of users.values()) {
    const c = toDate(u.createdAt);
    if (!c) { before++; continue; }
    const k = dayKey(c);
    if (k < first) before++; else if (idx.has(k)) out[idx.get(k)].n++;
  }
  let run = before;
  for (const o of out) { run += o.n; o.total = run; }
  return out;
}
const dayLabel = (d) => d.toLocaleDateString([], { day: "numeric", month: "short" });
const NS = "http://www.w3.org/2000/svg";
function sv(tag, attrs, ...kids) {
  const el = document.createElementNS(NS, tag);
  if (attrs) for (const k in attrs) el.setAttribute(k, attrs[k]);
  for (const kid of kids) if (kid) el.append(kid);
  return el;
}
function niceMax(v) {
  if (v <= 4) return 4;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 4, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const tip = $("tip");
function showTip(ev, valueText, label) {
  tip.replaceChildren(h("b", null, valueText), h("span", null, label));
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14, y = ev.clientY - r.height - 12;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
  if (y < 8) y = ev.clientY + 16;
  tip.style.left = Math.max(8, x) + "px"; tip.style.top = y + "px";
}
const hideTip = () => { tip.hidden = true; };

function frame(el, data, valueKey, kind) {
  const W = Math.max(280, Math.round(el.clientWidth || 340));
  const H = 200, L = 36, R = 10, T = 14, B = 26;
  const iw = W - L - R, ih = H - T - B;
  const max = niceMax(Math.max(1, ...data.map((p) => p[valueKey])));
  const svg = sv("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": kind });
  const y = (v) => T + ih - (v / max) * ih;
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i, yy = y(v);
    svg.append(sv("line", { class: "grid", x1: L, x2: W - R, y1: yy, y2: yy }));
    const t = sv("text", { class: "axis", x: L - 6, y: yy + 4, "text-anchor": "end" }); t.textContent = Number.isInteger(v) ? v : v.toFixed(1);
    svg.append(t);
  }
  const n = data.length;
  const ticks = n <= 8 ? data.map((_, i) => i) : [0, Math.round((n - 1) / 4), Math.round((n - 1) / 2), Math.round(3 * (n - 1) / 4), n - 1];
  for (const i of [...new Set(ticks)]) {
    const x = L + (n === 1 ? iw / 2 : (i / (n - 1)) * iw);
    const t = sv("text", { class: "axis", x: Math.min(W - R - 14, Math.max(L + 14, x)), y: H - 6, "text-anchor": "middle" }); t.textContent = dayLabel(data[i].d);
    svg.append(t);
  }
  return { svg, W, H, L, R, T, B, iw, ih, y, n };
}

function barChart(el, data) {
  const f = frame(el, data, "n", "New users per day");
  const band = f.iw / f.n;
  const gap = band > 6 ? 2 : 0;
  const bw = Math.max(1.5, Math.min(24, band - gap));
  data.forEach((p, i) => {
    const cx = f.L + band * i + band / 2;
    const top = f.y(p.n), base = f.T + f.ih;
    if (p.n > 0) {
      const r = Math.min(4, bw / 2, base - top);
      const d = `M${cx - bw / 2},${base}V${top + r}Q${cx - bw / 2},${top} ${cx - bw / 2 + r},${top}H${cx + bw / 2 - r}Q${cx + bw / 2},${top} ${cx + bw / 2},${top + r}V${base}Z`;
      f.svg.append(sv("path", { class: "bar", d }));
    }
    const hit = sv("rect", { class: "hit", x: f.L + band * i, y: f.T, width: band, height: f.ih + f.B - 6, tabindex: "0", "aria-label": dayLabel(p.d) + ": " + p.n + " new users" });
    hit.addEventListener("pointermove", (ev) => showTip(ev, p.n + (p.n === 1 ? " new user" : " new users"), dayLabel(p.d)));
    hit.addEventListener("pointerleave", hideTip);
    hit.addEventListener("focus", () => { const r = hit.getBoundingClientRect(); showTip({ clientX: r.left + r.width / 2, clientY: r.top + 30 }, p.n + " new", dayLabel(p.d)); });
    hit.addEventListener("blur", hideTip);
    f.svg.append(hit);
  });
  el.replaceChildren(f.svg);
}

function lineChart(el, data) {
  const f = frame(el, data, "total", "Total users");
  const x = (i) => f.L + (f.n === 1 ? f.iw / 2 : (i / (f.n - 1)) * f.iw);
  const pts = data.map((p, i) => [x(i), f.y(p.total)]);
  const line = pts.map((q, i) => (i ? "L" : "M") + q[0].toFixed(1) + "," + q[1].toFixed(1)).join("");
  f.svg.append(sv("path", { class: "ar", d: line + `L${pts[pts.length - 1][0]},${f.T + f.ih}L${pts[0][0]},${f.T + f.ih}Z` }));
  f.svg.append(sv("path", { class: "ln", d: line }));
  const last = pts[pts.length - 1];
  f.svg.append(sv("circle", { class: "dot", cx: last[0], cy: last[1], r: 5 }));
  const lab = sv("text", { class: "endlab", x: Math.min(f.W - f.R, last[0]), y: Math.max(12, last[1] - 11), "text-anchor": "end" }); lab.textContent = data[data.length - 1].total;
  f.svg.append(lab);
  const cross = sv("line", { class: "cross", x1: 0, x2: 0, y1: f.T, y2: f.T + f.ih, visibility: "hidden" });
  const hot = sv("circle", { class: "dot", r: 5, visibility: "hidden" });
  const hit = sv("rect", { class: "hit", x: f.L, y: f.T, width: f.iw, height: f.ih + f.B - 6 });
  const at = (ev) => {
    const r = hit.getBoundingClientRect();
    const rel = (ev.clientX - r.left) / r.width;
    const i = Math.max(0, Math.min(f.n - 1, Math.round(rel * (f.n - 1))));
    cross.setAttribute("x1", pts[i][0]); cross.setAttribute("x2", pts[i][0]); cross.setAttribute("visibility", "visible");
    hot.setAttribute("cx", pts[i][0]); hot.setAttribute("cy", pts[i][1]); hot.setAttribute("visibility", "visible");
    showTip(ev, data[i].total + (data[i].total === 1 ? " user" : " users"), dayLabel(data[i].d));
  };
  hit.addEventListener("pointermove", at);
  hit.addEventListener("pointerdown", at);
  hit.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); hot.setAttribute("visibility", "hidden"); hideTip(); });
  f.svg.append(cross, hot, hit);
  el.replaceChildren(f.svg);
}

function tableView(host, data, col, valueKey) {
  const rows = data.slice().reverse().map((p) => h("tr", null, h("td", null, dayLabel(p.d)), h("td", null, p[valueKey])));
  host.replaceChildren(h("details", { class: "ad-det" }, h("summary", null, "View as table"),
    h("div", { class: "scroll" }, h("table", null, h("thead", null, h("tr", null, h("th", null, "Day"), h("th", null, col))), h("tbody", null, rows)))));
}

function statusChart() {
  const c = counts();
  const active = Math.max(0, c.users - c.suspended - c.banned);
  const parts = [["Active", active, "var(--st-good)"], ["Suspended", c.suspended, "var(--st-warn)"], ["Banned", c.banned, "var(--st-crit)"]];
  const total = Math.max(1, c.users);
  const bar = h("div", { class: "ad-seg", role: "img", "aria-label": parts.map((p) => p[0] + " " + p[1]).join(", ") },
    parts.filter((p) => p[1] > 0).map((p) => h("span", { style: "flex:" + p[1] + ";background:" + p[2], title: p[0] + ": " + p[1] })));
  const legend = h("div", { class: "ad-legend" }, parts.map((p) => h("div", null,
    h("i", { style: "background:" + p[2] }), h("span", null, p[0]), h("em", null, Math.round((p[1] / total) * 100) + "%"), h("b", null, p[1]))));
  $("chartStatus").replaceChildren(bar, legend);
}

function charts() {
  const data = series(rangeDays);
  const sum = data.reduce((a, p) => a + p.n, 0);
  $("subNew").textContent = sum + " joined in the last " + rangeDays + " days";
  const growth = data[data.length - 1].total - data[0].total + data[0].n;
  $("subTotal").textContent = (growth >= 0 ? "+" : "") + growth + " in the last " + rangeDays + " days";
  if (!$("scrDash").hidden) {
    barChart($("chartNew"), data);
    lineChart($("chartTotal"), data);
    tableView($("tblNew"), data, "New users", "n");
    tableView($("tblTotal"), data, "Total users", "total");
  }
  statusChart();
}
let rz;
window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (!$("scrDash").hidden && users.size) charts(); }, 150); });
new MutationObserver(() => { if (!$("scrDash").hidden && users.size) charts(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

function newest() {
  const rows = [...users.values()].filter((u) => toDate(u.createdAt)).sort((a, b) => toDate(b.createdAt) - toDate(a.createdAt)).slice(0, 5);
  $("newest").replaceChildren(...rows.map((u) => userRow(u, "Joined " + ago(toDate(u.createdAt)))));
  if (!rows.length) $("newest").replaceChildren(h("p", { class: "ad-muted" }, "No users yet."));
}
$("btnAllNew").addEventListener("click", () => go("new7"));

// ------------------------------------------------------------------ user lists
function matches(u) {
  const d = SCREENS[current];
  if (!d.pred || !d.pred(u)) return false;
  if (!needle) return true;
  const a = u.account || {};
  const hay = [u.name, u.username, u.uid, a.email, a.phone, u.bio].filter(Boolean).join(" ").toLowerCase();
  return needle.split(/\s+/).every((p) => hay.includes(p));
}
function sorted() {
  const arr = [...users.values()].filter(matches);
  if (current === "online") return arr.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  if (current === "suspended") return arr.sort((a, b) => (banInfo(a.uid).until - banInfo(b.uid).until));
  return arr.sort((a, b) => { const x = toDate(a.createdAt), y = toDate(b.createdAt); return (y ? y.getTime() : 0) - (x ? x.getTime() : 0); });
}

function avatar(u, big) {
  const box = h("div", { class: "ad-av" + (big ? " lg" : "") });
  if (u && u.photoUrl) {
    const img = h("img", { src: u.photoUrl, alt: "", loading: "lazy", referrerpolicy: "no-referrer" });
    img.addEventListener("error", () => { img.remove(); box.textContent = initial(u); });
    box.append(img);
  } else box.textContent = initial(u);
  return box;
}
const initial = (u) => (nameOf(u).trim()[0] || "?").toUpperCase();
function badge(uid) {
  const st = statusOf(uid);
  return st === "ok" ? null : h("span", { class: "ad-badge " + st }, st === "banned" ? "Banned" : "Suspended");
}
function userRow(u, extra) {
  const a = u.account || {};
  const b = banInfo(u.uid);
  let small;
  if (extra) small = extra;
  else if (b && b.active) small = b.status === "suspended" ? "Until " + fmt(b.until) : "Since " + ago(b.at);
  else small = u.online ? null : "Seen " + ago(toDate(u.lastSeen));
  return h("button", { class: "ad-row", type: "button", onclick: () => openUser(u.uid) },
    avatar(u),
    h("div", { class: "ad-who" },
      h("b", null, nameOf(u)),
      h("span", null, (u.username ? "@" + u.username : "") + (a.email ? " · " + a.email : a.phone ? " · " + a.phone : ""))),
    h("div", { class: "ad-side" },
      badge(u.uid),
      u.online && !extra ? h("small", null, h("i", { class: "ad-dot" }), "Online") : (small ? h("small", null, small) : null)));
}

function renderList() {
  if ($("scrList").hidden) return;
  const d = SCREENS[current];
  $("listTitle").textContent = d.title;
  $("search").hidden = current === "reports" || current === "plus" || current === "refunds" || current === "feedback";
  if (current === "reports") { renderReports(); return; }
  if (current === "feedback") { renderFeedback(); return; }
  if (current === "plus") { renderPlus(); return; }
  if (current === "refunds") { renderRefunds(); return; }
  $("reportChips").hidden = true;
  const rows = sorted();
  $("list").replaceChildren(...rows.slice(0, shown).map((u) => userRow(u)));
  $("empty").textContent = needle ? "No user matches your search." : d.empty;
  $("empty").hidden = rows.length > 0 || users.size === 0;
  $("btnMore").hidden = rows.length <= shown;
  $("btnMore").textContent = "Show more (" + (rows.length - shown) + " left)";
  updateInfo(rows.length);
}
function updateInfo(n) {
  if (current === "plus" || current === "refunds" || current === "feedback") return;
  const parts = [];
  if (!$("scrList").hidden) parts.push((n == null ? sorted().length : n) + (needle ? " found" : " users"));
  if (loadingAccounts > 0) parts.push("loading e-mail / phone details… " + loadingAccounts + " left");
  else if (accountFails > 0) parts.push("e-mail / phone could not be read for " + accountFails + " users (publish the latest rules; the user's app writes them on its next start)");
  $("listSub").textContent = parts.join(" · ");
}
function render() {
  menu();
  { const ps = $("plusSwitch"); if (ps) ps.hidden = current !== "plus"; }
  if (current === "dashboard") { stats(); rangeChips(); newest(); charts(); }
  else if (current === "support") renderSupport();
  else if (current === "promos") renderPromos();
  else if (current === "apk") renderApk();
  else if (current === "limits") renderLimits();
  else renderList();
}

$("search").addEventListener("input", (e) => { needle = e.target.value.trim().toLowerCase(); shown = PAGE; renderList(); });
$("btnMore").addEventListener("click", () => { shown += PAGE; renderList(); });
$("btnCsv").addEventListener("click", () => { closeMenu(); exportCsv([...users.values()]); });

function exportCsv(list) {
  const cell = (v) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection guard
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const head = ["name", "username", "uid", "email", "phone", "provider", "joined", "last seen", "online", "status", "device", "app version"];
  const lines = [head.map(cell).join(",")];
  for (const u of list) {
    const a = u.account || {};
    const b = banInfo(u.uid);
    lines.push([nameOf(u), u.username, u.uid, a.email, a.phone, a.provider, toDate(u.createdAt)?.toISOString(), toDate(u.lastSeen)?.toISOString(),
      u.online ? "yes" : "no", b && b.active ? b.status : "ok", a.device, a.appVersion].map(cell).join(","));
  }
  const blob = new Blob(["﻿" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const link = h("a", { href: URL.createObjectURL(blob), download: "zishuchat-users.csv" });
  document.body.append(link); link.click(); link.remove();
}

// ------------------------------------------------------------------ ZishuChat Plus orders
let plusOrders = [];
let plusError = "";
let plusFilter = "pending";
const PLUS_PRICE = { 1: 149, 3: 399, 6: 749, 12: 1349 };
const orderStatus = (o) => o.status || "pending";
const ORDER_NAMES = { pending: "Pending", approved: "Approved", rejected: "Rejected" };
const rupees = (n) => "\u20B9" + Number(n || 0).toLocaleString("en-IN");
const planName = (m) => (Number(m) === 1 ? "1 month" : Number(m) + " months");
const activeUntil = (u) => { const d = toDate(u && u.plusUntil); return d && d.getTime() > Date.now() ? d : null; };

let plusEnabled = true;
async function loadPlus() {
  try { const c = await getDoc(doc(db, "config", "plus")); plusEnabled = !c.exists() || c.data().enabled !== false; } catch (e) { /* keep default */ }
  try {
    const rs = await getDocs(collection(db, "plus_orders"));
    plusOrders = rs.docs.map((d) => ({ id: d.id, ...d.data() }));
    plusOrders.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    plusError = "";
  } catch (e) {
    plusOrders = [];
    plusError = /permission/i.test(String(e && (e.code || e.message))) ? "Plus orders are not readable yet. Publish the latest Firestore rules (v17)." : friendlyError(e);
  }
}
const dupOf = (o) => plusOrders.filter((x) => x.id !== o.id && x.utr && o.utr && String(x.utr).toUpperCase() === String(o.utr).toUpperCase());
const activeMembers = () => [...users.values()].filter(activeUntil).sort((a, b) => activeUntil(a) - activeUntil(b));

function renderPlusSwitch() {
  const box = $("plusSwitch");
  const on = plusEnabled;
  const btn = h("button", { class: "ad-btn " + (on ? "ad-btn-line" : "ad-btn-brand"), type: "button" }, on ? "Turn subscriptions OFF" : "Turn subscriptions ON");
  btn.onclick = async () => {
    const reason = on ? "Users will see \u201CSubscription is not available yet\u201D instead of the plan chooser, and new payments are blocked until you turn it on again." : "Users can choose a plan and pay again.";
    if (!window.confirm((on ? "Turn Plus subscriptions OFF?\n\n" : "Turn Plus subscriptions ON?\n\n") + reason)) return;
    btn.disabled = true;
    try { await setDoc(doc(db, "config", "plus"), { enabled: !on, updatedAt: serverTimestamp(), by: me.email || me.uid }, { merge: true }); plusEnabled = !on; toast(plusEnabled ? "Subscriptions are ON" : "Subscriptions are OFF"); }
    catch (e) { toast(friendlyError(e), true); }
    renderPlusSwitch();
  };
  btn.className = "ad-btn ad-btn-line ad-sm";
  btn.textContent = on ? "Turn OFF" : "Turn ON";
  box.replaceChildren(h("div", { class: "ad-banner " + (on ? "on" : "off") },
    h("i", { class: "ad-dot" }),
    h("span", { class: "ad-banner-t" }, h("b", null, "Subscriptions " + (on ? "ON" : "OFF")), on ? " \u00B7 users can buy Plus" : " \u00B7 users see \u201Cnot available yet\u201D"),
    btn));
}

function renderPlus() {
  renderPlusSwitch();
  const chips = $("reportChips");
  chips.hidden = false;
  const members = activeMembers();
  const defs = [["pending", "Pending"], ["approved", "Approved"], ["rejected", "Rejected"], ["all", "All"], ["members", "Active members"]];
  chips.replaceChildren(...defs.map(([k, label]) => {
    const n = k === "all" ? plusOrders.length : k === "members" ? members.length : plusOrders.filter((o) => orderStatus(o) === k).length;
    return h("button", { class: "ad-chip", role: "tab", "aria-selected": String(plusFilter === k), onclick: () => { plusFilter = k; shown = PAGE; renderPlus(); } }, label + " (" + n + ")");
  }));
  let rows;
  if (plusFilter === "members") {
    const rs = members;
    rows = rs.map((u) => h("button", { class: "ad-row", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/plus/u~" + encodeURIComponent(u.uid); } },
      avatar(u), h("div", { class: "ad-who" }, h("b", null, nameOf(u)), h("span", null, "@" + (u.username || "") + " \u00B7 until " + fmt(activeUntil(u)))),
      h("div", { class: "ad-side" }, h("span", { class: "ad-badge ok" }, "Plus"), h("small", null, u.plusTickOff ? "Tick off" : "Tick on"))));
    $("empty").textContent = "Nobody has an active Plus membership yet.";
    $("listSub").textContent = rs.length + (rs.length === 1 ? " active member" : " active members");
  } else {
    const rs = plusOrders.filter((o) => plusFilter === "all" || orderStatus(o) === plusFilter);
    rows = rs.map(plusRow);
    $("empty").textContent = plusError || "No orders here.";
    $("listSub").textContent = plusError || rs.length + (rs.length === 1 ? " order" : " orders");
  }
  $("list").replaceChildren(...rows.slice(0, shown));
  $("empty").hidden = rows.length > 0;
  $("search").hidden = true;
  $("btnMore").hidden = rows.length <= shown;
  $("btnMore").textContent = "Show more (" + (rows.length - shown) + " left)";
}

function plusRow(o) {
  const st = orderStatus(o);
  const u = users.get(o.uid) || { uid: o.uid, name: o.name };
  return h("button", { class: "ad-row", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/plus/" + encodeURIComponent(o.id); } },
    avatar(u),
    h("div", { class: "ad-who" }, h("b", null, o.name || nameOf(u)), h("span", null, planName(o.months) + " \u00B7 " + rupees(o.amount) + " \u00B7 UTR " + (o.utr || "—"))),
    h("div", { class: "ad-side" },
      h("span", { class: "ad-badge " + (st === "pending" ? "suspended" : st === "rejected" ? "banned" : "ok") }, ORDER_NAMES[st] || st),
      h("small", null, ago(toDate(o.createdAt)))));
}

function openPlusDetail(id) {
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  if (id.startsWith("u~")) { renderPlusMember(id.slice(2)); return; }
  const o = plusOrders.find((x) => x.id === id);
  if (!o) { $("detailTitle").textContent = "Plus order"; $("detailBody").replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "This order no longer exists.")); return; }
  renderPlusOrder(o);
}

function backToPlus() { closeDetail(); if (cameFromApp) history.back(); else go("plus"); setTimeout(() => { menu(); if (current === "plus") renderPlus(); }, 0); }

async function notifyUser(uid, text) {
  const ref = doc(collection(db, "support_msgs"));
  return { ref, data: { text, audience: "some", uids: [uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" } };
}

const approving = new Set();
const longDate = (d) => d.toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

async function approveOrder(o) {
  if (approving.has(o.id)) return; // a double tap must never approve twice
  approving.add(o.id);
  document.querySelectorAll("#detailBody .ad-actions button").forEach((x) => { x.disabled = true; });
  try {
    const dup = dupOf(o);
    const msg = "Approve " + planName(o.months) + " (" + rupees(o.amount) + ") for " + (o.name || o.uid) + "?" +
      (dup.length ? "\n\nWARNING: " + dup.length + " other order(s) use the same UTR." : "") +
      (!o.promo && PLUS_PRICE[o.months] && PLUS_PRICE[o.months] !== Number(o.amount) ? "\n\nWARNING: the amount does not match the plan price (" + rupees(PLUS_PRICE[o.months]) + ")." : "") +
      "\n\nCheck that the money has arrived in your account first.";
    if (!confirm(msg)) { renderPlusOrder(o); return; }
    const oref = doc(db, "plus_orders", o.id), uref = doc(db, "users", o.uid);
    const nref = doc(collection(db, "support_msgs"));
    let until;
    await runTransaction(db, async (tx) => {
      const os = await tx.get(oref);
      if (!os.exists() || (os.data().status || "pending") !== "pending") throw new Error("ALREADY_HANDLED");
      const us = await tx.get(uref);
      if (!us.exists()) throw new Error("NO_USER");
      const cur = activeUntil(us.data());
      until = new Date(cur ? cur.getTime() : Date.now());
      until.setMonth(until.getMonth() + Number(os.data().months));
      const upd = { plusUntil: Timestamp.fromDate(until), plusPlan: Number(os.data().months) };
      if (!cur) upd.plusSince = serverTimestamp();
      tx.update(uref, upd);
      tx.update(oref, { status: "approved", handledBy: me.email || me.uid, handledAt: serverTimestamp(), until: Timestamp.fromDate(until) });
      tx.set(nref, { text: "Your payment is verified and ZishuChat Plus is now active until " + longDate(until) + ". Open Customize to personalise your chats, and manage your blue tick there. Thank you for supporting ZishuChat!",
        audience: "some", uids: [o.uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
    });
    Object.assign(o, { status: "approved", until, handledBy: me.email || me.uid, handledAt: new Date() });
    const u = users.get(o.uid); if (u) { u.plusUntil = until; u.plusPlan = Number(o.months); }
    toast("Approved. Plus is active until " + fmt(until));
    plusFilter = "pending";
    backToPlus();
  } catch (e) {
    if (e && e.message === "ALREADY_HANDLED") { toast("This order was already handled", true); await loadPlus(); const f = plusOrders.find((x) => x.id === o.id); if (f) renderPlusOrder(f); }
    else if (e && e.message === "NO_USER") toast("This account no longer exists", true);
    else toast(friendlyError(e), true);
  } finally { approving.delete(o.id); }
}

// ------------------------------------------------------------------ reason dialog (replaces the browser's prompt())
function askReason(opts) {
  return new Promise((resolve) => {
    const prev = document.activeElement;
    const area = h("textarea", { class: "rs-area", rows: "4", placeholder: opts.placeholder || "Write a short, clear reason", "aria-label": opts.label || "Reason" });
    const count = h("span", { class: "rs-count" }, "0");
    const okBtn = h("button", { class: "ad-btn " + (opts.tone === "brand" ? "ad-btn-brand" : "ad-btn-danger") + " rs-ok", type: "button", disabled: "" }, opts.confirmText || "Confirm");
    const noBtn = h("button", { class: "ad-btn ad-btn-line rs-cancel", type: "button" }, "Cancel");
    const chips = h("div", { class: "rs-chips" }, ...(opts.presets || []).map((t) =>
      h("button", { class: "rs-chip", type: "button", onclick: () => { area.value = t; sync(); area.focus(); } }, t)));
    const ctx = opts.context ? h("div", { class: "rs-ctx" }, opts.context) : null;
    const box = h("div", { class: "rs-box", role: "dialog", "aria-modal": "true", "aria-label": opts.title },
      h("div", { class: "rs-ico" + (opts.tone === "brand" ? " rs-brand" : ""), "aria-hidden": "true" }, opts.icon || "!"),
      h("h2", { class: "rs-title" }, opts.title),
      h("p", { class: "rs-sub" }, opts.subtitle || ""),
      ctx,
      opts.presets && opts.presets.length ? h("div", { class: "rs-label" }, "Quick reasons") : null,
      opts.presets && opts.presets.length ? chips : null,
      h("div", { class: "rs-label" }, opts.label || "Reason", count),
      area,
      h("div", { class: "rs-note" }, opts.note || "The user sees this message in their Support chat in the app."),
      h("div", { class: "rs-actions" }, noBtn, okBtn));
    const wrap = h("div", { class: "rs-overlay" }, box);
    function sync() {
      const n = area.value.trim().length;
      count.textContent = String(area.value.length);
      okBtn.disabled = n < 3;
    }
    function done(val) {
      document.removeEventListener("keydown", onKey, true);
      wrap.classList.add("rs-out");
      setTimeout(() => { wrap.remove(); document.body.classList.remove("rs-lock"); if (prev && prev.focus) prev.focus(); }, 160);
      resolve(val);
    }
    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); done(null); }
      else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !okBtn.disabled) { e.preventDefault(); done(area.value.trim()); }
    }
    area.addEventListener("input", sync);
    noBtn.addEventListener("click", () => done(null));
    okBtn.addEventListener("click", () => { if (!okBtn.disabled) done(area.value.trim()); });
    wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) done(null); });
    document.addEventListener("keydown", onKey, true);
    document.body.classList.add("rs-lock");
    document.body.appendChild(wrap);
    requestAnimationFrame(() => { wrap.classList.add("rs-in"); area.focus(); });
  });
}

async function rejectOrder(o) {
  if (approving.has(o.id)) return;
  const why = await askReason({
    title: "Reject this payment?",
    subtitle: "Tell the user why, so they can fix it and submit again.",
    context: planName(o.months) + " \u00B7 " + rupees(o.amount) + (o.utr ? " \u00B7 UTR " + o.utr : ""),
    presets: ["Payment not received", "UTR or amount does not match", "Screenshot is unclear", "Duplicate request"],
    confirmText: "Reject payment"
  });
  if (why === null) return;
  if (approving.has(o.id)) return;
  approving.add(o.id);
  const reason = why.trim() || "Payment could not be verified";
  try {
    const oref = doc(db, "plus_orders", o.id), nref = doc(collection(db, "support_msgs"));
    await runTransaction(db, async (tx) => {
      const os = await tx.get(oref);
      if (!os.exists() || (os.data().status || "pending") !== "pending") throw new Error("ALREADY_HANDLED");
      tx.update(oref, { status: "rejected", reason, handledBy: me.email || me.uid, handledAt: serverTimestamp() });
      tx.set(nref, { text: "We could not verify your ZishuChat Plus payment (" + planName(o.months) + ", " + rupees(o.amount) + "). Reason: " + reason + ". If you have paid, please submit the request again with the correct UTR and screenshot.",
        audience: "some", uids: [o.uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
      if (o.promo) { // give the promo code back so the user can try again
        tx.delete(doc(db, "promos", o.promo, "redemptions", o.uid));
        tx.update(doc(db, "promos", o.promo), { used: increment(-1) });
      }
    });
    Object.assign(o, { status: "rejected", reason, handledBy: me.email || me.uid, handledAt: new Date() });
    toast("Order rejected");
    plusFilter = "pending";
    backToPlus();
  } catch (e) {
    toast(e && e.message === "ALREADY_HANDLED" ? "This order was already handled" : friendlyError(e), true);
  } finally { approving.delete(o.id); }
}

/** Extends (or starts) Plus for a user by days / months / years, or sets the exact end. */
async function writePlus(uid, until, note) {
  const u = users.get(uid);
  const snap = await getDoc(doc(db, "users", uid));
  if (!snap.exists()) throw new Error("This account no longer exists");
  const upd = { plusUntil: Timestamp.fromDate(until), plusPlan: 0 };
  if (!activeUntil(snap.data())) upd.plusSince = serverTimestamp();
  const b = writeBatch(db);
  b.update(doc(db, "users", uid), upd);
  if (note) b.set(doc(collection(db, "support_msgs")), { text: note, audience: "some", uids: [uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
  await b.commit();
  if (u) { u.plusUntil = until; u.plusPlan = 0; }
}

function addTime(base, n, unit) {
  const d = new Date(base);
  if (unit === "days") d.setDate(d.getDate() + n);
  else if (unit === "years") d.setFullYear(d.getFullYear() + n);
  else d.setMonth(d.getMonth() + n);
  return d;
}

async function revokePlus(uid, after) {
  const u = users.get(uid);
  if (!confirm("Remove Plus from " + (u ? nameOf(u) : uid) + " now? Their themes, fonts and sounds go back to the defaults.")) return;
  try {
    await updateDoc(doc(db, "users", uid), { plusUntil: deleteField(), plusPlan: deleteField() });
    if (u) { delete u.plusUntil; delete u.plusPlan; }
    toast("Plus removed");
    after();
  } catch (e) { toast(friendlyError(e), true); }
}

/** "ZishuChat Plus" panel: give any amount of time, set an exact end date, or remove Plus. Used in every user's profile. */
function tabPlus(u, panel, after) {
  const redo = after || (() => tabPlus(u, panel));
  const until = activeUntil(u);
  const orders = plusOrders.filter((o) => o.uid === u.uid);
  const num = h("input", { type: "number", min: "1", max: "3650", value: "1", class: "ad-input", style: "width:96px" });
  const unit = h("select", { class: "ad-input", style: "width:auto" }, [["days", "Days"], ["months", "Months"], ["years", "Years"]].map(([k, l]) => h("option", { value: k, selected: k === "months" }, l)));
  const notify = h("input", { type: "checkbox", checked: true, style: "width:20px;height:20px;flex:none;padding:0" });
  const run = async (fn) => { try { await fn(); redo(); } catch (e) { toast(e.message || friendlyError(e), true); } };
  const give = h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => {
    const n = Math.floor(Number(num.value));
    if (!(n >= 1 && n <= 3650)) { toast("Enter a number from 1 to 3650", true); return; }
    const to = addTime(until || Date.now(), n, unit.value);
    if (!confirm("Give " + n + " " + unit.value + " of Plus to " + nameOf(u) + "?\nPlus will run until " + fmt(to) + ".")) return;
    run(async () => { await writePlus(u.uid, to, notify.checked ? "You have received ZishuChat Plus as a gift from the ZishuChat team. It is active until " + longDate(to) + ". Enjoy!" : ""); toast("Plus is active until " + fmt(to)); });
  } }, "Give Plus");
  const parts = [
    h("dl", { style: "margin:0" },
      kv("Status", until ? "Active" : "Not active"),
      kv("Active until", until ? fmt(until) : "—"),
      kv("Blue tick", until ? (u.plusTickOff ? "Hidden (user's choice)" : "Shown") : "—"),
      kv("Orders", String(orders.length))),
    h("h3", { class: "ad-h2", style: "margin-top:18px" }, "Give Plus"),
    h("p", { class: "ad-muted" }, "Adds time on top of what the user already has. When the time is over, Plus turns off by itself and the user's look and sounds go back to the defaults."),
    h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0" }, num, unit, give),
    h("label", { class: "ad-muted", style: "display:flex;gap:8px;align-items:center;font-size:.9rem" }, notify, "Tell the user in the Support chat"),
  ];
  if (until) parts.push(h("div", { class: "ad-actions" }, h("button", { class: "ad-btn ad-btn-danger", type: "button", onclick: () => revokePlus(u.uid, redo) }, "Remove Plus")));
  if (orders.length) parts.push(h("h3", { class: "ad-h2", style: "margin-top:18px" }, "Orders"), h("div", { class: "ad-list" }, orders.map(plusRow)));
  panel.replaceChildren(...parts);
}

function renderPlusMember(uid) {
  const u = users.get(uid) || { uid, name: "Unknown" };
  $("detailTitle").textContent = "Plus member";
  const box = h("div", { class: "ad-card ad-pad" });
  tabPlus(u, box, () => renderPlusMember(uid));
  $("detailBody").replaceChildren(personCard("Member", uid, u.name, u.username), box);
}

async function promoCheck(o) {
  let text;
  try {
    const sn = await getDoc(doc(db, "promos", o.promo));
    if (!sn.exists()) text = "This code no longer exists.";
    else {
      const p = sn.data(), base = PLUS_PRICE[o.months] || Number(o.listPrice) || 0;
      let exp = base;
      if (p.minMonths && Number(o.months) < p.minMonths) text = "Code needs a plan of " + p.minMonths + "+ months (expected " + rupees(base) + ").";
      else {
        if (p.type === "percent") exp = Math.max(1, base - Math.round(base * p.value / 100));
        else if (p.type === "flat") exp = Math.max(1, base - p.value);
        text = Number(o.amount) === exp ? "OK: " + describePromo(p) + " \u2192 expected " + rupees(exp) + "." : "MISMATCH: " + describePromo(p) + " \u2192 expected " + rupees(exp) + " but the order says " + rupees(o.amount) + ".";
      }
    }
  } catch (e) { text = friendlyError(e); }
  const el = document.querySelector("#promoCheck dd");
  if (el) { el.textContent = text; if (/MISMATCH|needs|no longer/.test(text)) el.style.color = "var(--danger)"; }
}

function renderPlusOrder(o) {
  $("detailTitle").textContent = "Plus order";
  const st = orderStatus(o);
  const parts = [];
  const dup = dupOf(o);
  if (dup.length) parts.push(h("div", { class: "ad-card ad-pad", style: "border:1.5px solid var(--danger)" },
    h("b", { style: "color:var(--danger)" }, "Duplicate UTR"),
    h("p", { class: "ad-muted" }, "The same UTR appears in " + dup.length + " other order(s): " + dup.map((x) => (x.name || x.uid) + " (" + (ORDER_NAMES[orderStatus(x)] || x.status) + ")").join(", ") + ".")));
  parts.push(h("div", { class: "ad-card ad-pad" }, h("dl", { style: "margin:0" },
    kv("Status", ORDER_NAMES[st] || st),
    kv("Plan", planName(o.months)),
    kv("Amount", rupees(o.amount) + (!o.promo && PLUS_PRICE[o.months] && PLUS_PRICE[o.months] !== Number(o.amount) ? " (plan price is " + rupees(PLUS_PRICE[o.months]) + ")" : "")),
    o.promo ? kv("Promo code", o.promo + " \u00B7 list price " + rupees(o.listPrice || PLUS_PRICE[o.months])) : null,
    o.promo ? h("div", { class: "ad-kv", id: "promoCheck" }, h("dt", null, "Promo check"), h("dd", null, "Checking…")) : null,
    kv("Submitted", o.createdAt ? fmt(toDate(o.createdAt)) + " (" + ago(toDate(o.createdAt)) + ")" : "—"),
    o.handledBy ? kv("Handled by", o.handledBy + (o.handledAt ? " \u00B7 " + ago(toDate(o.handledAt)) : "")) : null,
    o.reason ? kv("Reject reason", o.reason) : null,
    o.until ? kv("Plus until", fmt(toDate(o.until))) : null)));
  parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Payment details"), h("dl", { style: "margin:0" },
    kv("Name", o.name),
    kv("Phone", o.phone, o.phone ? copyBtn(o.phone) : null),
    kv("Email", o.email, o.email ? copyBtn(o.email) : null),
    kv("UTR / transaction ID", o.utr, o.utr ? copyBtn(o.utr) : null),
    kv("Paid at", o.paidAt ? fmt(toDate(o.paidAt)) : "—"))));
  if (o.promo) promoCheck(o);
  parts.push(personCard("Account", o.uid, o.name, (users.get(o.uid) || {}).username));
  if (o.screenshot) parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Payment screenshot"),
    h("a", { href: o.screenshot, target: "_blank", rel: "noopener noreferrer" }, h("img", { class: "ad-shot", src: o.screenshot, alt: "Payment screenshot", loading: "lazy", referrerpolicy: "no-referrer", style: "max-height:520px;object-fit:contain" }))));
  const acts = [];
  if (st !== "approved") acts.push(h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => approveOrder(o) }, "Approve & activate Plus"));
  if (st === "pending") acts.push(h("button", { class: "ad-btn ad-btn-danger", type: "button", onclick: () => rejectOrder(o) }, "Reject"));
  if (st === "approved") acts.push(h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/plus/u~" + encodeURIComponent(o.uid); } }, "Open member (remove Plus)"));
  parts.push(h("div", { class: "ad-actions" }, acts));
  $("detailBody").replaceChildren(...parts.filter(Boolean));
}

// ------------------------------------------------------------------ Plus refund requests
let refunds = [];
let refundError = "";
let refundFilter = "pending";
const REFUND_NAMES = { pending: "Pending", approved: "Approved", rejected: "Declined" };
const REFUND_REASONS = { not_working: "Plus is not working for the user", accidental: "Paid by mistake", duplicate: "Paid twice", features: "Features not as expected", other: "Other reason" };
const refundStatus = (r) => r.status || "pending";

async function loadRefunds() {
  try {
    const rs = await getDocs(collection(db, "refunds"));
    refunds = rs.docs.map((d) => ({ id: d.id, ...d.data() }));
    refunds.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    refundError = "";
  } catch (e) {
    refunds = [];
    refundError = /permission/i.test(String(e && (e.code || e.message))) ? "Refund requests are not readable yet. Publish the latest Firestore rules (v26)." : friendlyError(e);
  }
}

function renderRefunds() {
  const chips = $("reportChips");
  chips.hidden = false;
  const defs = [["pending", "Pending"], ["approved", "Approved"], ["rejected", "Declined"], ["all", "All"]];
  chips.replaceChildren(...defs.map(([k, label]) => {
    const n = k === "all" ? refunds.length : refunds.filter((r) => refundStatus(r) === k).length;
    return h("button", { class: "ad-chip", role: "tab", "aria-selected": String(refundFilter === k), onclick: () => { refundFilter = k; shown = PAGE; renderRefunds(); } }, label + " (" + n + ")");
  }));
  const rs = refunds.filter((r) => refundFilter === "all" || refundStatus(r) === refundFilter);
  $("list").replaceChildren(...rs.map(refundRow).slice(0, shown));
  $("empty").textContent = refundError || "No refund requests here.";
  $("empty").hidden = rs.length > 0;
  $("listSub").textContent = refundError || rs.length + (rs.length === 1 ? " request" : " requests");
  $("search").hidden = true;
  $("btnMore").hidden = rs.length <= shown;
  $("btnMore").textContent = "Show more (" + (rs.length - shown) + " left)";
}

function refundRow(r) {
  const st = refundStatus(r);
  const u = users.get(r.uid) || { uid: r.uid, name: r.name };
  return h("button", { class: "ad-row", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/refunds/" + encodeURIComponent(r.id); } },
    avatar(u),
    h("div", { class: "ad-who" }, h("b", null, r.name || nameOf(u)), h("span", null, rupees(r.amount) + " · " + (REFUND_REASONS[r.category] || r.category || "—"))),
    h("div", { class: "ad-side" },
      h("span", { class: "ad-badge " + (st === "pending" ? "suspended" : st === "rejected" ? "banned" : "ok") }, REFUND_NAMES[st] || st),
      h("small", null, ago(toDate(r.createdAt)))));
}

function openRefundDetail(id) {
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  const r = refunds.find((x) => x.id === id);
  if (!r) { $("detailTitle").textContent = "Refund request"; $("detailBody").replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "This request no longer exists.")); return; }
  renderRefund(r);
}

function backToRefunds() { closeDetail(); if (cameFromApp) history.back(); else go("refunds"); setTimeout(() => { menu(); if (current === "refunds") renderRefunds(); }, 0); }

function renderRefund(r) {
  $("detailTitle").textContent = "Refund request";
  const st = refundStatus(r);
  const order = plusOrders.find((o) => o.id === r.orderId);
  const activated = order && order.handledAt ? toDate(order.handledAt) : null;
  const filed = toDate(r.createdAt);
  const hrs = activated && filed ? Math.round((filed.getTime() - activated.getTime()) / 36e5 * 10) / 10 : null;
  const u = users.get(r.uid);
  const parts = [];
  parts.push(h("div", { class: "ad-card ad-pad" }, h("dl", { style: "margin:0" },
    kv("Status", REFUND_NAMES[st] || st),
    kv("Refund amount", rupees(r.amount)),
    kv("Plan", planName(r.months)),
    kv("UTR of the payment", r.utr || "—", r.utr ? copyBtn(r.utr) : null),
    kv("Plus activated", activated ? fmt(activated) : "—"),
    kv("Request sent", filed ? fmt(filed) + (hrs != null ? " (" + hrs + " h after activation)" : "") : "—"),
    kv("Plus right now", u && activeUntil(u) ? "Active until " + fmt(activeUntil(u)) : "Not active"),
    r.handledBy ? kv("Decided by", r.handledBy + (r.handledAt ? " · " + ago(toDate(r.handledAt)) : "")) : null,
    r.refundRef ? kv("Refund reference", r.refundRef) : null,
    r.adminNote ? kv(st === "rejected" ? "Decline reason" : "Admin note", r.adminNote) : null)));
  parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Why they want a refund"), h("dl", { style: "margin:0" },
    kv("Reason", REFUND_REASONS[r.category] || r.category || "—")),
    h("p", { style: "white-space:pre-wrap;margin:10px 0 0;line-height:1.45" }, r.details || "")));
  const bank = r.method === "bank";
  if (r.method === "bank" || r.method === "upi") {
    // older requests that still carry their own payout details
    parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Send the money to"), h("dl", { style: "margin:0" },
      kv("Method", bank ? "Bank account" : "UPI"),
      bank ? kv("Account holder", r.holder || "—", r.holder ? copyBtn(r.holder) : null) : kv("UPI ID", r.upi || "—", r.upi ? copyBtn(r.upi) : null),
      bank ? kv("Account number", r.acc || "—", r.acc ? copyBtn(r.acc) : null) : null,
      bank ? kv("IFSC", r.ifsc || "—", r.ifsc ? copyBtn(r.ifsc) : null) : null)));
  } else {
    parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Send the money to"),
      h("p", { style: "margin:0;line-height:1.45" }, "Refund the same UPI account that made the payment (find it with the UTR above, in your UPI app or bank statement). The user was told refunds go nowhere else.")));
  }
  parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Contact"), h("dl", { style: "margin:0" },
    kv("Name", r.name),
    kv("Phone", r.phone, r.phone ? copyBtn(r.phone) : null),
    kv("Email", r.email, r.email ? copyBtn(r.email) : null))));
  parts.push(personCard("Account", r.uid, r.name, (users.get(r.uid) || {}).username));
  if (order) parts.push(h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/plus/" + encodeURIComponent(order.id); } }, "Open the payment (Plus order)"));
  if (r.screenshot) parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Screenshot from the user"),
    h("a", { href: r.screenshot, target: "_blank", rel: "noopener noreferrer" }, h("img", { class: "ad-shot", src: r.screenshot, alt: "Screenshot", loading: "lazy", referrerpolicy: "no-referrer", style: "max-height:520px;object-fit:contain" }))));
  if (st === "pending") parts.push(h("div", { class: "ad-actions" },
    h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => approveRefund(r) }, "Approve refund & remove Plus"),
    h("button", { class: "ad-btn ad-btn-danger", type: "button", onclick: () => rejectRefund(r) }, "Decline")));
  else parts.push(h("p", { class: "ad-muted", style: "padding:4px 2px" }, "This request has been decided. The user has been told in their Support chat."));
  $("detailBody").replaceChildren(...parts.filter(Boolean));
}

const refunding = new Set();

async function approveRefund(r) {
  if (refunding.has(r.id)) return;
  const dest = r.method === "bank" ? "bank account " + (r.acc || "") + " (" + (r.ifsc || "") + ")" : r.method === "upi" ? "UPI " + (r.upi || "") : "the UPI account the payment came from";
  if (!confirm("Approve the refund of " + rupees(r.amount) + " for " + (r.name || r.uid) + "?\n\nSend it back to: " + dest + (r.utr ? "\nPayment UTR: " + r.utr : "") + "\n\nZishuChat Plus is removed from the account when you approve. Send the money first or right after, then add the reference on the next step.")) return;
  const ref = prompt("Your payment reference / UTR for the refund you sent (optional, the user will see it):", "");
  if (ref === null) return;
  const note = prompt("Short note for the user (optional):", "");
  if (note === null) return;
  refunding.add(r.id);
  document.querySelectorAll("#detailBody .ad-actions button").forEach((x) => { x.disabled = true; });
  try {
    const rref = doc(db, "refunds", r.id), uref = doc(db, "users", r.uid), nref = doc(collection(db, "support_msgs"));
    await runTransaction(db, async (tx) => {
      const rs = await tx.get(rref);
      if (!rs.exists() || (rs.data().status || "pending") !== "pending") throw new Error("ALREADY_HANDLED");
      const us = await tx.get(uref);
      const upd = { status: "approved", handledBy: me.email || me.uid, handledAt: serverTimestamp() };
      if (ref.trim()) upd.refundRef = ref.trim();
      if (note.trim()) upd.adminNote = note.trim();
      tx.update(rref, upd);
      if (us.exists()) tx.update(uref, { plusUntil: deleteField(), plusPlan: deleteField() });
      tx.set(nref, { text: "Your refund of " + rupees(r.amount) + " for ZishuChat Plus is approved and is being sent to " + dest + "." + (ref.trim() ? " Reference: " + ref.trim() + "." : "") + (note.trim() ? " " + note.trim() : "") + " ZishuChat Plus has been switched off on your account. Thank you for trying ZishuChat.",
        audience: "some", uids: [r.uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
    });
    const uu = users.get(r.uid); if (uu) { delete uu.plusUntil; delete uu.plusPlan; }
    Object.assign(r, { status: "approved", refundRef: ref.trim() || undefined, adminNote: note.trim() || undefined, handledBy: me.email || me.uid, handledAt: new Date() });
    toast("Refund approved. Plus removed.");
    refundFilter = "pending";
    backToRefunds();
  } catch (e) {
    if (e && e.message === "ALREADY_HANDLED") { toast("This request was already decided", true); await loadRefunds(); const f = refunds.find((x) => x.id === r.id); if (f) renderRefund(f); }
    else toast(friendlyError(e), true);
  } finally { refunding.delete(r.id); }
}

async function rejectRefund(r) {
  if (refunding.has(r.id)) return;
  const why = await askReason({
    title: "Decline this refund?",
    subtitle: "The user keeps ZishuChat Plus and gets this reason in their Support chat.",
    context: rupees(r.amount) + " \u00B7 " + (r.name || r.uid) + (r.utr ? " \u00B7 UTR " + r.utr : ""),
    presets: ["Refund is not possible for this payment", "Details do not match our records", "Already refunded", "Duplicate request"],
    confirmText: "Decline refund"
  });
  if (why === null) return;
  if (refunding.has(r.id)) return;
  const reason = why.trim() || "Refund is not possible for this payment";
  refunding.add(r.id);
  try {
    const rref = doc(db, "refunds", r.id), nref = doc(collection(db, "support_msgs"));
    await runTransaction(db, async (tx) => {
      const rs = await tx.get(rref);
      if (!rs.exists() || (rs.data().status || "pending") !== "pending") throw new Error("ALREADY_HANDLED");
      tx.update(rref, { status: "rejected", adminNote: reason, handledBy: me.email || me.uid, handledAt: serverTimestamp() });
      tx.set(nref, { text: "We could not approve your refund request for ZishuChat Plus (" + rupees(r.amount) + "). Reason: " + reason + ". Your Plus membership stays active.",
        audience: "some", uids: [r.uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
    });
    Object.assign(r, { status: "rejected", adminNote: reason, handledBy: me.email || me.uid, handledAt: new Date() });
    toast("Refund declined");
    refundFilter = "pending";
    backToRefunds();
  } catch (e) {
    toast(e && e.message === "ALREADY_HANDLED" ? "This request was already decided" : friendlyError(e), true);
  } finally { refunding.delete(r.id); }
}

// ------------------------------------------------------------------ feedback from the app (Settings -> Send feedback)
let feedbackList = [];
let feedbackError = "";
let feedbackFilter = "new";
let feedbackCat = "all";
const FB_CATS = { suggestion: "Suggestion", bug: "Problem", praise: "Praise", other: "Other" };
const FB_RATE = ["", "Poor", "Fair", "Good", "Very good", "Excellent"];
const feedbackStatus = (f) => f.status === "done" ? "done" : "new";

async function loadFeedback() {
  try {
    const rs = await getDocs(collection(db, "feedback"));
    feedbackList = rs.docs.map((d) => ({ id: d.id, ...d.data() }));
    feedbackList.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    feedbackError = "";
  } catch (e) {
    feedbackList = [];
    feedbackError = /permission/i.test(String(e && (e.code || e.message))) ? "Feedback is not readable yet. Publish the latest Firestore rules (v30)." : friendlyError(e);
  }
}

function starText(n) {
  const k = Math.max(0, Math.min(5, Math.round(n || 0)));
  return h("span", { class: "fb-stars", "aria-label": k + " out of 5 stars" }, "★".repeat(k), h("i", null, "★".repeat(5 - k)));
}

function feedbackStats() {
  const rated = feedbackList.filter((f) => f.rating > 0);
  const avg = rated.length ? rated.reduce((a, f) => a + f.rating, 0) / rated.length : 0;
  const bars = [5, 4, 3, 2, 1].map((n) => {
    const c = rated.filter((f) => f.rating === n).length;
    const pct = rated.length ? Math.round(c * 100 / rated.length) : 0;
    return h("div", { class: "fb-bar" }, h("span", null, n + "★"), h("div", { class: "fb-track" }, h("div", { class: "fb-fill", style: "width:" + pct + "%" })), h("em", null, String(c)));
  });
  const newN = feedbackList.filter((f) => feedbackStatus(f) === "new").length;
  return h("div", { class: "ad-card ad-pad fb-stats" },
    h("div", { class: "fb-big" },
      h("b", null, rated.length ? avg.toFixed(1) : "—"),
      starText(avg),
      h("small", null, rated.length ? rated.length + (rated.length === 1 ? " rating" : " ratings") : "No ratings yet")),
    h("div", { class: "fb-bars" }, ...bars),
    h("div", { class: "fb-mini" },
      h("div", null, h("b", null, String(feedbackList.length)), h("span", null, "Total")),
      h("div", null, h("b", null, String(newN)), h("span", null, "To review")),
      h("div", null, h("b", null, String(feedbackList.filter((f) => f.category === "bug").length)), h("span", null, "Problems"))));
}

function renderFeedback() {
  const chips = $("reportChips");
  chips.hidden = false;
  const sdefs = [["new", "New"], ["done", "Handled"], ["all", "All"]];
  const cdefs = [["all", "Any topic"], ["suggestion", "Suggestions"], ["bug", "Problems"], ["praise", "Praise"], ["other", "Other"]];
  const byStatus = (f) => feedbackFilter === "all" || feedbackStatus(f) === feedbackFilter;
  chips.replaceChildren(
    ...sdefs.map(([k, label]) => {
      const n = feedbackList.filter((f) => k === "all" || feedbackStatus(f) === k).length;
      return h("button", { class: "ad-chip", role: "tab", "aria-selected": String(feedbackFilter === k), onclick: () => { feedbackFilter = k; shown = PAGE; renderFeedback(); } }, label + " (" + n + ")");
    }),
    h("span", { class: "fb-sep", "aria-hidden": "true" }),
    ...cdefs.map(([k, label]) =>
      h("button", { class: "ad-chip", role: "tab", "aria-selected": String(feedbackCat === k), onclick: () => { feedbackCat = k; shown = PAGE; renderFeedback(); } }, label)));
  const rows = feedbackList.filter((f) => byStatus(f) && (feedbackCat === "all" || f.category === feedbackCat));
  const nodes = rows.slice(0, shown).map(feedbackRow);
  $("list").replaceChildren(...(feedbackList.length && !feedbackError ? [feedbackStats()] : []), ...nodes);
  $("empty").textContent = feedbackError || "No feedback here.";
  $("empty").hidden = rows.length > 0;
  $("listSub").textContent = feedbackError || rows.length + (rows.length === 1 ? " message" : " messages");
  $("search").hidden = true;
  $("btnMore").hidden = rows.length <= shown;
  $("btnMore").textContent = "Show more (" + (rows.length - shown) + " left)";
}

function feedbackRow(f) {
  const st = feedbackStatus(f);
  const u = users.get(f.uid) || { uid: f.uid, name: f.name };
  return h("button", { class: "ad-row", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/feedback/" + encodeURIComponent(f.id); } },
    avatar(u),
    h("div", { class: "ad-who" },
      h("b", null, f.name || nameOf(u)),
      h("span", { class: "fb-line" }, f.rating ? starText(f.rating) : null, f.rating ? " · " : "", FB_CATS[f.category] || "Other"),
      h("span", { class: "fb-prev" }, f.message || "")),
    h("div", { class: "ad-side" },
      h("span", { class: "ad-badge " + (st === "new" ? "suspended" : "ok") }, st === "new" ? "New" : "Handled"),
      h("small", null, ago(toDate(f.createdAt)))));
}

function openFeedbackDetail(id) {
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  const f = feedbackList.find((x) => x.id === id);
  if (!f) { $("detailTitle").textContent = "Feedback"; $("detailBody").replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "This feedback no longer exists.")); return; }
  renderFeedbackDetail(f);
}

function backToFeedback() { closeDetail(); if (cameFromApp) history.back(); else go("feedback"); setTimeout(() => { menu(); if (current === "feedback") renderFeedback(); }, 0); }

function renderFeedbackDetail(f) {
  $("detailTitle").textContent = "Feedback";
  const st = feedbackStatus(f);
  const filed = toDate(f.createdAt);
  const parts = [];
  parts.push(h("div", { class: "ad-card ad-pad" },
    h("div", { class: "fb-head" },
      f.rating ? h("div", { class: "fb-rate" }, starText(f.rating), h("b", null, FB_RATE[f.rating] || "")) : h("div", { class: "ad-muted" }, "No rating given"),
      h("span", { class: "ad-badge " + (st === "new" ? "suspended" : "ok") }, st === "new" ? "New" : "Handled")),
    h("div", { class: "fb-topic" }, FB_CATS[f.category] || "Other"),
    h("p", { class: "fb-msg" }, f.message || "")));
  parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Details"), h("dl", { style: "margin:0" },
    kv("Sent", filed ? fmt(filed) : "—"),
    kv("App version", f.appVersion || "Not shared"),
    kv("Device", f.device || "Not shared"),
    kv("Android API", f.android != null ? String(f.android) : "Not shared"),
    f.repliedAt ? kv("Replied", fmt(toDate(f.repliedAt)) + (f.repliedBy ? " · " + f.repliedBy : "")) : null)));
  if (f.reply) parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Your reply"), h("p", { class: "fb-msg", style: "margin:0" }, f.reply)));
  parts.push(personCard("From", f.uid, f.name, f.username));
  parts.push(h("div", { class: "ad-actions" },
    h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => replyFeedback(f) }, f.reply ? "Reply again" : "Reply in Support chat"),
    h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => setFeedbackStatus(f, st === "new" ? "done" : "new") }, st === "new" ? "Mark as handled" : "Move back to New"),
    h("button", { class: "ad-btn ad-btn-danger", type: "button", onclick: () => deleteFeedback(f) }, "Delete")));
  $("detailBody").replaceChildren(...parts.filter(Boolean));
}

const fbBusy = new Set();

async function setFeedbackStatus(f, status) {
  if (fbBusy.has(f.id)) return;
  fbBusy.add(f.id);
  try {
    await updateDoc(doc(db, "feedback", f.id), { status, handledBy: me.email || me.uid, handledAt: serverTimestamp() });
    f.status = status;
    toast(status === "done" ? "Marked as handled" : "Moved back to New");
    if (feedbackFilter !== "all") feedbackFilter = status === "done" ? "new" : "done";
    backToFeedback();
    setTimeout(() => menu(), 0);
  } catch (e) { toast(friendlyError(e), true); }
  finally { fbBusy.delete(f.id); }
}

async function replyFeedback(f) {
  const text = await askReason({
    tone: "brand",
    icon: "✉",
    title: "Reply to " + (f.name || "this user"),
    subtitle: "Your answer arrives in the user's Support chat inside the app.",
    context: (f.rating ? f.rating + "★ · " : "") + (FB_CATS[f.category] || "Other") + " · “" + String(f.message || "").slice(0, 90) + (String(f.message || "").length > 90 ? "…" : "") + "”",
    presets: ["Thank you for the feedback! We have noted it.", "Thanks for reporting this. We are looking into it.", "Great suggestion. We will consider it for an upcoming update."],
    label: "Your reply",
    placeholder: "Write your reply",
    note: "This message is sent to the user's Support chat.",
    confirmText: "Send reply"
  });
  if (text === null || fbBusy.has(f.id)) return;
  fbBusy.add(f.id);
  try {
    const b = writeBatch(db);
    b.set(doc(collection(db, "support_msgs")), { text, audience: "some", uids: [f.uid], ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" });
    b.update(doc(db, "feedback", f.id), { status: "done", reply: text, repliedAt: serverTimestamp(), repliedBy: me.email || me.uid, handledBy: me.email || me.uid, handledAt: serverTimestamp() });
    await b.commit();
    Object.assign(f, { status: "done", reply: text, repliedAt: new Date(), repliedBy: me.email || me.uid });
    toast("Reply sent");
    renderFeedbackDetail(f);
    menu();
  } catch (e) { toast(friendlyError(e), true); }
  finally { fbBusy.delete(f.id); }
}

async function deleteFeedback(f) {
  if (!confirm("Delete this feedback for good?")) return;
  if (fbBusy.has(f.id)) return;
  fbBusy.add(f.id);
  try {
    await deleteDoc(doc(db, "feedback", f.id));
    feedbackList = feedbackList.filter((x) => x.id !== f.id);
    toast("Feedback deleted");
    backToFeedback();
  } catch (e) { toast(friendlyError(e), true); }
  finally { fbBusy.delete(f.id); }
}

// ------------------------------------------------------------------ app download (APK link on the public website)
let apkCfg = null;
let apkLoaded = false;
const APK_PAGE = () => new URL("download.html", location.href).href;

function cleanApkUrl(raw) {
  let u = String(raw || "").trim();
  const m = u.match(/^https:\/\/drive\.google\.com\/file\/d\/([\w-]+)/);
  if (m) u = "https://drive.google.com/uc?export=download&id=" + m[1]; // a Drive share link becomes a direct download link
  return u;
}

async function renderApk() {
  const box = $("apkBody");
  if (!apkLoaded) {
    box.replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "Loading…"));
    try { const sn = await getDoc(doc(db, "config", "app")); apkCfg = sn.exists() ? sn.data() : null; apkLoaded = true; }
    catch (e) { box.replaceChildren(h("p", { class: "ad-muted", style: "padding:20px;color:var(--danger)" }, /permission/i.test(String(e && (e.code || e.message))) ? "Not allowed. Publish the latest Firestore rules (v19)." : friendlyError(e))); return; }
  }
  const cur = apkCfg || {};
  const url = h("input", { class: "ad-input", type: "url", placeholder: "https://…/ZishuChat.apk", value: cur.apkUrl || "", autocomplete: "off" });
  const ver = h("input", { class: "ad-input", placeholder: "e.g. 1.4.0", maxlength: "20", value: cur.version || "" });
  const size = h("input", { class: "ad-input", placeholder: "e.g. 24 MB (optional)", maxlength: "20", value: cur.size || "" });
  const notes = h("textarea", { class: "ad-input", rows: "5", maxlength: "1500", placeholder: "What is new in this version (one line per change)" }, cur.notes || "");
  const force = h("input", { type: "checkbox", id: "apkForce" });
  force.checked = cur.force === true;
  const forceRow = h("label", { class: "ad-muted", style: "display:flex;gap:8px;align-items:center;margin:10px 0" }, force, "Force update: users on an older version cannot skip the update notice");
  const save = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, cur.apkUrl ? "Save new version" : "Save download link");
  save.onclick = async () => {
    const link = cleanApkUrl(url.value);
    if (!/^https:\/\/[^\s]+$/.test(link)) { toast("Enter a full https:// link", true); return; }
    if (!ver.value.trim()) { toast("Enter the version name", true); return; }
    save.disabled = true;
    try {
      const hist = Array.isArray(cur.history) ? cur.history.slice() : [];
      if (cur.apkUrl && (cur.apkUrl !== link || cur.version !== ver.value.trim())) hist.unshift({ url: cur.apkUrl, version: cur.version || "", ts: cur.updatedAt || Timestamp.now() });
      const data = { apkUrl: link, version: ver.value.trim(), size: size.value.trim(), notes: notes.value.trim(), force: force.checked, updatedAt: Timestamp.now(), by: me.email || me.uid, history: hist.slice(0, 10) };
      await setDoc(doc(db, "config", "app"), data);
      apkCfg = data;
      toast("Saved. The website now offers version " + data.version);
      renderApk();
    } catch (e) { toast(friendlyError(e), true); } finally { save.disabled = false; }
  };
  const field = (label, el, hint) => h("div", null, h("span", { class: "ad-label" }, label), el, hint ? h("small", { class: "ad-muted" }, hint) : null);
  const live = cur.apkUrl ? h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Live on the website"),
    h("dl", { style: "margin:0" }, kv("Version", cur.version || "—"), kv("Updated", cur.updatedAt ? fmt(toDate(cur.updatedAt)) : "—"), kv("Link", cur.apkUrl, copyBtn(cur.apkUrl))),
    h("div", { class: "ad-actions" },
      h("a", { class: "ad-btn ad-btn-line", href: cur.apkUrl, target: "_blank", rel: "noopener noreferrer" }, "Test the download"),
      h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => copy(APK_PAGE()) }, "Copy download page link"))) : null;
  const hist = Array.isArray(cur.history) && cur.history.length ? h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "Earlier versions"),
    h("div", { class: "ad-list" }, cur.history.map((x) => h("div", { class: "ad-row", style: "cursor:default" },
      h("div", { class: "ad-who" }, h("b", null, "Version " + (x.version || "?")), h("span", null, x.url)),
      h("div", { class: "ad-side" }, h("small", null, x.ts ? ago(toDate(x.ts)) : ""),
        h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { url.value = x.url; ver.value = x.version || ""; window.scrollTo({ top: 0, behavior: "smooth" }); toast("Filled in. Press Save to make it live."); } }, "Use again")))))) : null;
  box.replaceChildren(live,
    h("div", { class: "ad-card ad-pad" },
      h("h2", { class: "ad-h2" }, cur.apkUrl ? "Publish a new version" : "Set the APK download link"),
      h("p", { class: "ad-muted" }, "Paste the direct download link of the APK (GitHub Releases, Cloudinary, your own server…). A Google Drive share link is converted automatically. The public download page and every Download button on the website use this link; when a new version comes, just replace it here."),
      h("div", { class: "ad-form ad-grid2" }, field("APK download link", url), field("Version name", ver), field("File size", size), h("div")),
      field("Release notes", notes, "Shown on the download page and in the in-app update notice."),
      forceRow,
      h("p", { class: "ad-muted" }, "Users who open the app on an older version see an update notice with an Update button that downloads this APK. Use the same numbering as the app (for example 1.0.0, 1.1.0)."),
      h("div", { class: "ad-actions" }, save)),
    hist);
}

// ------------------------------------------------------------------ promo codes
let promos = [];
let promoLoaded = false;
let promoError = "";
const promoExpiry = (p) => toDate(p.expiresAt);
const promoState = (p) => {
  if (p.active === false) return ["Disabled", "suspended"];
  const ex = promoExpiry(p);
  if (ex && ex.getTime() <= Date.now()) return ["Expired", "banned"];
  if (p.maxUses > 0 && (p.used || 0) >= p.maxUses) return ["Used up", "banned"];
  return ["Active", "ok"];
};
function describePromo(p) {
  const w = p.type === "free" ? p.value + " days of Plus free" : p.type === "percent" ? p.value + "% off" : rupees(p.value) + " off";
  return w + (p.type !== "free" && p.minMonths > 1 ? " on plans of " + p.minMonths + "+ months" : "");
}
async function loadPromos() {
  try {
    const rs = await getDocs(collection(db, "promos"));
    promos = rs.docs.map((d) => ({ id: d.id, ...d.data() }));
    promos.sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
    promoError = "";
  } catch (e) {
    promos = [];
    promoError = /permission/i.test(String(e && (e.code || e.message))) ? "Promo codes are not readable yet. Publish the latest Firestore rules (v18)." : friendlyError(e);
  }
  promoLoaded = true;
}
function genCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let c = "ZISHU";
  const r = crypto.getRandomValues(new Uint8Array(5));
  for (const x of r) c += A[x % A.length];
  return c;
}

async function renderPromos() {
  const box = $("promoBody");
  if (!promoLoaded) { box.replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "Loading…")); await loadPromos(); }
  box.replaceChildren(promoForm(), h("h2", { class: "ad-h2", style: "margin:22px 4px 10px" }, "Your codes (" + promos.length + ")"),
    promoError ? h("p", { class: "ad-muted", style: "padding:14px;color:var(--danger)" }, promoError) : null,
    promos.length ? h("div", { class: "ad-promos" }, promos.map(promoCard)) : (promoError ? null : h("p", { class: "ad-muted", style: "padding:14px" }, "No promo codes yet. Create your first one above.")));
}

function promoForm() {
  const code = h("input", { class: "ad-input", placeholder: "CODE (A-Z, 0-9)", maxlength: "32", autocomplete: "off", style: "text-transform:uppercase;font-family:monospace" });
  const gen = h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { code.value = genCode(); } }, "Generate");
  const title = h("input", { class: "ad-input", placeholder: "Note for yourself (optional)", maxlength: "80" });
  const type = h("select", null, [["free", "Free Plus (gift days)"], ["percent", "Percent off"], ["flat", "Flat \u20B9 off"]].map(([k, l]) => h("option", { value: k }, l)));
  const val = h("input", { type: "number", min: "1", class: "ad-input", value: "365" });
  const valLabel = h("span", { class: "ad-label" }, "Free days");
  const presets = h("div", { style: "display:flex;gap:6px;flex-wrap:wrap;margin-top:6px" },
    [[30, "1 month"], [90, "3 months"], [180, "6 months"], [365, "1 year"]].map(([d, l]) => h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { val.value = d; } }, l)));
  const minM = h("select", null, [[0, "Any plan"], [3, "3 months or longer"], [6, "6 months or longer"], [12, "12 months only"]].map(([k, l]) => h("option", { value: k }, l)));
  const minRow = h("div", null, h("span", { class: "ad-label" }, "Works on"), minM);
  const valid = h("select", null, [["1", "1 day"], ["3", "3 days"], ["7", "1 week"], ["30", "30 days"], ["date", "Until a date\u2026"], ["never", "Until I delete it"]].map(([k, l]) => h("option", { value: k, selected: k === "never" }, l)));
  const until = h("input", { type: "date", class: "ad-input", hidden: true });
  const max = h("input", { type: "number", min: "0", value: "0", class: "ad-input" });
  function sync() {
    const t = type.value;
    valLabel.textContent = t === "free" ? "Free days" : t === "percent" ? "Percent off (1-99)" : "Rupees off";
    presets.hidden = t !== "free";
    minRow.hidden = t === "free";
    if (t === "free") val.value = 365; else if (t === "percent") val.value = 50; else val.value = 50;
  }
  type.addEventListener("change", sync);
  valid.addEventListener("change", () => { until.hidden = valid.value !== "date"; });
  sync();
  const make = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, "Create promo code");
  make.onclick = async () => {
    const c = code.value.trim().toUpperCase();
    const v = Math.floor(Number(val.value));
    if (!/^[A-Z0-9_-]{3,32}$/.test(c)) { toast("Code: 3-32 letters, digits, - or _", true); return; }
    if (!(v >= 1)) { toast("Enter a value", true); return; }
    if (type.value === "percent" && v > 99) { toast("Percent must be 1-99. For 100% use Free Plus.", true); return; }
    if (type.value === "free" && v > 3650) { toast("Free days can be at most 3650", true); return; }
    let exp = null;
    if (valid.value === "date") {
      if (!until.value) { toast("Pick the last day", true); return; }
      exp = new Date(until.value + "T23:59:59");
      if (exp.getTime() <= Date.now()) { toast("That date is in the past", true); return; }
    } else if (valid.value !== "never") exp = new Date(Date.now() + Number(valid.value) * 86400000);
    make.disabled = true;
    try {
      const ref = doc(db, "promos", c);
      if ((await getDoc(ref)).exists()) { toast("This code already exists", true); return; }
      await setDoc(ref, { code: c, title: title.value.trim(), type: type.value, value: v, minMonths: type.value === "free" ? 0 : Number(minM.value),
        maxUses: Math.max(0, Math.floor(Number(max.value) || 0)), used: 0, active: true, expiresAt: exp ? Timestamp.fromDate(exp) : null,
        createdAt: serverTimestamp(), by: me.email || me.uid });
      toast("Promo code " + c + " created");
      await loadPromos();
      renderPromos();
    } catch (e) { toast(friendlyError(e), true); } finally { make.disabled = false; }
  };
  const field = (label, el, extra) => h("div", null, h("span", { class: "ad-label" }, label), el, extra || null);
  return h("div", { class: "ad-card ad-pad" },
    h("h2", { class: "ad-h2" }, "New promo code"),
    h("div", { class: "ad-form ad-grid2" },
      h("div", null, h("span", { class: "ad-label" }, "Code"), h("div", { style: "display:flex;gap:8px" }, code, gen)),
      field("Note", title),
      field("What it gives", type),
      h("div", null, valLabel, val, presets),
      minRow,
      field("Valid for", valid, until),
      field("Max uses (0 = unlimited)", max)),
    h("div", { class: "ad-actions" }, make));
}

function promoCard(p) {
  const [label, cls] = promoState(p);
  const ex = promoExpiry(p);
  const info = [describePromo(p), ex ? "ends " + fmt(ex) : "no end date", "used " + (p.used || 0) + (p.maxUses > 0 ? "/" + p.maxUses : "")].join(" \u00B7 ");
  const slot = h("div");
  return h("div", { class: "ad-card ad-pad ad-promo" },
    h("div", { style: "display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap" },
      h("b", { class: "ad-promo-code" }, p.id), h("span", { class: "ad-badge " + cls }, label)),
    p.title ? h("p", { class: "ad-muted", style: "margin:4px 0" }, p.title) : null,
    h("p", { style: "margin:6px 0" }, info),
    h("div", { class: "ad-actions", style: "margin-top:8px" },
      h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => copy(p.id) }, "Copy"),
      h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: async () => { try { await updateDoc(doc(db, "promos", p.id), { active: p.active === false }); p.active = p.active === false; renderPromos(); } catch (e) { toast(friendlyError(e), true); } } }, p.active === false ? "Enable" : "Disable"),
      h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => showRedemptions(p, slot) }, "Who used it"),
      h("button", { class: "ad-btn ad-btn-danger ad-sm", type: "button", onclick: () => deletePromo(p) }, "Delete")),
    slot);
}

async function showRedemptions(p, slot) {
  slot.replaceChildren(h("p", { class: "ad-muted" }, "Loading…"));
  try {
    const rs = await getDocs(collection(db, "promos", p.id, "redemptions"));
    const rows = rs.docs.map((d) => ({ uid: d.id, ...d.data() })).sort((a, b) => (toDate(b.ts)?.getTime() || 0) - (toDate(a.ts)?.getTime() || 0));
    slot.replaceChildren(rows.length ? h("div", { class: "ad-list", style: "margin-top:8px" }, rows.map((r) => {
      const u = users.get(r.uid) || { uid: r.uid, name: "Unknown" };
      return h("button", { class: "ad-row", type: "button", onclick: () => { cameFromApp = true; location.hash = "#/users/" + encodeURIComponent(r.uid); } },
        avatar(u), h("div", { class: "ad-who" }, h("b", null, nameOf(u)), h("span", null, "@" + (u.username || "") + " \u00B7 " + (r.type === "free" ? "got free Plus" : "paid " + rupees(r.amount)))),
        h("div", { class: "ad-side" }, h("small", null, ago(toDate(r.ts)))));
    })) : h("p", { class: "ad-muted", style: "margin-top:8px" }, "Nobody has used this code yet."));
  } catch (e) { slot.replaceChildren(h("p", { class: "ad-muted", style: "color:var(--danger)" }, friendlyError(e))); }
}

async function deletePromo(p) {
  if (!confirm("Delete code " + p.id + "? It stops working immediately. Plus that users already got stays.")) return;
  try {
    const rs = await getDocs(collection(db, "promos", p.id, "redemptions"));
    for (let i = 0; i < rs.docs.length; i += 400) {
      const b = writeBatch(db);
      rs.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
      await b.commit();
    }
    await deleteDoc(doc(db, "promos", p.id));
    promos = promos.filter((x) => x.id !== p.id);
    toast("Code deleted");
    renderPromos();
  } catch (e) { toast(friendlyError(e), true); }
}

// ------------------------------------------------------------------ reports
const REASON_NAMES = { spam: "Spam", harassment: "Harassment or bullying", hate: "Hate speech", sexual: "Nudity or sexual content",
  violence: "Violence or threats", scam: "Scam or fraud", impersonation: "Impersonation", other: "Something else" };
const STATUS_NAMES = { open: "Open", resolved: "Resolved", dismissed: "Dismissed" };
const reasonName = (r) => REASON_NAMES[r.reason] || r.reason || "—";
const reportStatus = (r) => r.status || "open";

function renderReports() {
  const chips = $("reportChips");
  chips.hidden = false;
  const defs = [["open", "Open"], ["resolved", "Resolved"], ["dismissed", "Dismissed"], ["all", "All"]];
  chips.replaceChildren(...defs.map(([k, label]) => {
    const n = k === "all" ? reports.length : reports.filter((r) => reportStatus(r) === k).length;
    return h("button", { class: "ad-chip", role: "tab", "aria-selected": String(reportFilter === k), onclick: () => { reportFilter = k; shown = PAGE; renderReports(); } }, label + " (" + n + ")");
  }));
  const rows = reports.filter((r) => (reportFilter === "all" || reportStatus(r) === reportFilter) && (!needle ||
    [r.targetName, r.targetUsername, r.reporterName, r.reporterUsername, r.messageText, r.details, reasonName(r)].filter(Boolean).join(" ").toLowerCase().includes(needle)));
  $("list").replaceChildren(...rows.slice(0, shown).map(reportRow));
  $("empty").textContent = reportsError || (needle ? "No report matches your search." : "No reports here.");
  $("empty").hidden = rows.length > 0;
  $("btnMore").hidden = rows.length <= shown;
  $("btnMore").textContent = "Show more (" + (rows.length - shown) + " left)";
  $("listSub").textContent = reportsError ? reportsError : rows.length + (rows.length === 1 ? " report" : " reports");
}

function reportRow(r) {
  const st = reportStatus(r);
  const target = users.get(r.targetUid) || { uid: r.targetUid, name: r.targetName, username: r.targetUsername };
  const what = (r.type === "message" ? "Message · " : "User · ") + reasonName(r);
  return h("button", { class: "ad-row", type: "button", onclick: () => openReport(r.id) },
    avatar(target),
    h("div", { class: "ad-who" },
      h("b", null, r.targetName || (r.targetUsername ? "@" + r.targetUsername : r.targetUid || "Unknown")),
      h("span", null, what + " · by " + (r.reporterName || r.reporterUsername || "someone"))),
    h("div", { class: "ad-side" },
      h("span", { class: "ad-badge " + (st === "open" ? "suspended" : st === "dismissed" ? "" : "ok") }, STATUS_NAMES[st] || st),
      h("small", null, ago(toDate(r.createdAt)))));
}

async function setReportStatus(r, status) {
  try {
    await updateDoc(doc(db, "reports", r.id), { status, handledBy: me.email || me.uid, handledAt: serverTimestamp() });
    r.status = status;
    toast(status === "open" ? "Report reopened" : "Report marked " + status);
    reportFilter = "open";
    closeDetail();
    if (cameFromApp) history.back(); else go("reports");
    setTimeout(() => { menu(); if (current === "reports") renderReports(); }, 0);
  } catch (e) { toast(friendlyError(e), true); }
}
async function removeReport(r) {
  if (!confirm("Delete this report permanently?")) return;
  try {
    await deleteDoc(doc(db, "reports", r.id));
    reports = reports.filter((x) => x.id !== r.id);
    toast("Report deleted");
    closeDetail(); go("reports");
  } catch (e) { toast(friendlyError(e), true); }
}

function openReportDetail(id) {
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  const r = reports.find((x) => x.id === id);
  if (!r) { $("detailTitle").textContent = "Report"; $("detailBody").replaceChildren(h("p", { class: "ad-muted", style: "padding:20px" }, "This report no longer exists.")); return; }
  renderReportDetail(r);
}

function personCard(title, uid, name, username) {
  const u = users.get(uid) || { uid, name, username };
  const open = uid ? () => openUser(uid) : null;
  return h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, title),
    h("button", { class: "ad-row", type: "button", onclick: open },
      avatar(u),
      h("div", { class: "ad-who" }, h("b", null, name || nameOf(u)), h("span", null, (username ? "@" + username : "") + (uid ? " · " + uid : ""))),
      h("div", { class: "ad-side" }, badge(uid) || null)));
}

function renderReportDetail(r) {
  $("detailTitle").textContent = "Report";
  const st = reportStatus(r);
  const parts = [];
  parts.push(h("div", { class: "ad-card ad-pad" },
    h("dl", { style: "margin:0" },
      kv("Type", r.type === "message" ? "Message report" : "User report"),
      kv("Reason", reasonName(r)),
      kv("Status", STATUS_NAMES[st] || st),
      kv("Sent", r.createdAt ? fmt(toDate(r.createdAt)) + " (" + ago(toDate(r.createdAt)) + ")" : "—"),
      r.handledBy ? kv("Handled by", r.handledBy + (r.handledAt ? " · " + ago(toDate(r.handledAt)) : "")) : null)));
  parts.push(personCard("Reported user", r.targetUid, r.targetName, r.targetUsername));
  parts.push(personCard("Reported by", r.reporterUid, r.reporterName, r.reporterUsername));
  if (r.type === "message") {
    const box = h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Reported message"));
    if (r.messageUrl && r.messageType === "image") {
      box.append(h("a", { href: r.messageUrl, target: "_blank", rel: "noopener noreferrer" }, h("img", { class: "ad-shot", src: r.messageUrl, alt: "Reported photo", loading: "lazy", referrerpolicy: "no-referrer" })));
    }
    box.append(h("p", { class: "ad-quote" }, r.messageText || "[" + (r.messageType || "message") + "]"));
    box.append(h("p", { class: "ad-muted" }, (r.messageAt ? fmt(new Date(r.messageAt)) + " · " : "") + "Chat " + (r.chatId || "—")));
    parts.push(box);
  }
  parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "What the reporter said"),
    h("p", { class: "ad-quote" }, r.details || "(no description)")));
  const shots = Array.isArray(r.screenshots) ? r.screenshots : [];
  if (shots.length) {
    parts.push(h("div", { class: "ad-card ad-pad" }, h("h3", { class: "ad-h2" }, "Screenshots (" + shots.length + ")"),
      h("div", { class: "ad-shots" }, shots.map((u) => h("a", { href: u, target: "_blank", rel: "noopener noreferrer" },
        h("img", { class: "ad-shot", src: u, alt: "Screenshot", loading: "lazy", referrerpolicy: "no-referrer" }))))));
  }
  const acts = [];
  if (st !== "resolved") acts.push(h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => setReportStatus(r, "resolved") }, "Mark resolved"));
  if (st !== "dismissed") acts.push(h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => setReportStatus(r, "dismissed") }, "Dismiss"));
  if (st !== "open") acts.push(h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => setReportStatus(r, "open") }, "Reopen"));
  if (r.targetUid) acts.push(h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => openUser(r.targetUid) }, "Open user (suspend / ban)"));
  acts.push(h("button", { class: "ad-btn ad-btn-danger", type: "button", onclick: () => removeReport(r) }, "Delete report"));
  parts.push(h("div", { class: "ad-actions" }, acts));
  $("detailBody").replaceChildren(...parts);
}

// ------------------------------------------------------------------ detail view
let tab = "overview";
async function openDetail(uid) {
  tab = returnTab || "overview";
  returnTab = null;
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  let u = users.get(uid);
  if (!u) { // a deleted account that is still somebody's contact: show what is known
    u = { uid, name: "Deleted account", deleted: true };
  }
  if (!u.deleted) { // always re-read: the list keeps a cached copy that can be days old (location, last app start)
    try { const s = await getDoc(doc(db, "users", uid, "private", "account")); u.account = s.exists() ? s.data() : {}; }
    catch (e) { if (!u.account) u.account = {}; }
  }
  drawDetail(u);
}

function kv(label, value, extra) {
  const dd = h("dd", null, value == null || value === "" ? "—" : value);
  if (extra) dd.append(" ", extra);
  return h("div", { class: "ad-kv" }, h("dt", null, label), dd);
}
function copyBtn(text) {
  return h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => copy(text) }, "Copy");
}

function drawDetail(u) {
  $("detailTitle").textContent = nameOf(u);
  const body = $("detailBody");
  const b = banInfo(u.uid);
  const hero = h("div", { class: "ad-card ad-hero" },
    avatar(u, true),
    h("div", { class: "ad-who" },
      h("h2", null, nameOf(u)),
      h("p", null, (u.username ? "@" + u.username : "") + (u.online ? " · Online now" : u.lastSeen ? " · Seen " + ago(toDate(u.lastSeen)) : "")),
      h("p", null, badge(u.uid))));
  const tabs = h("div", { class: "ad-tabs", role: "tablist" });
  const panel = h("div", { class: "ad-card ad-panel" });
  const defs = [["overview", "Overview"], ["contacts", "Contacts"], ["savedby", "Saved by"], ["blockedby", "Blocked by"], ["blocked", "Blocked users"], ["groups", "Chats & groups"], ["plus", "ZishuChat Plus"], ["moderation", "Suspend / ban"]];
  if (u.deleted) defs.length = 1;
  function select(k) {
    tab = k;
    [...tabs.children].forEach((t, i) => t.setAttribute("aria-selected", String(defs[i][0] === k)));
    panel.replaceChildren(h("p", { class: "ad-muted", style: "padding:14px 0" }, "Loading…"));
    ({ overview: tabOverview, contacts: tabContacts, savedby: tabSavedBy, blockedby: tabBlockedBy, blocked: tabBlockedUsers, groups: tabGroups, plus: (x, pn) => tabPlus(x, pn), moderation: tabModeration })[k](u, panel);
  }
  defs.forEach(([k, label]) => tabs.append(h("button", { class: "ad-tab", role: "tab", "aria-selected": String(k === tab), onclick: () => select(k) }, label)));
  body.replaceChildren(...[hero, b && b.active ? banBox(b) : null, tabs, panel].filter(Boolean));
  select(tab);
}

function banBox(b) {
  return h("div", { class: "ad-banbox " + b.status },
    h("b", null, b.status === "banned" ? "This account is banned" : "This account is suspended until " + fmt(b.until)),
    b.reason ? h("div", null, "Reason: " + b.reason) : null,
    h("div", { class: "ad-muted ad-small" }, "Set " + (b.at ? fmt(b.at) : "") + (b.by ? " by " + b.by : "")));
}

function tabOverview(u, panel) {
  const a = u.account || {};
  const dl = h("dl", { style: "margin:0" },
    kv("User ID", h("code", null, u.uid), copyBtn(u.uid)),
    kv("Name", u.name), kv("Username", u.username ? "@" + u.username : ""),
    kv("Bio", u.bio),
    kv("E-mail", a.email, a.email ? h("small", { class: "ad-muted" }, a.emailVerified ? "(verified)" : "(not verified)") : null),
    kv("Phone", a.phone),
    kv("Sign-in method", a.provider),
    kv("Joined", fmt(toDate(u.createdAt))),
    kv("Last seen", u.hideLastSeen ? "Hidden by the user" : (u.online ? "Online now" : fmt(toDate(u.lastSeen)))),
    kv("Last app start", fmt(toDate(a.lastLogin))),
    kv("Location (approx.)", [a.locCity, a.locRegion, a.locCountry].filter(Boolean).join(", "), a.locAt ? h("small", { class: "ad-muted" }, "from network address, " + ago(toDate(a.locAt))) : null),
    kv("Phone model", a.device), kv("Android", a.android), kv("App version", a.appVersion), kv("App language", a.language),
    kv("Photo", u.photoUrl ? h("a", { href: u.photoUrl, target: "_blank", rel: "noopener noreferrer" }, "Open photo") : ""));
  panel.replaceChildren(dl);
  if (!a.email && !a.phone && !u.deleted) {
    panel.append(h("p", { class: "ad-note", style: "margin:12px 0" }, "E-mail and phone appear here after this user opens the updated app once (and the latest Firestore rules are published)."));
  }
}

async function nameFor(id) {
  let u = users.get(id);
  if (!u) {
    try { const s = await getDoc(doc(db, "users", id)); if (s.exists()) { u = { uid: id, ...s.data() }; } } catch (e) { /* ignore */ }
  }
  return u || { uid: id, name: "Deleted account", deleted: true };
}
function personRow(u, sub) {
  return h("button", { class: "ad-row", type: "button", onclick: () => openUser(u.uid) },
    avatar(u),
    h("div", { class: "ad-who" }, h("b", null, nameOf(u)), h("span", null, (u.username ? "@" + u.username : "") + (sub ? (u.username ? " · " : "") + sub : ""))),
    h("div", { class: "ad-side" }, badge(u.uid)));
}

// one pill = one searchable list of people (contacts, saved by, blocked by, blocked users)
async function peopleTab(panel, title, hint, load) {
  let items;
  try { items = await load(); }
  catch (e) { panel.replaceChildren(h("p", { class: "ad-err" }, friendlyError(e))); return; }
  items.sort((x, y) => nameOf(x.p).localeCompare(nameOf(y.p)));
  const search = h("input", { type: "search", class: "ad-search ad-search-flat", placeholder: "Search name, @username or ID", autocomplete: "off" });
  const count = h("div", { class: "ad-h3" });
  const list = h("div", { class: "ad-list" });
  const empty = h("p", { class: "ad-muted" });
  const note = items.note ? h("p", { class: "ad-note", style: "margin:8px 0" }, items.note) : null;
  function draw() {
    const q = search.value.trim().toLowerCase().replace(/^@/, "");
    const rows = items.filter((x) => !q || [x.p.name, x.p.username, x.p.uid].filter(Boolean).join(" ").toLowerCase().includes(q));
    count.textContent = title + " (" + (q ? rows.length + " of " + items.length : items.length) + ")";
    list.replaceChildren(...rows.map((x) => personRow(x.p, x.sub || "")));
    empty.textContent = q ? "No one matches your search." : hint.empty;
    empty.hidden = rows.length > 0;
  }
  search.addEventListener("input", draw);
  draw();
  panel.replaceChildren(...[h("p", { class: "ad-muted ad-small", style: "margin:12px 0 8px" }, hint.about), note, search, count, list, empty].filter(Boolean));
}

let allBlocked = null; // [{ owner, id }] from the collection group of every "blocked" list
function tabContacts(u, panel) {
  return peopleTab(panel, "Saved contacts", { about: "People this user has saved in their contacts.", empty: "No saved contacts." }, async () => {
    const cs = await getDocs(collection(db, "users", u.uid, "contacts"));
    return Promise.all(cs.docs.map(async (d) => ({ p: await nameFor(d.id), sub: toDate(d.data().addedAt) ? "added " + ago(toDate(d.data().addedAt)) : "" })));
  });
}
function tabSavedBy(u, panel) {
  return peopleTab(panel, "Saved by", { about: "People who have this user in their contacts.", empty: "Nobody has saved this user yet." }, async () => {
    if (!allContacts) {
      const snap = await getDocs(collectionGroup(db, "contacts"));
      allContacts = snap.docs.map((d) => ({ owner: d.ref.parent.parent.id, id: d.id }));
    }
    return Promise.all(allContacts.filter((c) => c.id === u.uid).map(async (c) => ({ p: await nameFor(c.owner) })));
  });
}
function tabBlockedBy(u, panel) {
  return peopleTab(panel, "Blocked by", { about: "People who have blocked this user.", empty: "Nobody has blocked this user." }, async () => {
    const owners = new Map();
    let note = "";
    try {
      const mirror = await getDocs(collection(db, "users", u.uid, "blockedBy"));
      mirror.docs.forEach((d) => owners.set(d.id, toDate(d.data().at)));
    } catch (e) { /* mirror not readable: the group query below may still work */ }
    try {
      if (!allBlocked) {
        const snap = await getDocs(collectionGroup(db, "blocked"));
        allBlocked = snap.docs.map((d) => ({ owner: d.ref.parent.parent.id, id: d.id, at: toDate(d.data().at || d.data().addedAt) }));
      }
      allBlocked.filter((c) => c.id === u.uid).forEach((c) => owners.set(c.owner, c.at || owners.get(c.owner) || null));
    } catch (e) { note = "The complete list needs the latest Firestore rules (v14). Only blocks made with the newest app are shown for now."; }
    const out = await Promise.all([...owners].map(async ([id, at]) => ({ p: await nameFor(id), sub: at ? "blocked " + ago(at) : "" })));
    if (note) out.note = note;
    return out;
  });
}
function tabBlockedUsers(u, panel) {
  return peopleTab(panel, "Blocked users", { about: "People this user has blocked.", empty: "This user has not blocked anyone." }, async () => {
    const bl = await getDocs(collection(db, "users", u.uid, "blocked"));
    return Promise.all(bl.docs.map(async (d) => ({ p: await nameFor(d.id), sub: toDate(d.data().at || d.data().addedAt) ? "blocked " + ago(toDate(d.data().at || d.data().addedAt)) : "" })));
  });
}

const groupAv = (g, big) => avatar({ name: g.name || "Group", photoUrl: g.photoUrl || "" }, big);
function openGroup(id) { cameFromApp = true; returnTab = "groups"; location.hash = "#/" + (current === "reports" || current === "plus" || current === "refunds" || current === "feedback" ? "users" : current) + "/g~" + encodeURIComponent(id); }
let returnTab = null;

async function tabGroups(u, panel) {
  try {
    const snap = await getDocs(query(collection(db, "chats"), where("members", "array-contains", u.uid)));
    const groups = [], directs = [];
    snap.forEach((d) => { const c = d.data(); (c.type === "group" ? groups : directs).push({ id: d.id, ...c }); });
    groups.sort((x, y) => (toDate(y.lastTs)?.getTime() || 0) - (toDate(x.lastTs)?.getTime() || 0));
    const people = await Promise.all(directs.map(async (c) => ({ p: await nameFor((c.members || []).find((m) => m !== u.uid) || ""), at: toDate(c.lastTs) })));
    people.sort((x, y) => (y.at?.getTime() || 0) - (x.at?.getTime() || 0));
    const search = h("input", { type: "search", class: "ad-search ad-search-flat", placeholder: "Search groups and chats", autocomplete: "off" });
    const gHead = h("div", { class: "ad-h3" }), pHead = h("div", { class: "ad-h3" });
    const gList = h("div", { class: "ad-list" }), pList = h("div", { class: "ad-list" });
    const gEmpty = h("p", { class: "ad-muted" }), pEmpty = h("p", { class: "ad-muted" });
    function draw() {
      const q = search.value.trim().toLowerCase().replace(/^@/, "");
      const gs = groups.filter((g) => !q || (g.name || "Group").toLowerCase().includes(q));
      const ps = people.filter((x) => !q || [x.p.name, x.p.username].filter(Boolean).join(" ").toLowerCase().includes(q));
      gHead.textContent = "Groups (" + gs.length + ")";
      pHead.textContent = "One-to-one chats (" + ps.length + ")";
      gList.replaceChildren(...gs.map((g) => h("button", { class: "ad-row", type: "button", onclick: () => openGroup(g.id) },
        groupAv(g),
        h("div", { class: "ad-who" }, h("b", null, g.name || "Group"), h("span", null, (g.members || []).length + " members" + ((g.admins || []).includes(u.uid) ? " · group admin" : ""))),
        h("div", { class: "ad-side" }, h("small", null, g.lastTs ? "Active " + ago(toDate(g.lastTs)) : "")))));
      pList.replaceChildren(...ps.map((c) => personRow(c.p, c.at ? "active " + ago(c.at) : "")));
      gEmpty.textContent = q ? "No group matches." : "Not in any group."; gEmpty.hidden = gs.length > 0;
      pEmpty.textContent = q ? "No chat matches." : "No chats."; pEmpty.hidden = ps.length > 0;
    }
    search.addEventListener("input", draw);
    draw();
    panel.replaceChildren(
      h("p", { class: "ad-note", style: "margin:12px 0" }, "Only names and counts are shown here. Message contents are not displayed in this panel. Tap a group or a chat to see its details."),
      search, gHead, gList, gEmpty, pHead, pList, pEmpty);
  } catch (e) {
    panel.replaceChildren(h("p", { class: "ad-err" }, friendlyError(e)));
  }
}

// ---- group details (opened from the "Chats & groups" pill)
async function openGroupDetail(id) {
  $("detail").hidden = false;
  document.body.style.overflow = "hidden";
  $("detail").scrollTop = 0;
  $("detailTitle").textContent = "Group";
  const body = $("detailBody");
  body.replaceChildren(h("p", { class: "ad-muted", style: "padding:14px 0" }, "Loading…"));
  let g;
  try {
    const s = await getDoc(doc(db, "chats", id));
    if (!s.exists()) { body.replaceChildren(h("p", { class: "ad-muted", style: "padding:14px 0" }, "This group no longer exists.")); return; }
    g = { id, ...s.data() };
  } catch (e) { body.replaceChildren(h("p", { class: "ad-err" }, friendlyError(e))); return; }
  $("detailTitle").textContent = g.name || "Group";
  const members = g.members || [];
  const admins = g.admins || [];
  const creator = g.createdBy ? await nameFor(g.createdBy) : null;
  const hero = h("div", { class: "ad-card ad-hero" }, groupAv(g, true),
    h("div", { class: "ad-who" }, h("h2", null, g.name || "Group"), h("p", null, (g.type === "group" ? "Group" : "Chat") + " · " + members.length + " members")));
  const dl = h("dl", { style: "margin:0" },
    kv("Group ID", h("code", null, id), copyBtn(id)),
    kv("Name", g.name), kv("Description", g.description),
    kv("Created by", creator ? h("a", { href: "#", onclick: (e) => { e.preventDefault(); openUser(creator.uid); } }, nameOf(creator)) : ""),
    kv("Created", fmt(toDate(g.createdAt))),
    kv("Last activity", fmt(toDate(g.lastTs))),
    kv("Members", String(members.length)), kv("Group admins", String(admins.length)),
    kv("Disappearing messages", g.disappearMs ? Math.round(g.disappearMs / 3600e3) + " hours" : "Off"),
    kv("Photo", g.photoUrl ? h("a", { href: g.photoUrl, target: "_blank", rel: "noopener noreferrer" }, "Open photo") : ""));
  const people = await Promise.all(members.map(async (m) => ({ p: await nameFor(m), role: m === g.createdBy ? "creator" : admins.includes(m) ? "admin" : "member" })));
  const rank = { creator: 0, admin: 1, member: 2 };
  people.sort((x, y) => rank[x.role] - rank[y.role] || nameOf(x.p).localeCompare(nameOf(y.p)));
  const search = h("input", { type: "search", class: "ad-search ad-search-flat", placeholder: "Search members", autocomplete: "off" });
  const head = h("div", { class: "ad-h3" });
  const list = h("div", { class: "ad-list" });
  function draw() {
    const q = search.value.trim().toLowerCase().replace(/^@/, "");
    const rows = people.filter((x) => !q || [x.p.name, x.p.username, x.p.uid].filter(Boolean).join(" ").toLowerCase().includes(q));
    head.textContent = "Members (" + (q ? rows.length + " of " + people.length : people.length) + ")";
    list.replaceChildren(...rows.map((x) => personRow(x.p, x.role === "member" ? "" : x.role)));
  }
  search.addEventListener("input", draw);
  draw();
  body.replaceChildren(hero, h("div", { class: "ad-card ad-panel" }, dl), h("div", { class: "ad-card ad-panel", style: "margin-top:12px" },
    h("p", { class: "ad-note", style: "margin:0 0 8px" }, "Message contents are not shown in this panel."), search, head, list));
}

const DURATIONS = [["1h", "1 hour", 3600e3], ["1d", "24 hours", DAY], ["3d", "3 days", 3 * DAY], ["7d", "7 days", 7 * DAY], ["30d", "30 days", 30 * DAY], ["custom", "Until a date I choose…", 0]];
function tabModeration(u, panel) {
  const b = banInfo(u.uid);
  const self = me && u.uid === me.uid;
  panel.replaceChildren();
  if (self) { panel.append(h("p", { class: "ad-note", style: "margin:12px 0" }, "This is your own account. It cannot be suspended or banned from the panel.")); return; }
  if (b) {
    panel.append(h("div", { class: "ad-banbox " + (b.active ? b.status : "") },
      h("b", null, b.active ? (b.status === "banned" ? "Currently banned" : "Currently suspended until " + fmt(b.until)) : "Earlier suspension (ended " + fmt(b.until) + ")"),
      b.reason ? h("div", null, "Reason: " + b.reason) : null,
      h("div", { class: "ad-muted ad-small" }, "Set " + (b.at ? fmt(b.at) : "") + (b.by ? " by " + b.by : ""))));
  } else panel.append(h("p", { class: "ad-note", style: "margin:12px 0" }, "This account is in good standing."));

  const reason = h("textarea", { placeholder: "Reason (the user sees it on the suspended screen)", maxlength: "300" });
  const sel = h("select", null, DURATIONS.map(([k, label]) => h("option", { value: k }, label)));
  sel.value = "1d";
  const when = h("input", { type: "datetime-local" });
  when.hidden = true;
  sel.addEventListener("change", () => { when.hidden = sel.value !== "custom"; });
  const busy = (btns, on) => btns.forEach((x) => { x.disabled = on; });

  const bSus = h("button", { class: "ad-btn ad-btn-warn", type: "button" }, "Suspend");
  const bBan = h("button", { class: "ad-btn ad-btn-danger", type: "button" }, "Ban permanently");
  const bRes = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, "Restore access");
  const all = [bSus, bBan, bRes];

  async function write(status, until) {
    if (!confirm((status === "banned" ? "Ban " : "Suspend ") + nameOf(u) + (until ? " until " + fmt(until) : " permanently") + "?")) return;
    busy(all, true);
    try {
      const data = { status, reason: reason.value.trim(), by: me.uid, byEmail: me.email || "", at: serverTimestamp() };
      if (until) data.until = Timestamp.fromDate(until);
      await setDoc(doc(db, "bans", u.uid), data);
      bans.set(u.uid, { ...data, at: new Date() });
      toast(status === "banned" ? "Account banned" : "Account suspended");
      render(); drawDetail(u);
    } catch (e) { toast(friendlyError(e), true); busy(all, false); }
  }
  bSus.addEventListener("click", () => {
    let until;
    if (sel.value === "custom") {
      until = when.value ? new Date(when.value) : null;
      if (!until || until.getTime() < Date.now() + 60e3) { toast("Pick a date and time in the future", true); return; }
    } else until = new Date(Date.now() + DURATIONS.find((d) => d[0] === sel.value)[2]);
    write("suspended", until);
  });
  bBan.addEventListener("click", () => write("banned", null));
  bRes.addEventListener("click", async () => {
    if (!confirm("Restore access for " + nameOf(u) + "?")) return;
    busy(all, true);
    try {
      await deleteDoc(doc(db, "bans", u.uid));
      bans.delete(u.uid);
      toast("Access restored");
      render(); drawDetail(u);
    } catch (e) { toast(friendlyError(e), true); busy(all, false); }
  });

  bRes.hidden = !b;
  panel.append(h("div", { class: "ad-h3" }, b ? "Change status" : "Suspend or ban"),
    h("div", { class: "ad-form" },
      reason,
      h("div", null, h("label", { class: "ad-label" }, "Suspend for"), sel, when),
      h("div", { class: "ad-actions" }, bSus, bBan, bRes),
      h("p", { class: "ad-note" }, "A suspended or banned user sees an “Account suspended” screen instead of the app, and the server stops accepting their messages and calls. " +
        "Their chats and profile stay as they are. Restore access removes the restriction at once.")));
}


// ------------------------------------------------------------------ support chat (official account)
const SUPPORT_DEFAULTS = { name: "ZishuChat Support", username: "support", bio: "Official account of ZishuChat. Updates, tips and help.", photoUrl: "", verified: true };
const WELCOME_DEFAULTS = [
  { text: "Welcome to ZishuChat \u{1F44B}\n\nThank you for joining. ZishuChat is a fast, private messenger built for everyday conversations with your friends, family and groups.\n\nWhat you can do:\n• Send messages, photos, voice notes and files\n• Create groups and make voice or video calls\n• Pin, star, reply to and forward messages\n• Lock private chats and customize themes in Settings\n\nThis is the official ZishuChat Support chat. Important updates, new features and help will arrive here.", image: "default" },
  { text: "Your privacy and our terms\n\nPrivacy: your chats belong to you. We never sell your personal data or show ads based on your messages. You decide who can contact you, and you can block or report any account from its profile.\n\nTerms of use: please be respectful. Spam, harassment, scams and illegal content are not allowed, and accounts that break these rules can be suspended or banned.\n\nMedia storage notice: photos you send are uploaded to ImgBB, and videos, voice messages and files are uploaded to Cloudinary. These are third-party services, so please share only media you are comfortable storing there.\n\nNeed help? Messages from this chat are official; ZishuChat will never ask for your password or verification codes.", image: "" },
];
const LOGO = "assets/img/logo.png";
const BANNER = "assets/img/welcome-banner.jpg";
let supportCfg = null;
let welcomeItems = [];
let supportMsgs = [];
let supportLoaded = false;
let supportView = "home";
let supportLoading = false;
const draft = { text: "", aud: "all", image: "", picked: new Set(), search: "", filter: "all", limit: 60 };

async function loadSupport() {
  const [c, w, m] = await Promise.all([getDoc(doc(db, "config", "support")), getDoc(doc(db, "config", "welcome")), getDocs(collection(db, "support_msgs"))]);
  supportCfg = { ...SUPPORT_DEFAULTS, ...(c.exists() ? c.data() : {}) };
  welcomeItems = w.exists() && Array.isArray(w.data().items)
    ? w.data().items.map((x) => typeof x === "string" ? { text: x, image: "" } : { text: x.text || "", image: x.image || "" })
    : WELCOME_DEFAULTS.map((x) => ({ ...x }));
  supportMsgs = m.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (toDate(b.ts)?.getTime() || 0) - (toDate(a.ts)?.getTime() || 0));
  supportLoaded = true;
}

async function renderSupport() {
  const body = $("supportBody");
  if (!supportLoaded) {
    if (supportLoading) return;
    supportLoading = true;
    body.replaceChildren(h("p", { class: "ad-muted" }, "Loading…"));
    try { await loadSupport(); }
    catch (e) {
      body.replaceChildren(h("p", { class: "ad-err" }, friendlyError(e)), h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { supportLoading = false; renderSupport(); } }, "Try again"));
      return;
    } finally { supportLoading = false; }
    if (current !== "support") return;
  }
  $("scrSupport").querySelector(".ad-h1").textContent = { home: "Support chat", profile: "Edit support profile", welcome: "Edit welcome messages", picker: "Choose users" }[supportView] || "Support chat";
  $("scrSupport").querySelector(".ad-muted").hidden = supportView !== "home";
  const view = supportView === "profile" ? profileView : supportView === "welcome" ? welcomeView : supportView === "picker" ? pickerView : homeView;
  body.replaceChildren(...[supportView !== "home" ? backBar() : null, ...view()].filter(Boolean));
}

const field = (label, el) => h("div", null, h("label", { class: "ad-label" }, label), el);
const backBar = () => h("div", { class: "ad-backbar" }, h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { location.hash = "#/support"; } }, "← Back to Support chat"));
const imgSrc = (v, fallback) => (v === "default" ? BANNER : v) || fallback;

function tickSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", "18"); s.setAttribute("height", "18"); s.setAttribute("class", "ad-tick"); s.setAttribute("aria-label", "Verified");
  const a = document.createElementNS(ns, "path");
  a.setAttribute("d", "M23 12l-2.44-2.79.34-3.69-3.61-.82-1.89-3.2L12 2.96 8.6 1.5 6.71 4.69 3.1 5.5l.34 3.7L1 12l2.44 2.79-.34 3.7 3.61.82L8.6 22.5l3.4-1.47 3.4 1.46 1.89-3.19 3.61-.82-.34-3.69z");
  a.setAttribute("fill", "#1D9BF0");
  const b = document.createElementNS(ns, "path");
  b.setAttribute("d", "M10.09 16.72l-3.8-3.81 1.48-1.48 2.32 2.33 5.85-5.87 1.48 1.48z");
  b.setAttribute("fill", "#fff");
  s.append(a, b);
  return s;
}

// ---- pictures from the gallery: shrunk in the browser, uploaded to ImgBB, and only the link is saved in Firestore
// same 10 ImgBB keys as the Android app (AppConfig.java); each is tried in turn when one fails or hits its limit
const IMGBB_KEYS = [
  "742851e212792d6bfc672313108289c0",
  "bf18416a217228e4e067a94faa6c10a8",
  "d75c4ca4974dc5b81fd0e1739da86b52",
  "36645f7ee1bc25d4b4e76c05cfef33d4",
  "89a6970a7e668212364be3a74c198aba",
  "721373c358c1f1d72259d8d8523b677a",
  "207a855fc5ff274c3c2380cfad628b4b",
  "736e4e92f0e1d37c2ddf9d68962b02c7",
  "0c4ee72d5170a06cde2bb96ebba382e1",
  "9fa796204c10145c452d16e329d708ff"
];
let lastGoodKey = 0;
async function hostImage(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  let lastErr = "";
  for (let n = 0; n < IMGBB_KEYS.length; n++) {
    const idx = (lastGoodKey + n) % IMGBB_KEYS.length;
    const body = new FormData();
    body.append("image", b64);
    try {
      const res = await fetch("https://api.imgbb.com/1/upload?key=" + IMGBB_KEYS[idx], { method: "POST", body });
      const out = await res.json().catch(() => null);
      if (res.ok && out && out.data && (out.data.display_url || out.data.url)) { lastGoodKey = idx; return out.data.display_url || out.data.url; }
      lastErr = "HTTP " + res.status; // quota / bad key: try the next one
    } catch (e) { lastErr = "network"; }
  }
  toast("Image upload failed (" + lastErr + "). All ImgBB keys were tried.", true);
  return null;
}
/** Choose from gallery, shrink, upload to ImgBB. Resolves with the https link or null. */
async function pickHosted(max, square) {
  const d = await pickImage(max, square, 2500000);
  if (!d) return null;
  toast("Uploading image\u2026");
  const url = await hostImage(d);
  if (url) toast("Image uploaded");
  return url;
}
function compressImage(img, max, square, limit) {
  let sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
  if (square) { const s = Math.min(sw, sh); sx = (sw - s) / 2; sy = (sh - s) / 2; sw = s; sh = s; }
  let scale = Math.min(1, max / Math.max(sw, sh));
  for (let attempt = 0; attempt < 6; attempt++) {
    const cw = Math.max(1, Math.round(sw * scale)), ch = Math.max(1, Math.round(sh * scale));
    const cv = document.createElement("canvas");
    cv.width = cw; cv.height = ch;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cw, ch);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, cw, ch);
    for (const q of [0.85, 0.72, 0.6]) { const d = cv.toDataURL("image/jpeg", q); if (d.length <= limit) return d; }
    scale *= 0.8;
  }
  throw new Error("too big");
}
function pickImage(max, square, limit) {
  return new Promise((resolve) => {
    const inp = h("input", { type: "file", accept: "image/*", style: "display:none" });
    inp.addEventListener("change", () => {
      const f = inp.files && inp.files[0];
      inp.remove();
      if (!f) { resolve(null); return; }
      if (!/^image\//.test(f.type)) { toast("Choose an image file", true); resolve(null); return; }
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); try { resolve(compressImage(img, max, square, limit)); } catch (e) { toast("This image is too large", true); resolve(null); } };
      img.onerror = () => { URL.revokeObjectURL(url); toast("Could not read this image", true); resolve(null); };
      img.src = url;
    });
    document.body.append(inp);
    inp.click();
  });
}

// ---- home
function homeView() {
  const c = supportCfg;
  const prevName = h("b", null, c.name, c.verified ? tickSvg() : null);
  const account = h("article", { class: "ad-card ad-pad ad-sup" },
    h("h2", { class: "ad-h2" }, "Support account"),
    h("div", { class: "ad-prev" }, h("img", { class: "ad-prev-av", alt: "", src: imgSrc(c.photoUrl, LOGO), onerror: (e) => { e.target.src = LOGO; } }),
      h("div", { class: "ad-prev-t" }, h("div", { class: "ad-prev-n" }, prevName), h("span", { class: "ad-muted ad-small" }, "@" + c.username + " · " + (c.verified ? "blue tick equipped" : "no blue tick")))),
    c.bio ? h("p", { class: "ad-muted ad-small", style: "margin:0 0 12px" }, c.bio) : null,
    h("div", { class: "ad-actions" },
      h("a", { class: "ad-btn ad-btn-brand", href: "#/support/profile" }, "Edit support profile"),
      h("a", { class: "ad-btn ad-btn-line", href: "#/support/welcome" }, "Edit welcome messages (" + welcomeItems.length + ")")));
  return [account, sendCard(), historyCard()];
}

function sendCard() {
  const text = h("textarea", { maxlength: "1500", placeholder: "Write the message users will receive from ZishuChat Support…", rows: "5" });
  text.value = draft.text;
  text.addEventListener("input", () => { draft.text = text.value; });
  const imgBox = h("div", { class: "ad-imgbox" });
  function drawImg() {
    imgBox.replaceChildren(draft.image
      ? h("div", { class: "ad-attach" }, h("img", { src: draft.image, alt: "" }), h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { draft.image = ""; drawImg(); } }, "Remove image"))
      : h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: async () => { const d = await pickHosted(1280, false); if (d) { draft.image = d; drawImg(); } } }, "Attach image from gallery"));
  }
  drawImg();
  const aud = h("select", null, h("option", { value: "all" }, "All users"), h("option", { value: "some" }, "Selected users"));
  aud.value = draft.aud;
  const pickRow = h("div", { class: "ad-pickrow" });
  function drawPickRow() {
    pickRow.hidden = draft.aud !== "some";
    const names = [...draft.picked].map((id) => nameOf(users.get(id))).slice(0, 4);
    pickRow.replaceChildren(
      h("div", { class: "ad-pickinfo" }, h("b", null, draft.picked.size ? draft.picked.size + " user" + (draft.picked.size === 1 ? "" : "s") + " selected" : "No users selected"),
        draft.picked.size ? h("span", { class: "ad-muted ad-small" }, names.join(", ") + (draft.picked.size > 4 ? " +" + (draft.picked.size - 4) + " more" : "")) : null),
      h("a", { class: "ad-btn ad-btn-line", href: "#/support/picker" }, draft.picked.size ? "Change" : "Choose users"));
    send.textContent = draft.aud === "all" ? "Send to all users" : "Send to " + draft.picked.size + " user" + (draft.picked.size === 1 ? "" : "s");
  }
  const send = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, "Send");
  aud.addEventListener("change", () => { draft.aud = aud.value; drawPickRow(); });
  send.addEventListener("click", async () => {
    const t = draft.text.trim();
    if (!t && !draft.image) { toast("Write a message or attach an image", true); return; }
    const some = draft.aud === "some";
    if (some && draft.picked.size === 0) { toast("Choose at least one user", true); return; }
    if (some && draft.picked.size > 500) { toast("Choose at most 500 users at a time", true); return; }
    if (!confirm(some ? "Send this message to " + draft.picked.size + " selected user(s)?" : "Send this message to ALL users (" + users.size + " accounts)?")) return;
    send.disabled = true;
    try {
      const ref = doc(collection(db, "support_msgs"));
      const data = { text: t, audience: draft.aud, ts: serverTimestamp(), by: me.uid, byEmail: me.email || "" };
      if (draft.image) data.image = draft.image;
      if (some) data.uids = [...draft.picked];
      await setDoc(ref, data);
      supportMsgs.unshift({ id: ref.id, ...data, ts: new Date() });
      draft.text = ""; draft.image = ""; draft.picked = new Set();
      toast("Message sent");
      renderSupport();
    } catch (e) { toast(friendlyError(e), true); send.disabled = false; }
  });
  drawPickRow();
  return h("article", { class: "ad-card ad-pad ad-sup" }, h("h2", { class: "ad-h2" }, "Send a message"),
    h("p", { class: "ad-muted ad-small" }, "It appears in the support chat of the chosen users. Users cannot reply, delete or block it."),
    h("div", { class: "ad-form" }, field("Message", text), field("Image (optional)", imgBox), field("Send to", aud), pickRow, h("div", { class: "ad-actions" }, send)));
}

function historyCard() {
  const rows = supportMsgs.map((m) => {
    const body = h("div", { class: "ad-sup-text" });
    const drawBody = () => body.replaceChildren(m.image ? h("img", { class: "ad-sup-img", src: imgSrc(m.image), alt: "" }) : null, m.text || null);
    drawBody();
    const who = m.audience === "all" ? "All users" : (Array.isArray(m.uids) ? m.uids.length : 0) + " selected user(s)";
    const edit = h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button" }, "Edit text");
    const del = h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button" }, "Delete");
    const row = h("div", { class: "ad-sup-row" }, body, h("div", { class: "ad-muted ad-small" }, who + " · " + fmt(toDate(m.ts))), h("div", { class: "ad-actions" }, edit, del));
    edit.addEventListener("click", () => {
      const ta = h("textarea", { maxlength: "1500", rows: "4" }); ta.value = m.text || "";
      const ok = h("button", { class: "ad-btn ad-btn-brand ad-sm", type: "button" }, "Save");
      const no = h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button" }, "Cancel");
      body.replaceChildren(ta, h("div", { class: "ad-actions", style: "margin-top:8px" }, ok, no));
      no.addEventListener("click", drawBody);
      ok.addEventListener("click", async () => {
        const t = ta.value.trim();
        if (!t && !m.image) return;
        ok.disabled = true;
        try { await updateDoc(doc(db, "support_msgs", m.id), { text: t }); m.text = t; drawBody(); toast("Message updated"); }
        catch (e) { toast(friendlyError(e), true); ok.disabled = false; }
      });
    });
    del.addEventListener("click", async () => {
      if (!confirm("Delete this message for everyone who received it?")) return;
      try { await deleteDoc(doc(db, "support_msgs", m.id)); supportMsgs = supportMsgs.filter((x) => x.id !== m.id); row.remove(); toast("Message deleted"); }
      catch (e) { toast(friendlyError(e), true); }
    });
    return row;
  });
  return h("article", { class: "ad-card ad-pad ad-sup" }, h("h2", { class: "ad-h2" }, "Sent messages"),
    rows.length ? h("div", null, rows) : h("p", { class: "ad-muted" }, "Nothing sent yet."));
}

// ---- edit support profile
function profileView() {
  const c = supportCfg;
  let photo = c.photoUrl || "";
  const name = h("input", { type: "text", maxlength: "40", value: c.name });
  const user = h("input", { type: "text", maxlength: "30", value: c.username, autocapitalize: "off", autocomplete: "off" });
  const bio = h("textarea", { maxlength: "300", rows: "3" }); bio.value = c.bio || "";
  const prevName = h("b", null);
  const prevSub = h("span", { class: "ad-muted ad-small" });
  const prevImg = h("img", { class: "ad-prev-av", alt: "", src: LOGO });
  const tickBtn = h("button", { class: "ad-btn ad-btn-line", type: "button" });
  const save = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, "Save profile");
  const logoBtns = h("div", { class: "ad-actions" });
  const cleanUser = () => user.value.trim().replace(/^@+/, "").replace(/\s+/g, "").toLowerCase();
  function preview() {
    prevName.replaceChildren(name.value.trim() || SUPPORT_DEFAULTS.name, c.verified ? tickSvg() : "");
    prevSub.textContent = "@" + (cleanUser() || SUPPORT_DEFAULTS.username) + " · official account";
    prevImg.src = photo || LOGO;
    tickBtn.textContent = c.verified ? "Blue tick: equipped — tap to unequip" : "Blue tick: not equipped — tap to equip";
    logoBtns.replaceChildren(
      h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: async () => { const d = await pickHosted(400, true); if (d) { photo = d; preview(); } } }, "Choose logo from gallery"),
      photo ? h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { photo = ""; preview(); } }, "Use default logo") : null);
  }
  [name, user].forEach((el) => el.addEventListener("input", preview));
  prevImg.addEventListener("error", () => { prevImg.src = LOGO; });
  tickBtn.addEventListener("click", async () => {
    tickBtn.disabled = true;
    try {
      const v = !c.verified;
      await setDoc(doc(db, "config", "support"), { verified: v, updatedAt: serverTimestamp(), byEmail: me.email || "" }, { merge: true });
      c.verified = v; preview();
      toast(v ? "Blue tick equipped" : "Blue tick removed");
    } catch (e) { toast(friendlyError(e), true); }
    tickBtn.disabled = false;
  });
  save.addEventListener("click", async () => {
    const un = cleanUser();
    if (!name.value.trim()) { toast("Enter a name", true); return; }
    if (!/^[a-z0-9_.]{3,30}$/.test(un)) { toast("Username: 3–30 letters, numbers, _ or .", true); return; }
    save.disabled = true;
    try {
      const data = { name: name.value.trim(), username: un, bio: bio.value.trim(), photoUrl: photo, verified: !!c.verified, updatedAt: serverTimestamp(), byEmail: me.email || "" };
      await setDoc(doc(db, "config", "support"), data, { merge: true });
      Object.assign(c, data); user.value = un; preview();
      toast("Support profile saved. Users see it within seconds.");
    } catch (e) { toast(friendlyError(e), true); }
    save.disabled = false;
  });
  preview();
  return [h("article", { class: "ad-card ad-pad ad-sup" },
    h("p", { class: "ad-muted ad-small" }, "This is what users see in their chat list and on the profile of the support chat."),
    h("div", { class: "ad-prev" }, prevImg, h("div", { class: "ad-prev-t" }, h("div", { class: "ad-prev-n" }, prevName), prevSub)),
    h("div", { class: "ad-form" }, field("Logo", logoBtns), field("Name", name), field("Username", user), field("Bio", bio), h("div", { class: "ad-actions" }, tickBtn, save)))];
}

// ---- edit welcome messages
function welcomeView() {
  const box = h("div", { class: "ad-form" });
  const save = h("button", { class: "ad-btn ad-btn-brand", type: "button" }, "Save welcome messages");
  const add = h("button", { class: "ad-btn ad-btn-line", type: "button" }, "+ Add message");
  const reset = h("button", { class: "ad-btn ad-btn-line", type: "button" }, "Restore defaults");
  function draw() {
    box.replaceChildren(...welcomeItems.map((it, i) => {
      const ta = h("textarea", { maxlength: "1500", rows: "8" }); ta.value = it.text;
      ta.addEventListener("input", () => { it.text = ta.value; });
      const pic = h("div", { class: "ad-imgbox" });
      const drawPic = () => pic.replaceChildren(
        it.image ? h("div", { class: "ad-attach" }, h("img", { src: imgSrc(it.image), alt: "" })) : h("p", { class: "ad-muted ad-small", style: "margin:0" }, "No image"),
        h("div", { class: "ad-actions", style: "margin-top:8px" },
          h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: async () => { const d = await pickHosted(1280, false); if (d) { it.image = d; drawPic(); } } }, it.image ? "Change image" : "Choose image"),
          h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { it.image = "default"; drawPic(); } }, "Use ZishuChat banner"),
          it.image ? h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { it.image = ""; drawPic(); } }, "Remove image") : null));
      drawPic();
      return h("div", { class: "ad-wel" }, h("label", { class: "ad-label" }, "Message " + (i + 1)), pic, ta,
        h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { welcomeItems.splice(i, 1); draw(); } }, "Remove this message"));
    }));
  }
  add.addEventListener("click", () => { welcomeItems.push({ text: "", image: "" }); draw(); });
  reset.addEventListener("click", () => { if (confirm("Replace the current welcome messages with the defaults?")) { welcomeItems = WELCOME_DEFAULTS.map((x) => ({ ...x })); draw(); } });
  save.addEventListener("click", async () => {
    const items = welcomeItems.map((x) => ({ text: x.text.trim(), image: x.image || "" })).filter((x) => x.text || x.image);
    save.disabled = true;
    try {
      await setDoc(doc(db, "config", "welcome"), { items, updatedAt: serverTimestamp(), byEmail: me.email || "" });
      welcomeItems = items; draw();
      toast("Welcome messages saved");
    } catch (e) { toast(friendlyError(e), true); }
    save.disabled = false;
  });
  draw();
  return [h("article", { class: "ad-card ad-pad ad-sup" },
    h("p", { class: "ad-muted ad-small" }, "Every new account receives these automatically, in this order. Each message can carry an image. Editing them changes them for everyone."),
    box, h("div", { class: "ad-actions", style: "margin-top:12px" }, add, reset, save))];
}

// ---- user picker
function pickerView() {
  const all = [...users.values()].sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const search = h("input", { type: "search", class: "ad-search", placeholder: "Search name, @username, email or phone", autocomplete: "off", value: draft.search });
  const chips = h("div", { class: "ad-chips", role: "tablist" });
  const list = h("div", { class: "ad-list ad-pickerlist" });
  const more = h("div", { class: "ad-center-t" });
  const bar = h("div", { class: "ad-pickbar" });
  const match = (u) => {
    if (draft.filter === "selected" && !draft.picked.has(u.uid)) return false;
    if (draft.filter === "online" && !u.online) return false;
    if (draft.filter === "new" && !isNew(u, 7 * DAY)) return false;
    const q = draft.search.trim().toLowerCase().replace(/^@/, "");
    if (!q) return true;
    const a = u.account || {};
    return [u.name, u.username, a.email, a.phone, u.uid].filter(Boolean).join(" ").toLowerCase().includes(q);
  };
  function row(u) {
    const on = draft.picked.has(u.uid);
    const a = u.account || {};
    return h("button", { class: "ad-row ad-pickrow2" + (on ? " on" : ""), type: "button", role: "checkbox", "aria-checked": String(on), onclick: () => { if (on) draft.picked.delete(u.uid); else draft.picked.add(u.uid); draw(); } },
      h("span", { class: "ad-check" + (on ? " on" : "") }, on ? "✓" : ""),
      avatar(u),
      h("div", { class: "ad-who" }, h("b", null, nameOf(u)), h("span", null, (u.username ? "@" + u.username : "") + (a.email ? " · " + a.email : ""))),
      u.online ? h("small", { class: "ad-side" }, h("i", { class: "ad-dot" }), "Online") : null);
  }
  function draw() {
    const defs = [["all", "All (" + all.length + ")"], ["selected", "Selected (" + draft.picked.size + ")"], ["online", "Online"], ["new", "New (7 days)"]];
    chips.replaceChildren(...defs.map(([k, label]) => h("button", { class: "ad-chip", role: "tab", type: "button", "aria-selected": String(draft.filter === k), onclick: () => { draft.filter = k; draft.limit = 60; draw(); } }, label)));
    const rows = all.filter(match);
    list.replaceChildren(...(rows.length ? rows.slice(0, draft.limit).map(row) : [h("p", { class: "ad-muted ad-center-t" }, "No users match.")]));
    more.replaceChildren(rows.length > draft.limit ? h("button", { class: "ad-btn ad-btn-line", type: "button", onclick: () => { draft.limit += 60; draw(); } }, "Show more (" + (rows.length - draft.limit) + " left)") : "");
    bar.replaceChildren(
      h("div", { class: "ad-pickbar-l" }, h("b", null, draft.picked.size + " selected"),
        h("span", { class: "ad-muted ad-small" }, rows.length + " shown")),
      h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { rows.forEach((u) => draft.picked.add(u.uid)); draw(); } }, "Select shown"),
      h("button", { class: "ad-btn ad-btn-line ad-sm", type: "button", onclick: () => { draft.picked.clear(); draw(); } }, "Clear"),
      h("button", { class: "ad-btn ad-btn-brand", type: "button", onclick: () => { draft.aud = "some"; location.hash = "#/support"; } }, "Done"));
  }
  search.addEventListener("input", () => { draft.search = search.value; draft.limit = 60; draw(); });
  draw();
  return [h("article", { class: "ad-card ad-pad ad-sup ad-picker" }, search, chips, list, more), bar];
}
