import "dotenv/config";
import express from "express";
import OpenAI from "openai";
import multer from "multer";
import fs from "fs";
import path from "path";
import pdfParse from "pdf-parse";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);
const model = process.env.OPENAI_MODEL || "gpt-5.6-luna";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const dataDir = process.env.ORION_DATA_DIR || path.join(__dirname, "data");
const memoryFile = path.join(dataDir, "memory.json");
const taskFile = path.join(dataDir, "tasks.json");
const accessCode = String(process.env.ORION_ACCESS_CODE || "");
const isProduction = process.env.NODE_ENV === "production";
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

fs.mkdirSync(dataDir, { recursive: true });
for (const [file, initial] of [[memoryFile, []], [taskFile, []]]) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(initial, null, 2));
}

app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
  if (isProduction) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});
app.use(express.json({ limit: "4mb" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: isProduction ? "1h" : 0 }));

const readJSON = (f, d = []) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const writeJSON = (f, x) => fs.writeFileSync(f, JSON.stringify(x, null, 2));
const readMemory = () => readJSON(memoryFile, []);
const readTasks = () => readJSON(taskFile, []);
const writeMemory = x => writeJSON(memoryFile, x.slice(-100));
const writeTasks = x => writeJSON(taskFile, x);

function parseCookies(req) {
  const raw = req.headers.cookie || "";
  return Object.fromEntries(raw.split(";").filter(Boolean).map(part => {
    const i = part.indexOf("=");
    return [decodeURIComponent(part.slice(0, i).trim()), decodeURIComponent(part.slice(i + 1).trim())];
  }));
}
function authToken() {
  return crypto.createHash("sha256").update(accessCode).digest("hex");
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function requireAuth(req, res, next) {
  if (!accessCode) return next();
  const token = parseCookies(req).orion_session || "";
  if (safeEqual(token, authToken())) return next();
  return res.status(401).json({ error: "ORION is locked. Sign in with the access code." });
}

app.get("/api/health", (_q, res) => res.json({ ok: true, app: "ORION", version: "3.2", authRequired: Boolean(accessCode) }));
app.get("/api/auth/status", (req, res) => {
  if (!accessCode) return res.json({ required: false, authenticated: true });
  const authenticated = safeEqual(parseCookies(req).orion_session || "", authToken());
  res.json({ required: true, authenticated });
});
app.post("/api/auth/login", (req, res) => {
  if (!accessCode) return res.json({ ok: true, authenticated: true });
  if (!safeEqual(String(req.body?.code || ""), accessCode)) return res.status(401).json({ error: "Incorrect access code." });
  res.cookie?.("orion_session", authToken());
  res.setHeader("Set-Cookie", `orion_session=${authToken()}; HttpOnly; Path=/; SameSite=Lax${isProduction ? "; Secure" : ""}; Max-Age=604800`);
  res.json({ ok: true, authenticated: true });
});
app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "orion_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});

app.use("/api", (req, res, next) => {
  if (["/health", "/auth/status", "/auth/login", "/auth/logout"].includes(req.path)) return next();
  return requireAuth(req, res, next);
});

app.get("/api/memory", (_q, res) => res.json(readMemory()));
app.post("/api/memory", (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Memory text required" });
  const a = readMemory(), m = { id: Date.now(), text, createdAt: new Date().toISOString() };
  a.push(m); writeMemory(a); res.json({ ok: true, memory: m });
});
app.delete("/api/memory/:id", (req, res) => { writeMemory(readMemory().filter(x => x.id !== Number(req.params.id))); res.json({ ok: true }); });

app.get("/api/tasks", (_q, res) => res.json(readTasks()));
app.post("/api/tasks", (req, res) => {
  const text = String(req.body?.text || "").trim(), due = String(req.body?.due || "").trim();
  if (!text) return res.status(400).json({ error: "Task text required" });
  const a = readTasks(), t = { id: Date.now(), text, due, done: false, createdAt: new Date().toISOString() };
  a.push(t); writeTasks(a); res.json({ ok: true, task: t });
});
app.patch("/api/tasks/:id", (req, res) => {
  const a = readTasks(), t = a.find(x => x.id === Number(req.params.id));
  if (!t) return res.status(404).json({ error: "Task not found" });
  if (typeof req.body?.done === "boolean") t.done = req.body.done;
  if (typeof req.body?.text === "string") t.text = req.body.text;
  writeTasks(a); res.json({ ok: true, task: t });
});
app.delete("/api/tasks/:id", (req, res) => { writeTasks(readTasks().filter(x => x.id !== Number(req.params.id))); res.json({ ok: true }); });

app.post("/api/file", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Choose a file first." });
    const ext = path.extname(req.file.originalname).toLowerCase();
    const allowed = [".pdf", ".txt", ".md", ".json", ".csv"];
    if (!allowed.includes(ext)) return res.status(400).json({ error: "Supported files: PDF, TXT, MD, JSON and CSV." });
    let text = "";
    if (ext === ".pdf" || req.file.mimetype === "application/pdf") {
      const p = await pdfParse(req.file.buffer); text = p.text || "";
    } else text = req.file.buffer.toString("utf8");
    res.json({ name: req.file.originalname, text: text.slice(0, 180000), type: ext });
  } catch (e) { console.error(e); res.status(500).json({ error: "Could not read this file." }); }
});

app.post("/api/search", async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: "OPENAI_API_KEY is missing." });
    const query = String(req.body?.query || "").trim();
    if (!query) return res.status(400).json({ error: "Enter a search query." });
    const r = await client.responses.create({
      model,
      instructions: `You are ORION's web research engine. Research the user's query using web search. Return a concise, useful answer based on current web results. Do not discuss the constellation unless the user is asking about astronomy. If the query says ORION, prefer interpreting it as the ORION AI assistant/app when context indicates that. At the end, provide a short Sources list with the most relevant URLs/titles available from your web research. Never invent sources.`,
      input: query,
      tools: [{ type: "web_search" }]
    });
    res.json({ query, text: r.output_text || "No result.", output: r.output || [] });
  } catch (e) { console.error(e); res.status(500).json({ error: e?.message || "Web search failed." }); }
});

function tools() {
  return [
    { type: "function", name: "create_task", description: "Create a local task/reminder.", parameters: { type: "object", properties: { text: { type: "string" }, due: { type: "string" } }, required: ["text"] } },
    { type: "function", name: "list_tasks", description: "List active local tasks.", parameters: { type: "object", properties: {} } },
    { type: "function", name: "complete_task", description: "Complete a local task by numeric id.", parameters: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] } }
  ];
}
function runTool(name, args) {
  const all = readTasks();
  if (name === "create_task") {
    const item = { id: Date.now(), text: String(args?.text || "").trim(), due: String(args?.due || "").trim(), done: false, createdAt: new Date().toISOString() };
    if (!item.text) return { ok: false, error: "Task text is required." }; all.push(item); writeTasks(all); return { ok: true, task: item };
  }
  if (name === "list_tasks") return { ok: true, tasks: all.filter(x => !x.done) };
  if (name === "complete_task") {
    const t = all.find(x => x.id === Number(args?.id)); if (!t) return { ok: false, error: "Task not found." }; t.done = true; writeTasks(all); return { ok: true, task: t };
  }
  return { ok: false, error: "Unknown tool." };
}

app.post("/api/chat", async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: "OPENAI_API_KEY is missing." });
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const useWeb = Boolean(req.body?.useWeb), useAgent = Boolean(req.body?.useAgent);
    const memory = readMemory(), tasks = readTasks().filter(t => !t.done).slice(-20);
    const fileContext = String(req.body?.fileContext || "").slice(0, 180000);
    const instructions = `You are ORION, the user's personal AI assistant. Be direct and helpful. You may research the web, analyze files, remember details, and manage local tasks. Never claim an external action happened unless a connected tool performed it. When the user asks to search, use web search and answer from the results. SAVED MEMORY:\n${memory.length ? memory.map(m => "- " + m.text).join("\n") : "None."}\nACTIVE TASKS:\n${tasks.length ? tasks.map(t => `- ${t.id}: ${t.text}${t.due ? ` (due ${t.due})` : ""}`).join("\n") : "None."}\n${fileContext ? `CURRENT FILE ${req.body?.fileName || ""}:\n${fileContext}` : ""}`;
    const input = messages.slice(-24).map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 16000) }));
    const activeTools = [...(useWeb ? [{ type: "web_search" }] : []), ...(useAgent ? tools() : [])];
    let r = await client.responses.create({ model, instructions, input, ...(activeTools.length ? { tools: activeTools } : {}) });
    if (useAgent) {
      const calls = (r.output || []).filter(x => x.type === "function_call");
      if (calls.length) {
        const outs = calls.map(c => { let a = {}; try { a = JSON.parse(c.arguments || "{}"); } catch {} return { type: "function_call_output", call_id: c.call_id, output: JSON.stringify(runTool(c.name, a)) }; });
        r = await client.responses.create({ model, instructions, input: [...input, ...(r.output || []), ...outs], tools: [...(useWeb ? [{ type: "web_search" }] : []), ...tools()] });
      }
    }
    res.json({ text: r.output_text || "I couldn't produce a response." });
  } catch (e) { console.error(e); res.status(500).json({ error: e?.message || "AI request failed." }); }
});

app.get("/{*splat}", (_q, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(port, "0.0.0.0", () => console.log(`ORION running on port ${port}`));
