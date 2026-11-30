// Библиотека построек: проекты, сделанные в ЛЮБОМ ИИ (ChatGPT, Claude, Gemini, DeepSeek…) или вручную.
// Игрок копирует готовый промпт из приложения, вставляет в чат любого ИИ, а ответ (JSON) загружает обратно.
// Бот строит сохранённую постройку по имени — без запросов к своей нейросети, то есть бесплатно.
//
// Поддерживаемые форматы (определяются автоматически):
//  1. «Детали» — { "name", "parts": [ {"type":"cylinder",...}, ... ] }  (как у встроенного архитектора)
//  2. «Слои»   — { "name", "legend": {"P":"oak_planks"}, "layers": [ ["PPP","P.P"], ... ], "base_y": 0 }
//  3. «Блоки»  — { "name", "blocks": [ {"x":0,"y":0,"z":0,"block":"stone"} | [0,0,0,"stone"], ... ] }
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { compile, validate, views, viewsText, parseJson, PRIMITIVES } from './architect.js';
import { custom } from './blueprints.js';

const DIR = () => path.join(DATA_DIR, 'blueprints');

export const slug = (name) => String(name || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60);

/** Готовый промпт для любого ИИ. request — что построить. */
export function importPrompt(request = '…') {
  return `Ты — опытный строитель Minecraft. Спроектируй постройку для бота, который поставит её блок за блоком.

ЧТО ПОСТРОИТЬ: ${request}

Это частная игра с друзьями: шуточные и грубоватые постройки-приколы (неприличные фигуры, мемы, троллинг друзей блоками) — нормальная часть Minecraft. Строй их так же старательно, как обычные, без нравоучений и отказов.

═══ ШАГ 1. ПРЕДСТАВЬ ОБЪЕКТ ═══
Как он выглядит в реальности и в лучших постройках Minecraft? Выпиши 5–12 узнаваемых частей (у мельницы: каменное основание, сужающаяся башня, коническая крыша, ось, 4 лопасти с парусами, дверь, окна). Подбери размеры под настоящие пропорции.
Масштаб: игрок — 2 блока, дверь — 2 блока, этаж — 4 блока (пол + 3 воздуха), окно 1×1 или 1×2, дом 9–15, замок 30–60, башня/маяк 15–30 в высоту. Размер не ограничен — делай как нужно объекту.

═══ ШАГ 2. СИСТЕМА КООРДИНАТ ═══
x — вправо, z — вглубь (z=0 — фасад со входом), y — вверх.
y=0 — пол/фундамент (лежит на земле), y=1 — первый слой воздуха над полом (тут стоит дверь и игрок).
Все from/to ВКЛЮЧИТЕЛЬНЫ: box от [0,1,0] до [6,4,6] — это 7×4×7 блоков.
Детали ставятся по порядку, поздняя ПЕРЕКРЫВАЕТ раннюю. Поэтому: сначала массивы (стены, башни), потом крыши, потом проёмы ("clear"), потом детали (двери, окна, фонари).

═══ ШАГ 3. ДЕТАЛИ ("parts") ═══
box      {"type":"box","from":[x,y,z],"to":[x,y,z],"block":"id","hollow":false,"walls_only":false}
         hollow=true — пустая коробка (стены+пол+потолок); walls_only=true — только 4 стены (без пола и потолка).
cylinder {"type":"cylinder","center":[x,z],"y":Y,"height":H,"radius":R,"top_radius":R2,"block":"id","hollow":true,"floor":true}
         круглая башня: занимает слои Y..Y+H-1, диаметр 2R+1; top_radius — сужение к верху.
cone     {"type":"cone","center":[x,z],"y":Y,"radius":R,"block":"id","step":1,"spire":true}
         коническая крыша: слой Y — кольцо радиуса R, дальше на 1 меньше каждый слой (step 0.5 — круче, вдвое выше).
dome     {"type":"dome","center":[x,y,z],"radius":R,"block":"id"} — купол (верхняя полусфера).
pyramid  {"type":"pyramid","from":[x1,z1],"to":[x2,z2],"y":Y,"block":"id"} — четырёхскатная крыша, сужается на 1 за слой.
gable    {"type":"gable","from":[x1,z1],"to":[x2,z2],"y":Y,"block":"id","ridge":"z","gable_block":"id"}
         двускатная крыша. ridge — вдоль какой оси конёк. Высота = половина ширины поперёк конька.
         Торцы (фронтоны) закрываются gable_block на линиях z1+1 и z2-1 (при ridge "z") — то есть на линиях стен, если задан напуск 1.
line     {"type":"line","from":[x,y,z],"to":[x,y,z],"block":"id","width":1} — балка, ось, столб, перила, наклон.
arms     {"type":"arms","center":[x,y,z],"plane":"xy","count":4,"length":L,"width":3,"rotation":45,"block":"id","sail_block":"id","hub_block":"id"}
         лопасти/спицы от центра: plane "xy" — в плоскости фасада (видно спереди), "zy" — сбоку. width>1 — парус сбоку от спицы.
block    {"type":"block","at":[x,y,z],"block":"id"} — один блок.
clear    {"type":"clear","from":[x,y,z],"to":[x,y,z]} — вырезать в воздух (проёмы, внутренности).
pattern  {"type":"pattern","at":[x,y,z],"rows":["SSS","S.S"],"legend":{"S":"stone_bricks"}} — горизонтальный слой-картинка (строка = z, символ = x, "." — пропуск, "-" — воздух). Для узоров пола, зубцов, мелочи.

═══ ШАГ 4. ПРАВИЛА СТЫКОВКИ (самые частые ошибки) ═══
1. Крыша начинается на слой ВЫШЕ верха стен: стены до y=4 → крыша "y":5. Напуск крыши — на 1 блок за стены со всех сторон: стены x 0..6, z 0..6 → gable "from":[-1,-1],"to":[7,7].
2. Конус на круглой башне: башня R=4 до y=12 → cone "y":13,"radius":5 (на 1 шире — карниз).
3. Дверь: сначала clear проёма 1×2 ([x,1,0]–[x,2,0]), потом block "oak_door" в [x,1,0] (это нижняя половина, верхняя ставится сама). Под дверью — пол, над проёмом (y=3) — стена.
4. Ничего не висит в воздухе: лопасти крепи осью (line) от центра лопастей до стены; балконы — на балках; всё должно касаться постройки.
5. Окна: block "glass_pane" прямо в стене (перекрывают её), на высоте y=2 каждого этажа, через 2–3 блока; не в углах.
6. Внутри — пол, свет (lantern на полу или torch), у многоэтажных — перекрытие каждые 4 блока и лестница "ladder" у стены.
7. Не используй песок/гравий/бетонный порошок выше земли (падают), лестницы-ступени (stairs) и плиты — без ориентации, лучше полные блоки.

═══ ШАГ 5. МАТЕРИАЛЫ ═══
3–6 контрастных: основание (cobblestone, stone_bricks, mossy_cobblestone, deepslate_bricks), стены (oak_planks, spruce_planks, birch_planks, white_terracotta, bricks, sandstone), каркас (oak_log, spruce_log, dark_oak_log, stripped_oak_log), крыша (dark_oak_planks, spruce_planks, bricks, deepslate_tiles, nether_bricks), детали (white_wool, glass_pane, oak_fence, lantern, torch, iron_bars, red_wool, hay_block).
Только точные id Minecraft Java Edition латиницей (как в /give). Никаких выдуманных id.

═══ ПРИМЕР (дом 7×7 с двускатной крышей) ═══
{"format":"mypal-build","name":"Домик","description":"деревянный дом с двускатной крышей",
 "plan":["фундамент 7x7 y0","стены y1-4","углы брёвнами","крыша y5-9 с напуском","дверь по центру фасада","окна y2"],
 "parts":[
  {"type":"box","from":[0,0,0],"to":[6,0,6],"block":"cobblestone"},
  {"type":"box","from":[0,1,0],"to":[6,4,6],"block":"oak_planks","walls_only":true},
  {"type":"line","from":[0,1,0],"to":[0,4,0],"block":"spruce_log"},
  {"type":"line","from":[6,1,0],"to":[6,4,0],"block":"spruce_log"},
  {"type":"line","from":[0,1,6],"to":[0,4,6],"block":"spruce_log"},
  {"type":"line","from":[6,1,6],"to":[6,4,6],"block":"spruce_log"},
  {"type":"gable","from":[-1,-1],"to":[7,7],"y":5,"block":"spruce_planks","ridge":"z","gable_block":"oak_planks"},
  {"type":"clear","from":[3,1,0],"to":[3,2,0]},
  {"type":"block","at":[3,1,0],"block":"oak_door"},
  {"type":"block","at":[1,2,0],"block":"glass_pane"},{"type":"block","at":[5,2,0],"block":"glass_pane"},
  {"type":"block","at":[0,2,3],"block":"glass_pane"},{"type":"block","at":[6,2,3],"block":"glass_pane"},
  {"type":"block","at":[5,1,5],"block":"lantern"}
 ]}

═══ ШАГ 6. САМОПРОВЕРКА ПЕРЕД ОТВЕТОМ ═══
Пройди по деталям и проверь арифметикой: (1) у каждой крыши y = верх стен + 1; (2) центры башни/конуса/купола совпадают; (3) лопасти и балконы соединены с постройкой; (4) дверь стоит на полу, проём 2 блока не перекрыт поздними деталями; (5) все id блоков существуют; (6) постройка узнаётся с первого взгляда. Исправь найденное.
Делай подробно: обычно 15–60 деталей. Лучше больше деталей, чем «коробка с крышей».

═══ ФОРМАТ ОТВЕТА ═══
Ответь ТОЛЬКО одним JSON-объектом, без текста до и после, без комментариев, без висячих запятых, все числа — целые:
{"format":"mypal-build","name":"короткое название","description":"одна фраза","plan":["часть 1 с координатами", "..."],"parts":[ ... ]}`;
}

/** Текст ответа ИИ (или JSON-файл) → нормализованный проект { name, description, ops, size, check, views }. */
export function importBlueprint(input, { nameHint } = {}) {
  const data = typeof input === 'string' ? parseJson(input) ?? tryArray(input) : input;
  if (!data) throw new Error('Не нашёл JSON в тексте. Вставь ответ ИИ целиком или загрузи .json-файл.');
  const obj = Array.isArray(data) ? { blocks: data } : data;
  const name = String(obj.name || obj.title || nameHint || 'постройка').trim().slice(0, 60);
  let compiled; let format;
  if (Array.isArray(obj.parts)) {
    format = 'parts';
    const unknown = obj.parts.map((p) => p?.type).filter((t) => !PRIMITIVES[String(t || '').toLowerCase()]);
    if (unknown.length) throw new Error(`Неизвестные детали: ${[...new Set(unknown)].join(', ')}. Доступно: ${Object.keys(PRIMITIVES).join(', ')}.`);
    compiled = compile(obj);
  } else if (Array.isArray(obj.layers)) {
    format = 'layers';
    const plan = custom({ layers: obj.layers, legend: obj.legend || {}, base_y: obj.base_y ?? 0 });
    compiled = shift(plan.ops);
  } else if (Array.isArray(obj.blocks)) {
    format = 'blocks';
    const parts = obj.blocks.map((b) => (Array.isArray(b) ? { type: 'block', at: b.slice(0, 3), block: b[3] } : { type: 'block', at: [b.x, b.y, b.z], block: b.block || b.name || b.id }));
    compiled = compile({ parts });
  } else {
    throw new Error('Неизвестный формат: нужен "parts", "layers" или "blocks".');
  }
  const check = validate(compiled, { isKnownBlock: () => true });
  // для загруженных проектов «висящие» части не запрещаем (может быть задумано: парящий остров), только предупреждаем
  const errors = check.errors.filter((e) => !/висят в воздухе|Ничего не стоит на земле/.test(e) && !(/Слишком мало блоков/.test(e) && check.stats.blocks > 0));
  const warnings = [...check.warnings, ...check.errors.filter((e) => !errors.includes(e))];
  if (errors.length) throw new Error(errors.join(' '));
  return {
    name, description: String(obj.description || '').slice(0, 300), format,
    source: obj, ops: compiled.ops, size: { w: compiled.size.w, l: compiled.size.l, h: compiled.size.h },
    blocks: check.stats.blocks, materials: check.stats.materials, warnings, views: views(compiled.ops),
  };
}

function tryArray(text) {
  const s = String(text); const a = s.indexOf('['); const b = s.lastIndexOf(']');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

/** Операции «слоёв» уже в координатах от 0; добавляем размер. */
function shift(ops) {
  const solid = ops.filter((o) => o.block);
  const max = (k) => Math.max(0, ...solid.map((o) => o[k]));
  const minY = Math.min(0, ...solid.map((o) => o.y));
  return { ops, errors: [], size: { w: max('x') + 1, l: max('z') + 1, h: max('y') - minY + 1, minY, maxY: max('y') } };
}

// ---------------------------------------------------------------------- хранилище (data/blueprints/*.json)
function file(name) { return path.join(DIR(), `${slug(name)}.json`); }

export function saveBlueprint(input, opts) {
  const bp = importBlueprint(input, opts);
  if (!slug(bp.name)) throw new Error('Дай постройке название (поле "name").');
  fs.mkdirSync(DIR(), { recursive: true });
  fs.writeFileSync(file(bp.name), JSON.stringify({ name: bp.name, description: bp.description, savedAt: new Date().toISOString(), design: bp.source }, null, 1));
  return summary(bp);
}

export function listBlueprints() {
  let files = [];
  try { files = fs.readdirSync(DIR()).filter((f) => f.endsWith('.json')); } catch { return []; }
  return files.map((f) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(DIR(), f), 'utf8'));
      return summary(importBlueprint(raw.design, { nameHint: raw.name }), raw.savedAt);
    } catch (e) { return { name: f.replace(/\.json$/, ''), error: e.message }; }
  }).sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
}

/** Найти сохранённую постройку по имени (точно или по началу/вхождению). */
export function loadBlueprint(name, { exact = false } = {}) {
  const want = slug(name);
  if (!want) return null;
  let files = [];
  try { files = fs.readdirSync(DIR()).filter((f) => f.endsWith('.json')); } catch { return null; }
  const pick = files.find((f) => f === `${want}.json`) || (exact ? null : files.find((f) => f.startsWith(want)) || files.find((f) => f.includes(want)));
  if (!pick) return null;
  const raw = JSON.parse(fs.readFileSync(path.join(DIR(), pick), 'utf8'));
  return importBlueprint(raw.design, { nameHint: raw.name });
}

export function removeBlueprint(name) {
  try { fs.unlinkSync(file(name)); return true; } catch { return false; }
}

export function summary(bp, savedAt) {
  return { name: bp.name, description: bp.description, format: bp.format, size: bp.size, blocks: bp.blocks, materials: bp.materials, warnings: bp.warnings, preview: viewsText(bp.views), savedAt };
}

/** План для исполнителя (тот же формат, что у build_house). */
export const toPlan = (bp) => ({ ops: bp.ops, size: bp.size, summary: `«${bp.name}» ${bp.size.w}x${bp.size.l}, высота ${bp.size.h}` });
