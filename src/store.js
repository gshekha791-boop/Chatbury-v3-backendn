const TABLES = {
  conversations: "conversations",
  messages: "messages",
  usage: "usage"
};

function config() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase storage is not configured on the server.");
  return { url, key };
}

async function db(table, query = "", options = {}) {
  const { url, key } = config();
  const response = await fetch(`${url}/rest/v1/${table}${query ? `?${query}` : ""}`, {
    method: options.method || "GET",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...(options.headers || {})
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Supabase ${table} request failed (${response.status}): ${body.slice(0, 250)}`);
  return body ? JSON.parse(body) : [];
}

const enc = value => encodeURIComponent(String(value));

export async function listConversations(uid) {
  return db(TABLES.conversations, `user_id=eq.${enc(uid)}&select=id,user_id,title,created_at,updated_at&order=updated_at.desc&limit=100`);
}

export async function createConversation(uid, title = "New conversation") {
  const rows = await db(TABLES.conversations, "", {
    method: "POST",
    body: { user_id: uid, title: String(title).slice(0, 100) }
  });
  if (!rows[0]?.id) throw new Error("Supabase did not return the new conversation.");
  return rows[0].id;
}

export async function getConversation(uid, id) {
  const rows = await db(TABLES.conversations, `id=eq.${enc(id)}&user_id=eq.${enc(uid)}&select=id,user_id,title,created_at,updated_at&limit=1`);
  return rows[0] || null;
}

export async function getMessages(uid, id) {
  if (!(await getConversation(uid, id))) return null;
  return db(TABLES.messages, `conversation_id=eq.${enc(id)}&user_id=eq.${enc(uid)}&select=id,conversation_id,role,content,created_at&order=created_at.asc&limit=500`);
}

export async function addMessage(uid, id, role, content) {
  if (!(await getConversation(uid, id))) throw new Error("Conversation not found.");
  await db(TABLES.messages, "", {
    method: "POST",
    body: { user_id: uid, conversation_id: id, role, content }
  });
  await db(TABLES.conversations, `id=eq.${enc(id)}&user_id=eq.${enc(uid)}`, {
    method: "PATCH",
    body: { updated_at: new Date().toISOString() },
    prefer: "return=minimal"
  });
}

export async function renameConversation(uid, id, title) {
  if (!(await getConversation(uid, id))) return false;
  const rows = await db(TABLES.conversations, `id=eq.${enc(id)}&user_id=eq.${enc(uid)}`, {
    method: "PATCH",
    body: { title: String(title).trim().slice(0, 100), updated_at: new Date().toISOString() }
  });
  return rows.length > 0;
}

export async function deleteConversation(uid, id) {
  if (!(await getConversation(uid, id))) return false;
  await db(TABLES.messages, `conversation_id=eq.${enc(id)}&user_id=eq.${enc(uid)}`, {
    method: "DELETE", prefer: "return=minimal"
  });
  await db(TABLES.conversations, `id=eq.${enc(id)}&user_id=eq.${enc(uid)}`, {
    method: "DELETE", prefer: "return=minimal"
  });
  return true;
}

export async function addUsage(uid, inputTokens = 0, outputTokens = 0) {
  const current = await db(TABLES.usage, `user_id=eq.${enc(uid)}&select=requests,input_tokens,output_tokens&limit=1`);
  const row = current[0] || { requests: 0, input_tokens: 0, output_tokens: 0 };
  await db(TABLES.usage, "on_conflict=user_id", {
    method: "POST",
    body: {
      user_id: uid,
      requests: Number(row.requests || 0) + 1,
      input_tokens: Number(row.input_tokens || 0) + (Number(inputTokens) || 0),
      output_tokens: Number(row.output_tokens || 0) + (Number(outputTokens) || 0),
      updated_at: new Date().toISOString()
    },
    prefer: "resolution=merge-duplicates,return=minimal"
  });
}

export async function getUsage(uid) {
  const rows = await db(TABLES.usage, `user_id=eq.${enc(uid)}&select=requests,input_tokens,output_tokens&limit=1`);
  const row = rows[0] || {};
  return {
    requests: row.requests || 0,
    inputTokens: row.input_tokens || 0,
    outputTokens: row.output_tokens || 0
  };
}
