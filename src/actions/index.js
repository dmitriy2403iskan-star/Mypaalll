// Реестр действий. LLM видит только name/description/parameters, а реализацию «как» знает код.
import movement from './movement.js';
import gathering from './gathering.js';
import crafting from './crafting.js';
import building from './building.js';
import interaction from './interaction.js';
import agentic from './agentic.js';
import bedrock from '../bedrock/actions.js';
import { ActionError } from './util.js';
import { actionAllowed, blockedReason } from '../agent/modes.js';

export const ACTIONS = [...movement, ...gathering, ...crafting, ...building, ...interaction, ...agentic];
// Bedrock: свои действия через команды + общие «мыслительные» (память, планы, рецепты)
const SHARED = new Set(['get_recipe', 'plan_crafting', 'list_variants', 'create_plan', 'update_plan_step', 'finish_plan', 'remember', 'wait']);
export const BEDROCK_ACTIONS = [...bedrock, ...agentic.filter((a) => SHARED.has(a.name))];

const javaByName = new Map(ACTIONS.map((a) => [a.name, a]));
const bedrockByName = new Map(BEDROCK_ACTIONS.map((a) => [a.name, a]));

export const actionsFor = (pal) => (pal?.edition === 'bedrock' ? BEDROCK_ACTIONS : ACTIONS);

/** Схемы инструментов в нейтральном формате для llm/router. */
export function toolSchemas(pal) {
  // нейросеть видит только то, что можно делать в текущем игровом режиме
  return actionsFor(pal)
    .filter((a) => !pal || actionAllowed(a.name, pal.gameMode, pal.edition))
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
}

/** Действия, которые не двигают бота и могут идти параллельно с фоновыми режимами. */
const PASSIVE = new Set(['inspect_surroundings', 'find_block', 'get_recipe', 'create_plan', 'update_plan_step', 'finish_plan', 'remember', 'save_location', 'equip', 'eat', 'wait']);

// Сторож от зависаний: короткие действия — до 90 с, долгие (стройка, добыча, крафт цепочкой) — до 15 мин.
const LONG = /^(collect_blocks|craft_item|smelt_item|explore|go_to_coords|go_to_location|clear_hostiles|store_in_chest|take_from_chest|harvest_crops|create_plan)/;
// стройка — без ограничения по времени: большая постройка руками может идти часами (остановить — «стоп»)
const UNLIMITED = /^(build_|design_build|place_in_building|remove_room|remove_in_building)/;
export const actionTimeout = (name) => (UNLIMITED.test(name) ? 0 : LONG.test(name) ? 15 * 60_000 : 90_000);

class WatchdogTimeout extends ActionError {}
async function withWatchdog(pal, name, promise) {
  let timer;
  const limit = actionTimeout(name);
  if (!limit) return promise;
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new WatchdogTimeout(`Завис на ${name} (${Math.round(limit / 1000)} с) — остановился. Попробуй по-другому или ближе.`)), limit); });
  try {
    return await Promise.race([promise, guard]);
  } catch (e) {
    if (e instanceof WatchdogTimeout) { pal.interrupted = true; try { pal.stopAll?.(); } catch { /* */ } promise.catch(() => {}); }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export async function runAction(pal, name, args) {
  const action = (pal?.edition === 'bedrock' ? bedrockByName : javaByName).get(name);
  if (!action) return { ok: false, result: `Неизвестное действие ${name}` };
  if (pal?.bot && !actionAllowed(name, pal.gameMode, pal.edition)) return { ok: false, result: blockedReason(name, pal.gameMode) };
  if (pal.edition !== 'bedrock' && !PASSIVE.has(name) && name !== 'stop') pal.prepareForAction(name);
  const t0 = Date.now();
  try {
    if (pal.edition === 'bedrock' && typeof args?.player === 'string' && pal.bot?.resolvePlayer) {
      const real = pal.bot.resolvePlayer(args.player, pal.owner?.());
      const known = [...pal.bot.players.keys()].filter((n) => n !== pal.bot.username);
      if (real) args = { ...args, player: real };
      else if (known.length) return { ok: false, result: `Не понял, кто такой «${args.player}». Игроки в мире: ${known.join(', ')}`, ms: 0 };
    }
    const result = await withWatchdog(pal, name, action.run(pal, args || {}));
    return { ok: true, result: String(result), ms: Date.now() - t0 };
  } catch (e) {
    const msg = e instanceof ActionError ? e.message : `Ошибка: ${e.message}`;
    return { ok: false, result: msg, ms: Date.now() - t0 };
  }
}
