import crypto from "crypto";
import { promisify } from "util";
import pg from "pg";
const { Pool } = pg;
const scrypt = promisify(crypto.scrypt);
const production = process.env.NODE_ENV === "production";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
export const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10000 });
pool.on("error", e => console.error("PostgreSQL pool error:", e.message));
export async function initializeDatabase() {
  await pool.query("CREATE TABLE IF NOT EXISTS orion_users (id BIGSERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE TABLE IF NOT EXISTS orion_sessions (token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES orion_users(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS orion_sessions_expiry_idx ON orion_sessions(expires_at)");
  await pool.query("CREATE TABLE IF NOT EXISTS orion_memories (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES orion_users(id) ON DELETE CASCADE, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS orion_memories_user_idx ON orion_memories(user_id, id DESC)");
  await pool.query("CREATE TABLE IF NOT EXISTS orion_tasks (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES orion_users(id) ON DELETE CASCADE, text TEXT NOT NULL, due TEXT NOT NULL DEFAULT '', done BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
  await pool.query("CREATE INDEX IF NOT EXISTS orion_tasks_user_idx ON orion_tasks(user_id, id DESC)");
}
function parseCookie(req) {
  const raw = req.headers.cookie || "";
  for (const item of raw.split(";")) { const i = item.indexOf("="); if (i > 0 && item.slice(0, i).trim() === "orion_session") return decodeURIComponent(item.slice(i + 1).trim()); }
  return "";
}
const tokenHash = token => crypto.createHash("sha256").update(token).digest("hex");
function setCookie(res, token, maxAge) { res.setHeader("Set-Cookie", "orion_session=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + maxAge + (production ? "; Secure" : "")); }
function clearCookie(res) { setCookie(res, "", 0); }
const rate = new Map();
export function authRateLimit(req, res, next) {
  const key = req.ip || "unknown", now = Date.now(), item = rate.get(key) || { count: 0, start: now };
  if (now - item.start > 900000) { item.count = 0; item.start = now; }
  item.count++; rate.set(key, item);
  if (item.count > 15) return res.status(429).json({ error: "Too many attempts. Wait 15 minutes and try again." });
  next();
}
async function passwordHash(password, salt) { return (await scrypt(password, salt, 64)).toString("hex"); }
export async function authStatus(req, res) {
  try {
    const token = parseCookie(req); if (!token) return res.json({ required: true, authenticated: false });
    const q = await pool.query("SELECT u.email FROM orion_sessions s JOIN orion_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()", [tokenHash(token)]);
    if (!q.rowCount) { clearCookie(res); return res.json({ required: true, authenticated: false }); }
    res.json({ required: true, authenticated: true, user: { email: q.rows[0].email } });
  } catch (e) { console.error("Auth status:", e.message); res.status(503).json({ error: "Account service unavailable." }); }
}
async function startSession(userId, res) {
  const token = crypto.randomBytes(32).toString("base64url");
  await pool.query("INSERT INTO orion_sessions(token_hash,user_id,expires_at) VALUES($1,$2,NOW()+INTERVAL '7 days')", [tokenHash(token), userId]);
  setCookie(res, token, 604800);
}
export async function register(req, res) {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase(), password = String(req.body?.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address." });
    if (password.length < 10) return res.status(400).json({ error: "Password must be at least 10 characters." });
    if (password.length > 200) return res.status(400).json({ error: "Password is too long." });
    const salt = crypto.randomBytes(16).toString("hex"), digest = await passwordHash(password, salt);
    const q = await pool.query("INSERT INTO orion_users(email,password_hash,password_salt) VALUES($1,$2,$3) RETURNING id,email", [email, digest, salt]);
    await startSession(q.rows[0].id, res); res.status(201).json({ ok: true, authenticated: true, user: { email: q.rows[0].email } });
  } catch (e) { if (e.code === "23505") return res.status(409).json({ error: "That email already has an account. Please sign in." }); console.error("Registration:", e.message); res.status(500).json({ error: "Could not create account." }); }
}
export async function login(req, res) {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase(), password = String(req.body?.password || "");
    const q = await pool.query("SELECT id,email,password_hash,password_salt FROM orion_users WHERE email=$1", [email]);
    if (!q.rowCount) return res.status(401).json({ error: "Email or password is incorrect." });
    const user = q.rows[0], digest = await passwordHash(password, user.password_salt), a = Buffer.from(digest, "hex"), b = Buffer.from(user.password_hash, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: "Email or password is incorrect." });
    await startSession(user.id, res); res.json({ ok: true, authenticated: true, user: { email: user.email } });
  } catch (e) { console.error("Login:", e.message); res.status(500).json({ error: "Could not sign in." }); }
}
export async function logout(req, res) {
  try { const token = parseCookie(req); if (token) await pool.query("DELETE FROM orion_sessions WHERE token_hash=$1", [tokenHash(token)]); clearCookie(res); res.json({ ok: true }); }
  catch (e) { console.error("Logout:", e.message); clearCookie(res); res.status(500).json({ error: "Could not sign out." }); }
}
export async function requireAuth(req, res, next) {
  try {
    const token = parseCookie(req); if (!token) return res.status(401).json({ error: "Please sign in to ORION." });
    const q = await pool.query("SELECT u.id,u.email FROM orion_sessions s JOIN orion_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>NOW()", [tokenHash(token)]);
    if (!q.rowCount) { clearCookie(res); return res.status(401).json({ error: "Your session expired. Please sign in again." }); }
    req.user = q.rows[0]; next();
  } catch (e) { console.error("Authentication:", e.message); res.status(503).json({ error: "Account service unavailable." }); }
}
