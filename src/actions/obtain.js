// obtain_item: «достань мне X» одной командой. Код сам строит цепочку (добыть → скрафтить → переплавить),
// докрафчивает нужную кирку, топливо и печь и пересчитывает план после каждого шага.
// Нейросеть больше не ведёт крафт по шагам — это и быстрее (один вызов вместо 10-20), и надёжнее.
import { ActionError } from './util.js';
import { inventory as javaInventory, findBlocks } from '../minecraft/world.js';
import { findBlocksNear, WOOD, woodKey } from '../bedrock/handsActions.js';

const TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];
const TIERS_ALL = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
const ORE_BLOCK = {
  raw_iron: 'iron_ore', raw_gold: 'gold_ore', raw_copper: 'copper_ore', coal: 'coal_ore', diamond: 'diamond_ore',
  emerald: 'emerald_ore', redstone: 'redstone_ore', lapis_lazuli: 'lapis_ore', cobblestone: 'stone',
  cobbled_deepslate: 'deepslate', clay_ball: 'clay', flint: 'gravel', iron_ore: 'iron_ore', gold_ore: 'gold_ore',
};
const isLog = (n) => /(_log|_stem)$/.test(n) && !/stripped/.test(n);
const isPlanks = (n) => /_planks$/.test(n);
const isFuel = (n) => /^(coal|charcoal|coal_block)$/.test(n) || isPlanks(n) || isLog(n);

/** Какая кирка нужна блоку, чтобы из него что-то выпало. */
function pickTierFor(block) {
  if (/obsidian|ancient_debris/.test(block)) return 'diamond';
  if (/diamond_ore|gold_ore|emerald_ore|redstone_ore/.test(block)) return 'iron';
  if (/iron_ore|copper_ore|lapis_ore/.test(block)) return 'stone';
  if (/^(stone|cobblestone|deepslate|cobbled_deepslate|coal_ore|deepslate_coal_ore|andesite|diorite|granite|sandstone|netherrack)$/.test(block)) return 'wooden';
  return null;
}

function invOf(pal) {
  return pal.edition === 'bedrock' ? { ...pal.bot.inventory.summary() } : javaInventory(pal.bot);
}

function hasPick(inv, tier) {
  const need = TIERS.indexOf(tier);
  return TIERS.some((t, i) => i >= need && (inv[`${t}_pickaxe`] || 0) > 0) || (need === 0 && inv.golden_pickaxe > 0);
}

function nearBlock(pal, name) {
  try {
    return pal.edition === 'bedrock' ? findBlocksNear(pal.bot, name, 24, 1).length > 0 : findBlocks(pal.bot, name, 24, 1).length > 0;
  } catch { return false; }
}

/** Доски из того дерева, что реально есть в инвентаре (план мог написать oak_planks, а у нас берёза). */
function realPlanks(inv, recipes, wanted) {
  if ((inv[wanted] || 0) > 0) return wanted;
  const log = Object.keys(inv).find((n) => isLog(n) && inv[n] > 0);
  if (!log) return wanted;
  const p = log.replace(/_(log|stem)$/, '_planks');
  return recipes.exists(p) ? p : wanted;
}

export async function obtain(pal, item, count, { depth = 0, log = [], run } = {}) {
  const runAction = run || (await import('./index.js')).runAction;
  const recipes = pal.recipes();
  item = String(item).replace(/^minecraft:/, '').trim().toLowerCase();
  if (!recipes.exists(item)) {
    const like = recipes.family(item).slice(0, 6);
    throw new ActionError(`Не знаю предмет «${item}».${like.length ? ` Может: ${like.join(', ')}?` : ''}`);
  }
  if (depth > 4) throw new ActionError(`Слишком длинная цепочка для ${item}.`);
  const act = async (name, args) => {
    if (pal.interrupted) throw new ActionError('Прервано.');
    const r = await runAction(pal, name, args);
    log.push(`${name} ${args.item || args.block} ×${args.count}: ${r.ok ? 'ок' : r.result.slice(0, 100)}`);
    if (!r.ok) throw new ActionError(r.result);
    return r.result;
  };

  // деревянное (доски, двери, ступеньки…) — делаем из того дерева, что уже есть, и считаем любое дерево
  const pickWood = (inv0) => {
    if (!WOOD.test(item) || inv0[item] > 0) return;
    const woodHave = Object.keys(inv0).filter((n) => (isLog(n) || isPlanks(n)) && inv0[n] > 0).sort((a, b) => inv0[b] - inv0[a])[0];
    const kind = woodHave?.match(WOOD)?.[1];
    const alt = kind && item.replace(WOOD, `${kind}_`);
    if (alt && recipes.exists(alt)) item = alt;
  };
  const countOf = (inv) => (WOOD.test(item) ? Object.entries(inv).filter(([n]) => woodKey(n) === woodKey(item)).reduce((a, [, c]) => a + c, 0) : inv[item] || 0);
  const start = countOf(invOf(pal));
  const target = start + count;
  if (pal.gameMode === 'creative') { await act('get_item', { item, count }); return log; }

  let lastKey = ''; let repeats = 0;
  for (let iter = 0; iter < 60; iter++) {
    if (pal.interrupted) throw new ActionError('Прервано.');
    if (pal.edition === 'bedrock') await pal.bot.inventory.fresh?.(500)?.catch?.(() => {});
    const inv = invOf(pal);
    pickWood(inv);
    const have = countOf(inv);
    if (have >= target) return log;
    const plan = recipes.craftPlan(item, target - have, inv, {});

    // 1) что-то надо добыть
    const gather = Object.entries(plan.gather);
    if (gather.length) {
      // сначала дерево (без него нет инструментов), потом камень, потом руды
      gather.sort(([a], [b]) => (isLog(b) - isLog(a)) || ((a === 'cobblestone' ? 0 : 1) - (b === 'cobblestone' ? 0 : 1)));
      const [g, n] = gather[0];
      let block = isLog(g) ? 'log' : (ORE_BLOCK[g] || recipes.sourceBlock(g));
      if (!block) throw new ActionError(`Не могу добыть «${g}» сам — его дают мобы, торговля или сундуки. Принеси мне ${g} ×${n}.`);
      const tier = pickTierFor(block);
      if (tier && !hasPick(inv, tier)) {
        await obtain(pal, `${tier}_pickaxe`, 1, { depth: depth + 1, log, run });
        continue;
      }
      const key = `gather:${g}:${have}`;
      repeats = key === lastKey ? repeats + 1 : 0; lastKey = key;
      if (repeats >= 2) throw new ActionError(`Не получается добыть ${g} (${block}). ${log.slice(-1)[0] || ''}`);
      // дерево нужно почти всегда (доски, палки, верстак) — берём с запасом, чтобы не бегать за каждым бревном
      await act('collect_blocks', { block, count: Math.min(block === 'log' ? Math.max(n, 4) : n, 32) });
      continue;
    }

    // 2) всё добыто — первый шаг крафта/плавки
    const step = plan.steps[0];
    if (!step) throw new ActionError(`Не понимаю, как получить ${item}.`);
    const key = `${step.action}:${step.item}:${JSON.stringify(inv)}`;
    repeats = key === lastKey ? repeats + 1 : 0; lastKey = key;
    if (repeats >= 2) throw new ActionError(`Застрял на шаге ${step.action} ${step.item}. ${log.slice(-1)[0] || ''}`);

    // верстак нужен раньше, чем кончатся доски: craft_item поставил бы его сам, но досок на него уже может не хватить
    if (step.station === 'crafting_table' && item !== 'crafting_table' && !inv.crafting_table && !nearBlock(pal, 'crafting_table')) {
      await obtain(pal, 'crafting_table', 1, { depth: depth + 1, log, run });
      continue;
    }
    if (step.action === 'smelt') {
      const input = Object.keys(step.from)[0];
      if (!inv.furnace && !nearBlock(pal, 'furnace')) { await obtain(pal, 'furnace', 1, { depth: depth + 1, log, run }); continue; }
      const fuel = Object.entries(inv).filter(([n]) => isFuel(n)).reduce((a, [n, c]) => a + (/coal/.test(n) ? c * 8 : isLog(n) || isPlanks(n) ? c * 1.5 : 0), 0);
      if (fuel < step.times) {
        // топливо: уголь, если есть кирка, иначе брёвна
        if (hasPick(inv, 'wooden')) { try { await act('collect_blocks', { block: 'coal_ore', count: Math.ceil(step.times / 8) }); continue; } catch { /* угля нет рядом */ } }
        await act('collect_blocks', { block: 'log', count: Math.ceil((step.times - fuel) / 1.5) + 1 });
        continue;
      }
      await act('smelt_item', { item: input, count: Math.min(step.times, inv[input] || step.times, 64) });
      continue;
    }
    const craftName = isPlanks(step.item) ? realPlanks(inv, recipes, step.item) : step.item;
    await act('craft_item', { item: craftName, count: step.count });
  }
  throw new ActionError(`Не уложился в 60 шагов для ${item}.`);
}

export default [
  {
    name: 'obtain_item',
    description: 'ГЛАВНОЕ действие для любых предметов в выживании: «сделай/добудь/принеси себе X». Сам добудет сырьё (дерево, камень, руду — прокопается к ней), скрафтит промежуточное (доски, палки, верстак), сделает нужную кирку, печь, найдёт топливо и переплавит. Примеры: iron_pickaxe, stone_sword, furnace, torch ×16, iron_ingot ×5, oak_planks ×20, cobblestone ×32, bread. Не вызывай перед ним plan_crafting/craft_item/collect_blocks — оно делает всё само.',
    parameters: {
      type: 'object',
      properties: {
        item: { type: 'string', description: 'id предмета Minecraft: iron_pickaxe, torch, cobblestone, oak_log…' },
        count: { type: 'number', description: 'Сколько ещё нужно получить (по умолчанию 1)' },
      },
      required: ['item'],
    },
    async run(pal, { item, count = 1 }) {
      count = Math.min(Math.max(1, Math.round(count)), 256);
      const log = [];
      try {
        await obtain(pal, item, count, { log });
      } catch (e) {
        throw new ActionError(`${e.message}${log.length ? ` | Сделано: ${log.slice(-8).join('; ')}` : ''}`);
      }
      const name = String(item).replace(/^minecraft:/, '');
      const inv = invOf(pal);
      const same = Object.entries(inv).filter(([n]) => woodKey(n) === woodKey(name));
      return `Готово: ${same.map(([n, c]) => `${n} ×${c}`).join(', ') || `${name} ×0`}. Шаги: ${log.slice(-10).join('; ') || 'уже было в инвентаре'}`;
    },
  },
];
