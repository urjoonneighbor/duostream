// Смена ролей во время сеанса.
//
// «Место» (seat) и «роль» — разные вещи. Место — это вход на сигнальный сервер: 'streamer' — тот, кто держит
// сервер и пробросил порты, 'viewer' — тот, кто к нему подключился. Место занимается при подключении и до
// отключения не меняется: сервер различает по нему участников и проверяет подписи сигналов. Роль — кто сейчас
// показывает экран; она меняется сколько угодно раз.
//
// Обе стороны хранят только счётчик смен: чётный — показывает место 'streamer', нечётный — 'viewer'. Решение
// «поменялись» — это счётчик + 1 в сигнале presence. Побеждает больший счётчик, поэтому потерянный при обрыве
// сигнал не разводит роли: после переподключения стороны обмениваются счётчиками и сходятся.
import type { Role } from '../../shared/config';

export const OTHER_ROLE: Record<Role, Role> = { streamer: 'viewer', viewer: 'streamer' };

/** Роль того, кто занимает место seat, после swaps смен */
export const roleAfter = (seat: Role, swaps: number): Role => (swaps % 2 ? OTHER_ROLE[seat] : seat);

/**
 * Поле roles сигнала presence. Старые версии его не присылают (и не замечают) — по нему и видно,
 * умеет ли собеседник меняться ролями.
 */
export interface RolesInfo {
  /** Подключение отправителя: новое при каждом «Подключиться», переживает обрывы связи */
  id: string;
  /** Для какой пары подключений (место streamer, место viewer) действует счётчик */
  pair: [string, string] | null;
  swaps: number;
}

export function parseRoles(value: unknown): RolesInfo | null {
  const v = value as Partial<RolesInfo> | null | undefined;
  if (!v || typeof v.id !== 'string' || !v.id || v.id.length > 64) return null;
  if (!Number.isSafeInteger(v.swaps) || v.swaps! < 0) return null;
  const pair = Array.isArray(v.pair) && v.pair.length === 2 && v.pair.every((p) => typeof p === 'string') ? v.pair : null;
  return { id: v.id, pair, swaps: v.swaps! };
}

/**
 * Общий счётчик смен по своему и чужому состоянию. Счётчик другой пары не действует: собеседник отключился
 * и подключился заново (или это другой человек) — роли снова те, что выбраны при подключении.
 */
export function reconcileRoles(seat: Role, mine: RolesInfo, peer: RolesInfo): { pair: [string, string]; swaps: number } {
  const pair: [string, string] = seat === 'streamer' ? [mine.id, peer.id] : [peer.id, mine.id];
  const valid = [mine, peer].filter((r) => r.pair?.[0] === pair[0] && r.pair[1] === pair[1]);
  return { pair, swaps: Math.max(0, ...valid.map((r) => r.swaps)) };
}
