import "dotenv/config";
import express from "express";
import OpenAI from "openai";
import multer from "multer";
import path from "path";
import pdfParse from "pdf-parse";
import { pool, initializeDatabase, authStatus, register, login, logout, requireAuth, authRateLimit } from "./auth.js";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);
const model = process.env.OPENAI_MODEL || "gpt-5.6-luna";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY || "not-configured" });
const geminiModel = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const geminiClient = new OpenAI({ apiKey: process.env.GEMINI_API_KEY || "not-configured", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/" });
const isProduction = process.env.NODE_ENV === "production";
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });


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
await initializeDatabase();

app.get("/api/health", (_q, res) => res.json({ ok: true, app: "ORION", version: "4.0", database: "connected" }));
app.get("/api/auth/status", authStatus);
app.post("/api/auth/register", authRateLimit, register);
app.post("/api/auth/login", authRateLimit, login);
app.post("/api/auth/logout", logout);
app.use("/api", (req, res, next) => {
  if (["/health", "/auth/status", "/auth/register", "/auth/login", "/auth/logout"].includes(req.path)) return next();
  return requireAuth(req, res, next);
});
app.get("/api/account", (req, res) => res.json({ email: req.user.email }));

app.get("/api/memory", async (req, res) => {
  const q = await pool.query("SELECT id,text,created_at FROM orion_memories WHERE user_id=$1 ORDER BY id DESC LIMIT 100", [req.user.id]);
  res.json(q.rows.reverse());
});
app.post("/api/memory", async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) return res.status(400).json({ error: "Memory text required" });
  const q = await pool.query("INSERT INTO orion_memories(user_id,text) VALUES($1,$2) RETURNING id,text,created_at", [req.user.id, text]);
  res.json({ ok: true, memory: q.rows[0] });
});
app.delete("/api/memory/:id", async (req, res) => {
  await pool.query("DELETE FROM orion_memories WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  res.json({ ok: true });
});

app.get("/api/tasks", async (req, res) => {
  const q = await pool.query("SELECT id,text,due,done,created_at FROM orion_tasks WHERE user_id=$1 ORDER BY id", [req.user.id]);
  res.json(q.rows);
});
app.post("/api/tasks", async (req, res) => {
  const text = String(req.body?.text || "").trim(), due = String(req.body?.due || "").trim();
  if (!text) return res.status(400).json({ error: "Task text required" });
  const q = await pool.query("INSERT INTO orion_tasks(user_id,text,due) VALUES($1,$2,$3) RETURNING id,text,due,done,created_at", [req.user.id, text, due]);
  res.json({ ok: true, task: q.rows[0] });
});
app.patch("/api/tasks/:id", async (req, res) => {
  const q = await pool.query("UPDATE orion_tasks SET done=COALESCE($1,done),text=COALESCE($2,text) WHERE id=$3 AND user_id=$4 RETURNING id,text,due,done,created_at",
    [typeof req.body?.done === "boolean" ? req.body.done : null, typeof req.body?.text === "string" ? req.body.text : null, req.params.id, req.user.id]);
  if (!q.rowCount) return res.status(404).json({ error: "Task not found" });
  res.json({ ok: true, task: q.rows[0] });
});
app.delete("/api/tasks/:id", async (req, res) => {
  await pool.query("DELETE FROM orion_tasks WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  res.json({ ok: true });
});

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
function chatCompletionTools() {
  return tools().map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } }));
}
async function runTool(name, args, userId) {
  if (name === "create_task") {
    const text = String(args?.text || "").trim();
    if (!text) return { ok: false, error: "Task text is required." };
    const q = await pool.query("INSERT INTO orion_tasks(user_id,text,due) VALUES($1,$2,$3) RETURNING id,text,due,done", [userId, text, String(args?.due || "")]);
    return { ok: true, task: q.rows[0] };
  }
  if (name === "list_tasks") {
    const q = await pool.query("SELECT id,text,due,done FROM orion_tasks WHERE user_id=$1 AND done=FALSE ORDER BY id", [userId]);
    return { ok: true, tasks: q.rows };
  }
  if (name === "complete_task") {
    const q = await pool.query("UPDATE orion_tasks SET done=TRUE WHERE id=$1 AND user_id=$2 RETURNING id,text,due,done", [args?.id, userId]);
    return q.rowCount ? { ok: true, task: q.rows[0] } : { ok: false, error: "Task not found." };
  }
  return { ok: false, error: "Unknown tool." };
}

app.post("/api/chat", async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY) return res.status(503).json({ error: "Add GEMINI_API_KEY in Render to enable ORION AI, or configure OPENAI_API_KEY." });
    const messages = Array.isArray(req.body?.messages) ? req.body.messages : [];
    const useWeb = Boolean(req.body?.useWeb), useAgent = Boolean(req.body?.useAgent);
    const [memoryResult, taskResult] = await Promise.all([pool.query("SELECT text FROM orion_memories WHERE user_id=$1 ORDER BY id DESC LIMIT 100", [req.user.id]), pool.query("SELECT id,text,due FROM orion_tasks WHERE user_id=$1 AND done=FALSE ORDER BY id DESC LIMIT 20", [req.user.id])]);
    const memory = memoryResult.rows, tasks = taskResult.rows;
    const fileContext = String(req.body?.fileContext || "").slice(0, 180000);
    const instructions = `You are ORION, the user's personal AI assistant. Be direct and helpful. You may research the web, analyze files, remember details, and manage local tasks. Never claim an external action happened unless a connected tool performed it. When the user asks to search, use web search and answer from the results. SAVED MEMORY:\n${memory.length ? memory.map(m => "- " + m.text).join("\n") : "None."}\nACTIVE TASKS:\n${tasks.length ? tasks.map(t => `- ${t.id}: ${t.text}${t.due ? ` (due ${t.due})` : ""}`).join("\n") : "None."}\n${fileContext ? `CURRENT FILE ${req.body?.fileName || ""}:\n${fileContext}` : ""}`;
    const input = messages.slice(-24).map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 16000) }));
    if (process.env.GEMINI_API_KEY) {
      const chatMessages = [{ role: "system", content: instructions }, ...input];
      const request = { model: geminiModel, messages: chatMessages, ...(useAgent ? { tools: chatCompletionTools(), tool_choice: "auto" } : {}) };
      let completion = await geminiClient.chat.completions.create(request);
      let assistantMessage = completion.choices?.[0]?.message;
      if (useAgent && assistantMessage?.tool_calls?.length) {
        chatMessages.push(assistantMessage);
        for (const call of assistantMessage.tool_calls) {
          let args = {};
          try { args = JSON.parse(call.function?.arguments || "{}"); } catch {}
          const result = await runTool(call.function?.name, args, req.user.id);
          chatMessages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        }
        completion = await geminiClient.chat.completions.create({ ...request, messages: chatMessages });
        assistantMessage = completion.choices?.[0]?.message;
      }
      if (useWeb) {
        return res.json({ text: (assistantMessage?.content || "I couldn't produce a response.") + "\\n\\nNote: live web research is not yet connected to the free Gemini mode." });
      }
      return res.json({ text: assistantMessage?.content || "I couldn't produce a response." });
    }
    const activeTools = [...(useWeb ? [{ type: "web_search" }] : []), ...(useAgent ? tools() : [])];
    let r = await client.responses.create({ model, instructions, input, ...(activeTools.length ? { tools: activeTools } : {}) });
    if (useAgent) {
      const calls = (r.output || []).filter(x => x.type === "function_call");
      if (calls.length) {
        const outs = await Promise.all(calls.map(async c => { let a = {}; try { a = JSON.parse(c.arguments || "{}"); } catch {} return { type: "function_call_output", call_id: c.call_id, output: JSON.stringify(await runTool(c.name, a, req.user.id)) }; }));
        r = await client.responses.create({ model, instructions, input: [...input, ...(r.output || []), ...outs], tools: [...(useWeb ? [{ type: "web_search" }] : []), ...tools()] });
      }
    }
    res.json({ text: r.output_text || "I couldn't produce a response." });
  } catch (e) { console.error(e); res.status(500).json({ error: e?.message || "AI request failed." }); }
});

app.get("/{*splat}", (_q, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(port, "0.0.0.0", () => console.log(`ORION running on port ${port}`));
