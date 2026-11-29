// Провайдер Anthropic (Claude) через официальный SDK @anthropic-ai/sdk.
import Anthropic from '@anthropic-ai/sdk';

export class AnthropicProvider {
  constructor(cfg) {
    this.cfg = cfg;
    this.client = new Anthropic({
      apiKey: cfg.apiKey || undefined,
      ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    });
  }

  toMessages(messages) {
    const out = [];
    const push = (role, blocks) => {
      const last = out[out.length - 1];
      // Anthropic требует чередования ролей: несколько tool_result подряд склеиваем в один user-ход
      if (last && last.role === role && Array.isArray(last.content)) last.content.push(...blocks);
      else out.push({ role, content: blocks });
    };
    for (const m of messages) {
      if (m.role === 'tool') {
        push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) }]);
      } else if (m.role === 'assistant') {
        // Если ответ получен от Anthropic — возвращаем его content целиком (включая thinking-блоки), без изменений.
        if (m._raw?.provider === 'anthropic') { out.push({ role: 'assistant', content: m._raw.content }); continue; }
        const blocks = [];
        if (m.content) blocks.push({ type: 'text', text: m.content });
        for (const c of m.toolCalls || []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
        if (blocks.length) push('assistant', blocks);
      } else {
        push('user', [{ type: 'text', text: m.content }]);
      }
    }
    // разговор должен начинаться с user-сообщения
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', content: [{ type: 'text', text: '(начало разговора)' }] });
    return out;
  }

  async chat({ system, messages, tools = [], maxTokens = 16000 }) {
    // Кэш промпта: системный промпт и инструменты одинаковы в каждом запросе, а внутри одного хода растёт только хвост
    // переписки — помечаем эти границы, и повторная часть стоит ~10% цены и обрабатывается быстрее.
    const cache = { type: 'ephemeral' };
    const msgs = this.toMessages(messages);
    const last = msgs[msgs.length - 1];
    if (last && Array.isArray(last.content) && last.role === 'user') {
      const i = last.content.length - 1;
      if (['text', 'tool_result'].includes(last.content[i]?.type)) last.content[i] = { ...last.content[i], cache_control: cache };
    }
    const toolDefs = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    if (toolDefs.length) toolDefs[toolDefs.length - 1].cache_control = cache;
    const params = {
      model: this.cfg.model,
      max_tokens: maxTokens,
      system: system ? [{ type: 'text', text: system, cache_control: cache }] : undefined,
      messages: msgs,
      ...(toolDefs.length ? { tools: toolDefs } : {}),
      ...(this.cfg.effort ? { output_config: { effort: this.cfg.effort } } : {}),
    };

    // withResponse() даёт доступ к заголовкам anthropic-ratelimit-* для учёта лимитов
    const { data: res, response } = this.cfg.fallbacks
      // Server-side fallback: если модель откажет (stop_reason "refusal"), запрос автоматически уйдёт на запасную модель.
      ? await this.client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }).withResponse()
      : await this.client.messages.create(params).withResponse();

    const u = res.usage || {};
    const usage = {
      inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
      outputTokens: u.output_tokens || 0,
    };
    if (res.stop_reason === 'refusal') {
      return { text: 'Извини, с этим я помочь не могу.', toolCalls: [], usage, headers: response.headers };
    }
    const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const toolCalls = res.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
    return { text, toolCalls, usage, headers: response.headers, raw: { provider: 'anthropic', content: res.content } };
  }
}
