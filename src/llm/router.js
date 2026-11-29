// LLM Router: выбирает провайдера по настройкам. Агент вызывает только llm.chat() и не знает, какая нейросеть за ним.
import { settings } from '../config.js';
import { OpenAICompatibleProvider } from './openai.js';
import { AnthropicProvider } from './anthropic.js';
import { GeminiProvider } from './gemini.js';
import { usage, parseHeaders, LimitExhaustedError } from './usage.js';

const TYPES = {
  openai: OpenAICompatibleProvider,
  anthropic: AnthropicProvider,
  gemini: GeminiProvider,
};

// Тестовый провайдер можно подменить (используется в тестах)
const overrides = new Map();
export function registerProvider(id, instance) { overrides.set(id, instance); }

export function getProvider(id) {
  const cfg = settings.provider(id);
  if (overrides.has(cfg.id)) return overrides.get(cfg.id);
  const Cls = TYPES[cfg.type];
  if (!Cls) throw new Error(`Неизвестный тип провайдера: ${cfg.type}`);
  // Создаём заново при каждом вызове — так смена ключа/модели в настройках применяется мгновенно.
  // Провайдер сам подобрал рабочую модель (старое имя не найдено) — сохраняем её в настройки
  const onModelChange = (model) => { try { settings.update({ llm: { providers: { [cfg.id]: { model } } } }); console.log(`[llm] ${cfg.id}: модель заменена на ${model}`); } catch { /* */ } };
  return new Cls({ ...cfg, onModelChange });
}

/**
 * Единый формат:
 *  messages: [{ role: 'user'|'assistant'|'tool', content, toolCalls?, toolCallId?, name?, _raw? }]
 *  tools:    [{ name, description, parameters (JSON Schema) }]
 *  ответ:    { text, toolCalls: [{ id, name, args }], raw? }
 */
export async function chat({ provider, ...opts }) {
  const p = getProvider(provider);
  const temperature = settings.get().agent.temperature;
  const cfg = settings.provider(provider);
  const over = usage.budgetExhausted(cfg.id);
  if (over) {
    usage.alert(cfg.id, 'exhausted', { percent: 0, reason: over });
    throw new LimitExhaustedError(cfg.id, over);
  }
  let res;
  // Новые модели Claude не принимают temperature — передаём её только остальным
  const call = (extra = {}) => p.chat({ ...opts, ...extra, ...(cfg.type === 'anthropic' ? {} : { temperature }) });
  const openrouter = cfg.type === 'openai' && /openrouter\.ai/.test(cfg.baseUrl || '');
  try {
    res = await call();
  } catch (e0) {
    let e = e0;
    const status = e.status ?? e.response?.status;
    if (e.headers) usage.live[cfg.id] = { ...usage.live[cfg.id], headers: parseHeaders(e.headers), updatedAt: Date.now() };
    if (!(status === 402 && openrouter)) throw usage.recordError(cfg.id, status, e.body || e.message) || e;
    // OpenRouter 402 — не всегда «нет денег»: часто «запрошено больше max_tokens, чем позволяет лимит ключа».
    // Тогда повторяем с меньшим max_tokens; «деньги кончились» объявляем, только если баланс правда пуст.
    const msg = providerMessage(e.body) || String(e.message);
    const afford = Number(/afford\s+(\d+)/i.exec(msg)?.[1]);
    if (afford >= 200) {
      try { res = await call({ maxTokens: Math.max(150, afford - 64) }); } catch (e2) { e = e2; }
    }
    if (!res) {
      const credits = await usage.refreshOpenRouterCredits(cfg.id, cfg.baseUrl, cfg.apiKey, { force: true });
      if (credits && credits.remaining <= 0.05) throw usage.recordError(cfg.id, 402, e.body || e.message) || e;
      const err = new Error(`OpenRouter отказал (402), хотя на балансе ${credits ? `$${credits.remaining.toFixed(2)}` : 'деньги, похоже, есть'}: ${msg.slice(0, 300)}. Проверь лимит самого ключа (OpenRouter → Keys → Credit limit) и цену модели.`);
      err.status = 402;
      throw err;
    }
  }
  usage.record(cfg.id, { ...res.usage, headers: res.headers });
  if (openrouter) usage.refreshOpenRouterCredits(cfg.id, cfg.baseUrl, cfg.apiKey);
  return res;
}

/** Текст ошибки провайдера из JSON-ответа ({"error":{"message":…}}). */
function providerMessage(body) {
  try { const j = JSON.parse(body); return j?.error?.message || j?.message || null; } catch { return body ? String(body).slice(0, 300) : null; }
}

/** Быстрая проверка ключа из веб-панели. */
export async function testProvider(id) {
  const t0 = Date.now();
  const res = await getProvider(id).chat({
    system: 'Reply with one short word.',
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 1024,
    timeoutMs: 30_000, // проверка не должна висеть минутами
  });
  const model = settings.provider(id).model;
  return { ok: true, ms: Date.now() - t0, reply: (res.text || '').slice(0, 100), model };
}
