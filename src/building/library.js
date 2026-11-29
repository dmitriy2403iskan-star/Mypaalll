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
const MAX_BLOCKS = 20000;

export const slug = (name) => String(name || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60);

/** Готовый промпт для любого ИИ. request — что построить. */
export function importPrompt(request = '…') {
  return `Ты — архитектор построек Minecraft. Спроектируй: ${request}

Работай так:
1. Представь объект в реальности: из каких узнаваемых частей он состоит, их пропорции и материалы. Масштаб Minecraft: игрок 2 блока ростом, дверь 2 блока, этаж 4 блока, дом 7–15 блоков, башни 12–25 в высоту.
2. Проверь проект: ничего не висит в воздухе (всё стоит на земле или соединено с постройкой), есть вход (дверь с проёмом 2 блока), крыша, окна, пропорции как у настоящего объекта.
3. Ответь ОДНИМ блоком JSON (без пояснений вокруг) в формате ниже.

Координаты: x — вправо, z — вглубь (z=0 — фасад со входом), y — вверх, y=0 — первый слой на земле.
Блоки — только точные id Minecraft Java: oak_planks, spruce_log, cobblestone, stone_bricks, white_wool, glass_pane, oak_door, lantern, oak_fence и т.п.
Поздняя деталь перекрывает раннюю (так вырезают проёмы и окна). Блок "air" — пустота.

Детали ("parts"):
- {"type":"box","from":[x,y,z],"to":[x,y,z],"block":"...","hollow":false,"walls_only":false} — параллелепипед (hollow — полый, walls_only — только стены)
- {"type":"cylinder","center":[x,z],"y":0,"height":10,"radius":4,"top_radius":3,"block":"...","hollow":true,"floor":true} — круглая башня
- {"type":"cone","center":[x,z],"y":10,"radius":5,"block":"...","spire":true} — коническая крыша
- {"type":"dome","center":[x,y,z],"radius":4,"block":"..."} — купол
- {"type":"pyramid","from":[x,z],"to":[x,z],"y":8,"block":"..."} — четырёхскатная крыша
- {"type":"gable","from":[x,z],"to":[x,z],"y":8,"block":"...","ridge":"x"|"z","gable_block":"..."} — двускатная крыша
- {"type":"line","from":[x,y,z],"to":[x,y,z],"block":"...","width":1} — балка, ось, опора
- {"type":"arms","center":[x,y,z],"plane":"xy","count":4,"length":7,"width":3,"rotation":45,"block":"...","sail_block":"...","hub_block":"..."} — лопасти (мельница, колесо)
- {"type":"block","at":[x,y,z],"block":"..."} — один блок (дверь — нижняя половина, над ней пусто)
- {"type":"clear","from":[x,y,z],"to":[x,y,z]} — вырезать
- {"type":"pattern","at":[x,y,z],"rows":["PPP","P.P"],"legend":{"P":"oak_planks"}} — горизонтальный слой-картинка для мелких деталей

Формат ответа:
{"format":"mypal-build","name":"короткое название","description":"что это","parts":[ ... ]}

Размер — до 40x40 по земле и до 45 в высоту.`;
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
    if (obj.blocks.length > MAX_BLOCKS) throw new Error(`Слишком много блоков (${obj.blocks.length} > ${MAX_BLOCKS}).`);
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
