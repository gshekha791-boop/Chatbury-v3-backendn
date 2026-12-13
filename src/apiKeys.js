import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const TABLE_KEYS = "chatbury_api_keys";
const TABLE_REQUESTS = "chatbury_api_requests";
const KEY_PREFIX = "cb_scrt_3682_";
const LEGACY_KEY_PREFIX = "chb_sk_";
const KEY_LOOKUP_RANDOM_CHARS = 8;

function config() {
  const url = process.env.SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !secret) throw new Error("Chatbury API keys are not configured. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the Railway backend variables.");
  return { url: url.replace(/\/$/, ""), secret };
}

async function db(table, query = "", options = {}) {
  const { url, secret } = config();
  const response = await fetch(`${url}/rest/v1/${table}${query ? `?${query}` : ""}`, {
    method: options.method || "GET",
    headers: {
      apikey: secret,
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.headers || {})
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Supabase API-key storage error (${response.status}): ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : [];
}

const hashKey = value => createHash("sha256").update(value).digest("hex");
const safeEqual = (a, b) => {
  const x = Buffer.from(a, "hex"), y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function createApiKey(uid, input = {}) {
  const secret = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const name = String(input.name || "Default key").trim().slice(0, 80) || "Default key";
  const scopes = Array.isArray(input.scopes) ? input.scopes.filter(x => x === "chat.completions") : ["chat.completions"];
  if (!scopes.length) throw new Error("At least one supported scope is required.");
  const days = input.expiresInDays == null ? null : Number(input.expiresInDays);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error("expiresInDays must be between 1 and 3650.");
  const expires_at = days === null ? null : new Date(Date.now() + days * 86400000).toISOString();
  const rows = await db(TABLE_KEYS, "", {
    method: "POST",
    body: { user_id: uid, name, key_prefix: secret.slice(0, KEY_PREFIX.length + KEY_LOOKUP_RANDOM_CHARS), key_hash: hashKey(secret), scopes, expires_at }
  });
  const row = rows[0];
  if (!row) throw new Error("Supabase did not return the created API key.");
  return { key: secret, id: row.id, name: row.name, key_prefix: row.key_prefix, scopes: row.scopes, created_at: row.created_at, expires_at: row.expires_at };
}

export async function listApiKeys(uid) {
  const rows = await db(TABLE_KEYS, `user_id=eq.${encodeURIComponent(uid)}&select=id,name,key_prefix,scopes,created_at,last_used_at,expires_at,revoked_at&order=created_at.desc`);
  return rows;
}

export async function revokeApiKey(uid, id) {
  const rows = await db(TABLE_KEYS, `id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(uid)}&revoked_at=is.null`, {
    method: "PATCH",
    body: { revoked_at: new Date().toISOString() }
  });
  return rows.length > 0;
}

export async function authenticateApiKey(value) {
  if (typeof value !== "string" || value.length > 160) return null;
  const isCurrentFormat = value.startsWith(KEY_PREFIX);
  const isLegacyFormat = value.startsWith(LEGACY_KEY_PREFIX);
  if (!isCurrentFormat && !isLegacyFormat) return null;
  const digest = hashKey(value);
  const lookupPrefix = isCurrentFormat
    ? value.slice(0, KEY_PREFIX.length + KEY_LOOKUP_RANDOM_CHARS)
    : value.slice(0, 15);
  const rows = await db(TABLE_KEYS, `key_prefix=eq.${encodeURIComponent(lookupPrefix)}&revoked_at=is.null&select=id,user_id,key_hash,scopes,expires_at`);
  const row = rows.find(item => typeof item.key_hash === "string" && safeEqual(item.key_hash, digest));
  if (!row || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) return null;
  return { id: row.id, userId: row.user_id, scopes: row.scopes || [] };
}

export async function touchApiKey(id) {
  await db(TABLE_KEYS, `id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH", body: { last_used_at: new Date().toISOString() }, prefer: "return=minimal"
  });
}

export async function logApiRequest(entry) {
  await db(TABLE_REQUESTS, "", { method: "POST", body: entry, prefer: "return=minimal" });
}

export async function getApiUsage(uid) {
  return db(TABLE_REQUESTS, `user_id=eq.${encodeURIComponent(uid)}&select=id,api_key_id,model,endpoint,status_code,input_tokens,output_tokens,latency_ms,created_at&order=created_at.desc&limit=200`);
}
