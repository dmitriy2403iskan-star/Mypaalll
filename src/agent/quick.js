import { loadBlueprint } from '../building/library.js';
// Быстрые команды без нейросети: частые фразы («иди сюда», «за мной», «убей зомби», «поешь»…) разбираются кодом.
// Ноль токенов и мгновенный ответ — нейросеть зовём только для того, что правда требует подумать.

const MOBS = {
  зомби: 'zombie', скелет: 'skeleton', паук: 'spider', крипер: 'creeper', эндермен: 'enderman', ведьм: 'witch', слизень: 'slime', слизн: 'slime',
  утопленник: 'drowned', кадавр: 'husk', фантом: 'phantom', разбойник: 'pillager', корову: 'cow', коров: 'cow', свинью: 'pig', свин: 'pig',
  овцу: 'sheep', овц: 'sheep', курицу: 'chicken', куриц: 'chicken', кролик: 'rabbit', лошад: 'horse', чешуйниц: 'silverfish',
  zombie: 'zombie', skeleton: 'skeleton', spider: 'spider', creeper: 'creeper', cow: 'cow', pig: 'pig', sheep: 'sheep', chicken: 'chicken',
};
const ALL_HOSTILE = /^(мобов|монстров|врагов|всех|всех мобов|всех монстров|враждебных|hostiles?|mobs)$/;

const RULES = [
  [/^(иди|подойди|беги|давай)?\s*(сюда|ко мне)$/, (from) => ({ action: 'go_to_player', args: { player: from } })],
  [/^((иди|пойдём|пойдем|пошли|давай|идём|идем)\s+)?(за мной|со мной)$|^следуй( за мной)?$|^follow me$/, (from) => ({ action: 'follow_player', args: { player: from } })],
  [/^(охраняй|защищай)( меня)?$/, (from) => ({ action: 'guard', args: { player: from } })],
  [/^(поешь|покушай|ешь|поесть|съешь что-?нибудь)$/, () => ({ action: 'eat', args: {} })],
  [/^((иди|ложись|пора)\s+)?(спать|поспи)$/, () => ({ action: 'sleep_in_bed', args: {} })],
  [/^(подбери|собери|подними)\s+(всё|все|дроп|вещи|предметы|лут)$|^подбери$/, () => ({ action: 'pickup_items', args: {} })],
  [/^(собери|убери|сними)\s+(урожай|грядки|пшеницу|морковь|картошку|картофель|свеклу)$/, () => ({ action: 'harvest_crops', args: {} })],
  [/^(убей|бей|атакуй|убивай|мочи|kill|attack)\s+(.+)$/, (from, m, pal) => {
    const what = m[2].trim();
    if (ALL_HOSTILE.test(what)) {
      return pal.edition === 'bedrock' ? { action: 'clear_hostiles', args: { player: from } } : { action: 'attack', args: { target: 'hostile' } };
    }
    if (what.split(/\s+/).length > 2) return null;
    const key = Object.keys(MOBS).find((k) => what.startsWith(k));
    return key ? { action: 'attack', args: { target: MOBS[key] } } : null;
  }],
];

/** Разобрать фразу: { action, args } или { reply } (ответ без действий), или null — нужна нейросеть. */
export function quickCommand(text, from, pal) {
  const t = String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[!.,?]+$/g, '').replace(/\s+/g, ' ').trim()
    .replace(/^(пожалуйста|плиз|ну)\s+/, '').replace(/\s+(пожалуйста|плиз)$/, '');
  if (!t || t.length > 40) return null;
  for (const [re, make] of RULES) {
    const m = t.match(re);
    if (m) { const r = make(from, m, pal); if (r) return r; }
  }
  // «построй мельницу» — если такая постройка есть в библиотеке, строим её без нейросети
  const b = t.match(/^(построй|постройте|поставь|собери)\s+(.+)$/);
  if (b) { try { const bp = loadBlueprint(b[2], { exact: true }); if (bp) return { action: 'build_saved', args: { name: bp.name } }; } catch { /* битый файл — пусть решает нейросеть */ } }
  const s = pal?.snapshot?.();
  if (s && /^(что у тебя есть|что в инвентаре|инвентарь|покажи инвентарь|что у тебя)$/.test(t)) {
    const inv = Object.entries(s.inventory || {});
    return { reply: inv.length ? `У меня: ${inv.slice(0, 20).map(([k, v]) => `${k}×${v}`).join(', ')}` : 'Инвентарь пуст.' };
  }
  if (s && /^(как ты|как здоровье|здоровье|сколько хп|ты как)$/.test(t)) {
    return { reply: `Здоровье ${s.health}/20, сытость ${s.food}/20.` };
  }
  if (s && /^(где ты|координаты|твои координаты)$/.test(t)) {
    return { reply: `Я на ${s.position.x} ${s.position.y} ${s.position.z}.` };
  }
  return null;
}
