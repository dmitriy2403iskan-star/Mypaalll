// Провайдер Google Gemini (REST generateContent с function calling).
import { httpError } from './openai.js';

// Gemini принимает только подмножество JSON Schema — убираем неподдерживаемые поля.
function cleanSchema(s) {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (['additionalProperties', '$schema', 'default', 'examples'].includes(k)) continue;
    out[k] = cleanSchema(v);
  }
  return out;
}

/** Понятное объяснение ошибки Gemini по-русски (что именно не так и что сделать). */
export function explain(status, body, model) {
  let msg = ''; let st = '';
  try { const j = JSON.parse(body); msg = j?.error?.message || ''; st = j?.error?.status || ''; } catch { msg = String(body || '').slice(0, 300); }
  if (/location is not supported|not available in your country|unsupported_country/i.test(msg)) {
    return 'Google не даёт Gemini API в твоей стране/регионе (ключ тут ни при чём). Варианты: включить VPN на устройстве, где запущен MyPal, или брать Gemini через OpenRouter (провайдер openrouter, модель google/gemini-…).';
  }
  if (/api key not valid|API_KEY_INVALID|invalid api key/i.test(msg) || (status === 400 && /key/i.test(msg))) return 'ключ не подходит — скопируй его заново из aistudio.google.com/apikey (целиком, без пробелов).';
  if (status === 403 || /PERMISSION_DENIED|SERVICE_DISABLED|has not been used/i.test(msg + st)) return `доступ запрещён: ${msg.slice(0, 200)} — создай ключ в aistudio.google.com/apikey (там API включается сам).`;
  if (status === 404) return `модель «${model}» не найдена у этого ключа. Укажи другую модель (например, из списка в aistudio.google.com).`;
  if (status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(msg + st)) return `квота Google исчерпана или у бесплатного ключа нет доступа к этой модели (${msg.slice(0, 160)}). Подожди минуту или выбери flash-модель.`;
  return `HTTP ${status}: ${msg.slice(0, 300) || 'неизвестная ошибка'}`;
}

function netMessage(e, base) {
  if (e?.name === 'TimeoutError' || /aborted|timeout/i.test(e?.message)) return `gemini: Google не ответил вовремя (${base}). Часто так бывает, если сервера Google заблокированы у провайдера — нужен VPN.`;
  return `gemini: нет связи с ${base} (${e?.cause?.code || e?.message}). Проверь интернет; если Google заблокирован — нужен VPN.`;
}

/** Лучшая доступная этому ключу flash-модель для текста (самая новая версия). */
export async function pickModel(base, apiKey) {
  const res = await fetch(`${base}/models?pageSize=200`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return null;
  const list = (await res.json()).models || [];
  const ok = list.filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /^gemini-/.test(n) && /flash/.test(n) && !/image|tts|live|audio|embedding|vision|exp|preview|thinking|lite/.test(n));
  const ver = (n) => Number(/gemini-(\d+(?:\.\d+)?)/.exec(n)?.[1] || 0);
  ok.sort((a, b) => ver(b) - ver(a) || a.length - b.length);
  return ok[0] || list.map((m) => m.name.replace(/^models\//, '')).find((n) => /^gemini-.*flash/.test(n)) || null;
}

export class GeminiProvider {
  constructor(cfg) {
    this.cfg = cfg;
  }

  toContents(messages) {
    const out = [];
    const push = (role, parts) => {
      const last = out[out.length - 1];
      if (last && last.role === role) last.parts.push(...parts);
      else out.push({ role, parts });
    };
    for (const m of messages) {
      if (m.role === 'tool') {
        let response;
        try { response = JSON.parse(m.content); } catch { response = { result: m.content }; }
        if (typeof response !== 'object' || response === null || Array.isArray(response)) response = { result: response };
        push('user', [{ functionResponse: { name: m.name, response } }]);
      } else if (m.role === 'assistant') {
        // ответы Gemini возвращаем как есть (там могут быть thought signatures)
        if (m._raw?.provider === 'gemini') { push('model', m._raw.parts); continue; }
        const parts = [];
        if (m.content) parts.push({ text: m.content });
        for (const c of m.toolCalls || []) parts.push({ functionCall: { name: c.name, args: c.args ?? {} } });
        if (parts.length) push('model', parts);
      } else {
        push('user', [{ text: m.content }]);
      }
    }
    if (out[0]?.role === 'model') out.unshift({ role: 'user', parts: [{ text: '(начало разговора)' }] });
    return out;
  }

  async chat({ system, messages, tools = [], temperature, maxTokens = 4096, timeoutMs = 120_000 }) {
    const { baseUrl, model } = this.cfg;
    const apiKey = this.cfg.apiKey?.trim(); // при вставке с телефона часто прицепляется пробел
    if (!apiKey) throw new Error('Не задан API-ключ Gemini');
    const body = {
      contents: this.toContents(messages),
      generationConfig: { maxOutputTokens: maxTokens, ...(temperature !== undefined ? { temperature } : {}) },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (tools.length) {
      body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: cleanSchema(t.parameters) })) }];
    }
    const base = (baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
    const send = (m) => fetch(`${base}/models/${String(m).replace(/^models\//, '')}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let res;
    try { res = await send(model); } catch (e) { throw new Error(netMessage(e, base)); }
    // модели нет (старое имя, переименовали) — берём лучшую доступную flash-модель этого ключа и запоминаем её
    if (res.status === 404) {
      const better = await pickModel(base, apiKey).catch(() => null);
      if (better && better !== model) {
        this.cfg.onModelChange?.(better);
        try { res = await send(better); } catch (e) { throw new Error(netMessage(e, base)); }
      }
    }
    if (!res.ok) {
      const text = await res.text();
      const e = httpError('gemini', res.status, text, res.headers);
      e.message = `gemini: ${explain(res.status, text, model)}`;
      throw e;
    }
    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    const toolCalls = parts.filter((p) => p.functionCall).map((p, i) => ({
      id: `gem_${Date.now()}_${i}`, name: p.functionCall.name, args: p.functionCall.args ?? {},
    }));
    const u = data.usageMetadata || {};
    return {
      text, toolCalls,
      usage: { inputTokens: u.promptTokenCount || 0, outputTokens: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) },
      raw: { provider: 'gemini', parts },
    };
  }
}
