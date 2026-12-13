import "dotenv/config";
import express from "express";
import { randomUUID } from "node:crypto";
import cors from "cors";
import helmet from "helmet";
import { requireUser } from "./auth.js";
import {
  listConversations, createConversation, getConversation, getMessages,
  addMessage, renameConversation, deleteConversation, addUsage, getUsage
} from "./store.js";
import { streamGroq } from "./groq.js";
import { createApiKey, listApiKeys, revokeApiKey, authenticateApiKey, touchApiKey, logApiRequest, getApiUsage } from "./apiKeys.js";

const app = express();
app.disable("x-powered-by");
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const origins = (process.env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
app.use(cors({
  origin(origin, cb) {
    if (!origin || origins.length === 0 || origins.includes(origin)) return cb(null, true);
    return cb(new Error("This website is not allowed to access the Chatbury API."));
  },
  credentials: true
}));
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => res.json({ ok: true, service: "Chatbury V3 API" }));
app.get("/api/health", (_req, res) => res.json({ ok: true, service: "Chatbury V3 API" }));


const apiRate = new Map();
function allowApiRequest(keyId) {
  const now = Date.now();
  const bucket = apiRate.get(keyId) || { start: now, count: 0 };
  if (now - bucket.start >= 60000) { bucket.start = now; bucket.count = 0; }
  bucket.count += 1;
  apiRate.set(keyId, bucket);
  return bucket.count <= 60;
}

app.post("/v1/chat/completions", async (req, res) => {
  const started = Date.now();
  let identity = null, model = process.env.GROQ_MODEL || "llama-3.3-70b-versatile";
  let statusCode = 500, inputTokens = 0, outputTokens = 0;
  const authHeader = req.get("authorization") || "";
  const match = authHeader.match(/^Bearer\s+((?:cb_scrt_3682_[A-Za-z0-9_-]+|chb_sk_[A-Za-z0-9_-]+))$/);
  try {
    if (!match) { statusCode = 401; return res.status(401).json({ error: { message: "A valid Chatbury API key is required.", type: "authentication_error" } }); }
    identity = await authenticateApiKey(match[1]);
    if (!identity) { statusCode = 401; return res.status(401).json({ error: { message: "Invalid, expired, or revoked API key.", type: "authentication_error" } }); }
    if (!identity.scopes.includes("chat.completions")) { statusCode = 403; return res.status(403).json({ error: { message: "This API key does not have the chat.completions scope.", type: "permission_error" } }); }
    if (!allowApiRequest(identity.id)) { statusCode = 429; return res.status(429).json({ error: { message: "Rate limit exceeded. Try again in a minute.", type: "rate_limit_error" } }); }
    if (req.body?.stream === true) { statusCode = 400; return res.status(400).json({ error: { message: "Streaming is not available yet. Set stream to false.", type: "invalid_request_error" } }); }
    const messages = req.body?.messages;
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > 100) {
      statusCode = 400; return res.status(400).json({ error: { message: "messages must be an array containing 1 to 100 messages.", type: "invalid_request_error" } });
    }
    const normalized = [];
    for (const item of messages) {
      if (!item || !["system", "user", "assistant"].includes(item.role) || typeof item.content !== "string") {
        statusCode = 400; return res.status(400).json({ error: { message: "Each message must have a supported role and string content.", type: "invalid_request_error" } });
      }
      if (item.content.length > 20000) { statusCode = 413; return res.status(413).json({ error: { message: "A message is too long.", type: "invalid_request_error" } }); }
      normalized.push({ role: item.role, content: item.content });
    }
    const last = normalized[normalized.length - 1];
    if (last.role !== "user") { statusCode = 400; return res.status(400).json({ error: { message: "The final message must be from the user.", type: "invalid_request_error" } }); }
    const system = normalized.filter(x => x.role === "system").map(x => x.content).join("\n\n");
    const history = normalized.slice(0, -1).filter(x => x.role !== "system");
    const prompt = system ? `System instructions:\n${system}\n\nUser message:\n${last.content}` : last.content;
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) { statusCode = 503; return res.status(503).json({ error: { message: "The AI provider is not configured on the server.", type: "server_error" } }); }
    const result = await streamGroq({ apiKey, model, prompt, history, onText: () => {} });
    inputTokens = result.inputTokens || 0;
    outputTokens = result.outputTokens || 0;
    statusCode = 200;
    return res.json({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" }],
      usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens }
    });
  } catch (error) {
    console.error("Private API request failed:", error.message);
    statusCode = 500;
    return res.status(500).json({ error: { message: "The AI request failed. Please try again.", type: "server_error" } });
  } finally {
    if (identity) {
      try {
        await touchApiKey(identity.id);
        await logApiRequest({
          api_key_id: identity.id, user_id: identity.userId, model,
          endpoint: "/v1/chat/completions", status_code: statusCode,
          input_tokens: inputTokens, output_tokens: outputTokens,
          latency_ms: Date.now() - started
        });
      } catch (error) { console.error("API usage logging failed:", error.message); }
    }
  }
});


app.use("/api", requireUser);
app.get("/api/me", (req, res) => res.json({ uid: req.user.uid, email: req.user.email }));

app.post("/api/keys", async (req, res, next) => {
  try {
    const created = await createApiKey(req.user.uid, req.body || {});
    res.status(201).json({ ...created, warning: "Copy this secret now. It will not be shown again." });
  } catch (e) { next(e); }
});
app.get("/api/keys", async (req, res, next) => {
  try { res.json(await listApiKeys(req.user.uid)); } catch (e) { next(e); }
});
app.get("/api/keys/usage", async (req, res, next) => {
  try { res.json(await getApiUsage(req.user.uid)); } catch (e) { next(e); }
});
app.post("/api/keys/:id/revoke", async (req, res, next) => {
  try {
    if (!(await revokeApiKey(req.user.uid, req.params.id))) return res.status(404).json({ error: "Active API key not found." });
    res.json({ ok: true, revoked: true });
  } catch (e) { next(e); }
});

app.get("/api/conversations", async (req, res, next) => {
  try { res.json(await listConversations(req.user.uid)); } catch (e) { next(e); }
});
app.post("/api/conversations", async (req, res, next) => {
  try {
    const id = await createConversation(req.user.uid, req.body?.title || "New conversation");
    res.status(201).json({ id });
  } catch (e) { next(e); }
});
app.get("/api/conversations/:id/messages", async (req, res, next) => {
  try {
    const rows = await getMessages(req.user.uid, req.params.id);
    if (!rows) return res.status(404).json({ error: "Conversation not found." });
    res.json(rows);
  } catch (e) { next(e); }
});
app.patch("/api/conversations/:id", async (req, res, next) => {
  try {
    const title = String(req.body?.title || "").trim();
    if (!title) return res.status(400).json({ error: "A conversation title is required." });
    if (!(await renameConversation(req.user.uid, req.params.id, title))) return res.status(404).json({ error: "Conversation not found." });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete("/api/conversations/:id", async (req, res, next) => {
  try {
    if (!(await deleteConversation(req.user.uid, req.params.id))) return res.status(404).json({ error: "Conversation not found." });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get("/api/usage", async (req, res, next) => {
  try { res.json(await getUsage(req.user.uid)); } catch (e) { next(e); }
});
app.get("/api/models", (_req, res) => res.json({ models: [process.env.GROQ_MODEL || "llama-3.3-70b-versatile"] }));

app.post("/api/chat/stream", async (req, res) => {
  const { message, conversationId, regenerate = false } = req.body || {};
  if (typeof message !== "string" || !message.trim()) return res.status(400).json({ error: "Message cannot be empty." });
  if (message.length > 20000) return res.status(413).json({ error: "Message is too long." });

  let id = conversationId;
  try {
    if (id) {
      if (!(await getConversation(req.user.uid, id))) return res.status(404).json({ error: "Conversation not found." });
    } else {
      id = await createConversation(req.user.uid, message.trim().slice(0, 40));
    }

    const prior = await getMessages(req.user.uid, id);
    if (!prior) return res.status(404).json({ error: "Conversation not found." });
    if (!regenerate) await addMessage(req.user.uid, id, "user", message.trim());
    const history = regenerate ? prior.slice(0, -1) : prior;
    const key = req.get("x-groq-api-key") || process.env.GROQ_API_KEY;
    if (!key) return res.status(503).json({ error: "Groq API key is missing. Add one in Chatbury Settings or configure GROQ_API_KEY on the server." });

    res.status(200);
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders?.();
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("meta", { conversationId: id });

    try {
      const result = await streamGroq({
        apiKey: key,
        model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",
        prompt: message.trim(),
        history,
        onText: text => send("delta", { text })
      });
      if (result.text) await addMessage(req.user.uid, id, "assistant", result.text);
      await addUsage(req.user.uid, result.inputTokens, result.outputTokens);
      send("done", { conversationId: id, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    } catch (e) {
      send("error", { error: e.message || "AI request failed." });
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: e.message || "Server error." });
    else { res.write(`event: error\ndata: ${JSON.stringify({ error: e.message || "Server error." })}\n\n`); res.end(); }
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  if (res.headersSent) return;
  res.status(500).json({ error: process.env.NODE_ENV === "production" ? "Something went wrong on the server." : err.message });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, "0.0.0.0", () => console.log(`Chatbury V3 API listening on ${port}`));
