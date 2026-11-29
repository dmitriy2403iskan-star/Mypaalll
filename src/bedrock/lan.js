// Поиск мира Bedrock в локальной сети. Игра может не отвечать на 127.0.0.1, поэтому пробуем сразу
// указанный хост, адреса самого устройства и широковещательные адреса — кто ответит первым.
import os from 'node:os';

const ipToInt = (ip) => ip.split('.').reduce((a, p) => ((a << 8) | Number(p)) >>> 0, 0);
const intToIp = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

export function lanCandidates(host, interfaces) {
  let ifs = interfaces;
  if (!ifs) {
    try { ifs = os.networkInterfaces(); } catch { ifs = {}; } // на части Android список сетей недоступен
  }
  const local = Object.values(ifs).flat().filter((i) => i && (i.family === 'IPv4' || i.family === 4) && !i.internal);
  const out = new Map();
  const add = (address, broadcast) => { if (address && !out.has(address)) out.set(address, { address, broadcast }); };
  add(host, host === '255.255.255.255');
  for (const i of local) add(i.address, false);
  for (const i of local) if (i.netmask) add(intToIp((ipToInt(i.address) | (~ipToInt(i.netmask) >>> 0)) >>> 0), true);
  add('255.255.255.255', true);
  return [...out.values()];
}

/** ping — функция из bedrock-protocol. Возвращает { host, ad } первого ответившего мира. */
export async function findLanWorld({ ping, host, port, timeout = 10_000, interfaces }) {
  const list = lanCandidates(host, interfaces);
  // указанный адрес — первым и отдельно, чтобы не зайти в чужой мир из той же сети
  if (host && host !== '255.255.255.255') {
    try { return { host, ad: await ping({ host, port, timeout: Math.min(timeout, 2500) }) }; } catch { /* ищем дальше */ }
  }
  try {
    return await Promise.any(list.map(async (c) => {
      // на широковещательный адрес умеет слать только NetherNet
      const ad = await ping({ host: c.address, port, timeout, ...(c.broadcast ? { transport: 'nethernet' } : {}) });
      return { host: c.address, ad };
    }));
  } catch (e) {
    // по каждому адресу — что именно не так (вместо «All promises were rejected»)
    const why = (err) => String(err?.errors?.map((x) => x?.message).join(' / ') || err?.message || err).slice(0, 80);
    const details = list.map((c, i) => `${c.address}${c.broadcast ? ' (поиск по сети)' : ''}: ${why(e?.errors?.[i])}`).join('; ');
    throw new Error(`Мир не ответил ни по одному адресу. Проверь: мир открыт для игры по сети, игра на экране (не свёрнута), телефон и бот в одной Wi-Fi. Проверено — ${details}`);
  }
}
