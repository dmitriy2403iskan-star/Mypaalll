// Добыть всё нужное для постройки (или списка предметов) одним действием — как игрок:
// считает цепочку (брёвна → доски → палки/двери, песок → стекло → панели, камень → булыжник),
// добывает сырьё, крафтит и плавит по порядку. Нейросети не нужно вызывать десятки инструментов — экономия токенов.
import { ActionError } from '../actions/util.js';
import { fmt } from '../building/executor.js';
import { collectBlocks, craftItem, smeltItem, findBlocksNear, bedrockNames } from './handsActions.js';

const ORE_DROPS = { coal: 'coal', raw_iron: 'iron', raw_gold: 'gold', raw_copper: 'copper', diamond: 'diamond', emerald: 'emerald', lapis_lazuli: 'lapis', redstone: 'redstone' };

/** Из какого блока добывать предмет. null — руками не добыть (мобы, торговля). */
function sourceBlock(item) {
  if (ORE_DROPS[item]) return ORE_DROPS[item];
  if (/(_log|_stem)$|^log2?$/.test(item)) return item;
  if (item === 'clay_ball') return 'clay';
  if (item === 'flint') return 'gravel';
  if (/^(cobblestone|stone|dirt|sand|red_sand|gravel|clay|cobbled_deepslate|snowball|ice|netherrack|andesite|diorite|granite|mud|moss_block|pumpkin|melon_block|cactus|reeds|sugar_cane|bamboo)$/.test(item)) return item;
  if (/(_leaves|_sapling|_wool|string|leather|feather|bone|gunpowder|egg|ink_sac|ender_pearl|slime_ball|blaze_rod)$|^(string|leather|feather|bone|gunpowder)$/.test(item)) return null;
  return item;
}

/** Сколько предмета есть (с учётом имён этой версии Bedrock). */
const have = (body, item) => Math.max(...bedrockNames(body, item).map((n) => body.inventory.count(n)), 0);

export async function gatherMaterials(pal, wanted) {
  const body = pal.bot;
  if (body.gameMode === 'creative') return 'В креативе ничего добывать не нужно — материалы возьму из меню при стройке.';
  const needs = Object.entries(wanted).filter(([, n]) => n > 0);
  if (!needs.length) return 'Всего хватает — добывать нечего.';
  const rdb = pal.recipes();
  // общий план по всем предметам с учётом инвентаря (Java-имена справочника ≈ Bedrock)
  const inv = { ...body.inventory.summary() };
  for (const [k, v] of Object.entries(inv)) if (k === 'planks') inv.oak_planks = (inv.oak_planks || 0) + v;
  const plan = { gather: {}, steps: [], notes: [] };
  const stations = [];
  if (!findBlocksNear(body, 'crafting_table', 24, 1).length && !inv.crafting_table) stations.push(['oak_planks', 4]); // на верстак (craft_item поставит его сам из любых досок)
  for (const [item, n] of [...stations, ...needs]) {
    const name = String(item).replace(/^minecraft:/, '');
    if (!rdb.exists(name)) { plan.gather[name] = (plan.gather[name] || 0) + n; continue; }
    rdb._need(name, n, inv, plan, new Set(), 0);
  }
  const smelts = plan.steps.filter((st) => st.action === 'smelt');
  if (smelts.length) {
    // печь и топливо: печь из 8 булыжника, топливо — брёвна (1 бревно ≈ 1.5 переплавки), если нет угля
    if (!findBlocksNear(body, 'furnace', 24, 1).length && !inv.furnace) { plan.steps.unshift({ action: 'craft', item: 'furnace', count: 1 }); plan.gather.cobblestone = (plan.gather.cobblestone || 0) + 8; }
    const total = smelts.reduce((sum, st) => sum + st.count, 0);
    if (!(inv.coal || inv.charcoal)) { const logKey = Object.keys(plan.gather).find((k) => /_log$/.test(k)) || 'oak_log'; plan.gather[logKey] = (plan.gather[logKey] || 0) + Math.ceil(total / 1.5); }
  }

  const got = {}; const problems = [];
  // 1. добыча сырья — по порядку, ближайшее первым делом (брёвна, камень, песок…)
  for (const [item, n] of Object.entries(plan.gather)) {
    if (pal.interrupted) break;
    const block = sourceBlock(item);
    if (!block) { problems.push(`${item} ×${n} руками не добыть (мобы/торговля)`); continue; }
    const target = have(body, item) + n;
    for (let tries = 0; tries < 6 && have(body, item) < target && !pal.interrupted; tries++) {
      const left = target - have(body, item);
      try {
        await collectBlocks(pal, block, Math.min(64, left));
      } catch (e) {
        // нужной породы дерева рядом нет — беру любые брёвна (доски потом скрафтятся из них)
        if (/_log$/.test(item) && !/^log$/.test(block)) {
          try { await collectBlocks(pal, 'log', Math.min(64, left)); continue; } catch { /* */ }
        }
        problems.push(`${item}: ${e.message}`);
        break;
      }
    }
    got[item] = Math.max(0, have(body, item) - (target - n));
  }
  // 2. крафт и плавка по цепочке
  const made = []; const substituted = new Set();
  for (const st of plan.steps) {
    if (pal.interrupted) break;
    try {
      if (st.action === 'smelt') {
        const src = Object.keys(st.from || {})[0];
        if (src) { await smeltItem(pal, bedrockNames(body, src).find((x) => body.inventory.count(x)) || src, st.count); made.push(`${st.item} ×${st.count}`); }
      } else {
        // доски нужной породы, а брёвна другие — крафтим из того, что есть
        let item = st.item;
        if (/_planks$/.test(item) && !body.inventory.count(item.replace('_planks', '_log'))) {
          const log = Object.keys(body.inventory.summary()).find((x) => /(_log|_stem)$|^log2?$/.test(x));
          if (log) item = /^log2?$/.test(log) ? 'planks' : log.replace(/_(log|stem)$/, '_planks');
        }
        if (item !== st.item) substituted.add(`${st.item} → ${item}`);
        await craftItem(pal, item, st.count);
        made.push(`${item} ×${st.count}`);
      }
    } catch (e) { problems.push(`${st.item}: ${e.message}`); }
  }
  try { body.crafting?.closeWindow(); } catch { /* */ }
  const stillMissing = {};
  for (const [item, n] of needs) { const h = have(body, item); if (h < n) stillMissing[item] = n - h; }
  pal.lastBuildNeeds = Object.keys(stillMissing).length ? { ...(pal.lastBuildNeeds || {}), missing: stillMissing } : null;
  const parts = [`Добыл: ${fmt(got) || 'ничего'}.`];
  if (made.length) parts.push(`Скрафтил/переплавил: ${made.join(', ')}.`);
  parts.push(Object.keys(stillMissing).length ? `Ещё не хватает: ${fmt(stillMissing)}.` : 'Всё для постройки собрано — можно строить.');
  if (substituted.size) parts.push(`Нужной породы дерева рядом не было, взял другую (${[...substituted].join(', ')}) — строй из неё (замени материал в параметрах постройки).`);
  if (problems.length) parts.push(`Проблемы: ${problems.slice(0, 3).join('; ')}`);
  if (!Object.keys(got).length && !made.length && Object.keys(stillMissing).length) throw new ActionError(parts.join(' '));
  return parts.join(' ');
}
