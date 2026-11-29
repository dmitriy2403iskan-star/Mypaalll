// Режим стройки «быстро командами»: чертёж → /fill и /setblock. Режим «послойно» — обычный исполнитель (руками, слой за слоем).
// Какой режим — решает настройка agent.buildMode в приложении; нейросеть может переопределить его параметром use_commands.
import { settings } from '../config.js';

export const BUILD_MODES = { layers: 'послойно (руками, как игрок)', commands: 'быстро командами (/fill, /setblock)' };

/** Выбранный режим: явный use_commands из вызова > настройка в приложении > «послойно». */
export function buildMode(args = {}) {
  if (args.use_commands === true) return 'commands';
  if (args.use_commands === false) return 'layers';
  return settings.get().agent?.buildMode === 'commands' ? 'commands' : 'layers';
}

/**
 * Сжимаем одинаковые блоки, идущие подряд по z, в один /fill. spec(op) — строка блока для команды.
 * list — операции с абсолютными x,y,z.
 */
export function compressRuns(list, spec) {
  const sorted = [...list].sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
  const cmds = [];
  let i = 0;
  while (i < sorted.length) {
    const a = sorted[i];
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1].y === a.y && sorted[j + 1].x === a.x && sorted[j + 1].z === sorted[j].z + 1 && spec(sorted[j + 1]) === spec(a)) j++;
    const b = sorted[j];
    cmds.push(i === j ? `setblock ${a.x} ${a.y} ${a.z} ${spec(a)}` : `fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${spec(a)}`);
    i = j + 1;
  }
  return cmds;
}

// куда «смотрит» навесной блок (лестница) в Java: от стены, к которой он прикреплён
const FACING = { '-1,0,0': 'east', '1,0,0': 'west', '0,0,-1': 'south', '0,0,1': 'north' };

/** Команды Java Edition для чертежа. origin — {x,y,z}, ops — относительные операции. */
export function javaCommands(origin, ops) {
  const abs = ops.map((op) => ({ ...op, x: origin.x + op.x, y: origin.y + op.y, z: origin.z + op.z }));
  const digs = abs.filter((o) => o.dig);
  const plain = abs.filter((o) => o.block && !o.attach && !o.bed);
  const attached = abs.filter((o) => o.block && (o.attach || o.bed));
  // сверху вниз копаем, снизу вверх ставим; навесное — последним, когда опоры уже стоят
  const cmds = [...compressRuns(digs, () => 'air').reverse(), ...compressRuns(plain, (o) => o.block)];
  for (const o of attached.sort((a, b) => a.y - b.y)) {
    if (/door$/.test(o.block)) {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ${o.block}[half=lower,facing=south]`);
      cmds.push(`setblock ${o.x} ${o.y + 1} ${o.z} ${o.block}[half=upper,facing=south]`);
    } else if (/bed$/.test(o.block)) {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ${o.block}[part=foot,facing=south]`);
      cmds.push(`setblock ${o.x} ${o.y} ${o.z + 1} ${o.block}[part=head,facing=south]`);
    } else if (o.block === 'ladder' && o.attach) {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ladder[facing=${FACING[o.attach.join(',')] || 'south'}]`);
    } else {
      cmds.push(`setblock ${o.x} ${o.y} ${o.z} ${o.block}`);
    }
  }
  return cmds;
}
