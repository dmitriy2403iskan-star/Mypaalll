// Связка архитектора с агентом: вызывает нейросеть, сообщает игроку о ходе работы и запоминает готовый проект,
// чтобы dry_run (подсчёт материалов) и сама стройка шли по ОДНОМУ и тому же плану.
import { chat } from '../llm/router.js';
import { designBuilding, designReport } from './architect.js';

const keyOf = (a) => [a.request, a.size, a.materials].map((s) => String(s || '').trim().toLowerCase()).join('|');

export const DESIGN_PARAMS = {
  request: { type: 'string', description: 'Что построить — словами игрока, с деталями: «ветряная мельница с каменным основанием», «маяк у воды», «средневековая башня с зубцами»' },
  size: { type: 'string', enum: ['small', 'medium', 'large'], description: 'Размер, если игрок сказал (маленькая/большая)' },
  materials: { type: 'string', description: 'Пожелания по материалам, если есть («из камня», «тёмное дерево»)' },
  redesign: { type: 'boolean', description: 'true — спроектировать заново (игроку не понравился прошлый вариант)' },
  notes: { type: 'string', description: 'Замечания игрока к прошлому варианту — учесть при перепроектировании' },
};

export const DESIGN_DESCRIPTION = `Построить ЛЮБУЮ постройку по описанию словами: мельница, маяк, замок, башня, храм, мост, корабль, фонтан, ферма, статуя, необычный дом…
Как работает: сначала я проектирую постройку в голове (какие у объекта узнаваемые части, пропорции, материалы), потом сверяю проект с реальностью
(проверка, что ничего не висит в воздухе, и рецензия видов спереди/сбоку/сверху — похоже ли это на то, что просили), исправляю, и только потом строю.
Передай просьбу игрока в request как есть, с подробностями. Не рисуй чертёж сам. Проект запоминается: dry_run=true покажет план и материалы, следующий вызов с тем же request построит именно его.`;

/** Проект по просьбе (из памяти, если уже проектировали). */
export async function designFor(pal, args) {
  pal._designs ||= new Map();
  const key = keyOf(args);
  if (!args.redesign && pal._designs.has(key)) return pal._designs.get(key);
  const provider = pal.profile?.provider || undefined;
  // Java: точный список блоков версии сервера; Bedrock: имена в чертежах — Java-шные, их сверяем по minecraft-data
  const registry = pal.edition === 'bedrock' ? null : pal.bot?.registry?.blocksByName;
  pal.say?.(`Продумываю проект: ${String(args.request).slice(0, 80)}…`);
  const d = await designBuilding({
    request: args.request,
    size: args.size,
    materials: args.materials,
    notes: args.notes,
    chat: (o) => chat({ provider, ...o }),
    isKnownBlock: registry ? (b) => Boolean(registry[b]) : undefined,
    onProgress: (s) => pal.log?.('thinking', `архитектор: ${s}`),
  });
  pal.log?.('result', `архитектор: ${d.log.join('; ')}`);
  pal._designs.set(key, d);
  if (pal._designs.size > 10) pal._designs.delete(pal._designs.keys().next().value);
  return d;
}

export { designReport };
