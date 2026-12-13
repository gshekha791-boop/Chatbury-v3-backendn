import { buildSystemPrompt } from "./prompts.js";

const API = "https://api.groq.com/openai/v1/chat/completions";

export async function streamGroq({ apiKey, model, prompt, history = [], systemPrompt = "", onText = () => {} }) {
  const messages = [{ role: "system", content: buildSystemPrompt(systemPrompt) }];
  const recent = [];
  let budget = 60000;
  for (const item of history.slice(-30).reverse()) {
    if (!item || !["user", "assistant"].includes(item.role) || typeof item.content !== "string") continue;
    const content = item.content.slice(0, 20000);
    if (content.length > budget) break;
    recent.push({ role: item.role, content });
    budget -= content.length;
  }
  messages.push(...recent.reverse());
  messages.push({ role: "user", content: String(prompt).slice(0, 20000) });

  const response = await fetch(API, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: 0.7,
      max_tokens: 4096,
      stream: true,
      stream_options: { include_usage: true }
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Groq request failed (${response.status}): ${detail.slice(0, 500)}`);
  }
  if (!response.body) throw new Error("Groq did not return a response stream.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", fullText = "", inputTokens = 0, outputTokens = 0;

  const consume = block => {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let obj;
      try { obj = JSON.parse(data); } catch { continue; }
      const delta = obj.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        fullText += delta;
        onText(delta);
      }
      if (obj.usage) {
        inputTokens = obj.usage.prompt_tokens || inputTokens;
        outputTokens = obj.usage.completion_tokens || outputTokens;
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    let index;
    while ((index = pending.indexOf("\n\n")) !== -1) {
      consume(pending.slice(0, index));
      pending = pending.slice(index + 2);
    }
  }
  pending += decoder.decode();
  if (pending.trim()) consume(pending);
  return { text: fullText, inputTokens, outputTokens };
}
