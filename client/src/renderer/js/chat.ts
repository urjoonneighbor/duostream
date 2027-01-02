// Чат и передача файлов любого размера — напрямую P2P, каналами данных той же WebRTC-сессии.
//
// Канал «chat» (JSON): сообщения и управление передачей. Канал «file» (двоичный): куски по 64 КБ
// с заголовком [id передачи: uint32][смещение: float64]. Файл читается с диска кусками (File.slice)
// и так же кусками пишется у получателя (src/main/downloads.ts) — в память целиком не грузится.
//
// Сессию WebRTC приложение иногда пересоздаёт (рост окна трансляции, смена кодека, обрыв сети).
// Передачи это переживают: на новых каналах получатель сообщает, сколько байт у него уже есть
// (file-accept с offset), и отправитель продолжает с этого места. Текст, набранный без связи,
// уходит, как только каналы откроются.
//
// Картинки до 25 МБ (скриншоты) показываются в чате миниатюрой: у отправителя — из самого файла,
// у получателя — из пришедших кусков. Такие картинки получатель принимает сам, без «Принять», — как
// в мессенджерах — и держит только в памяти: в «Загрузки» картинка попадает кнопкой «Сохранить»,
// иначе поток скриншотов засыпал бы папку. Остальные файлы ждут согласия и пишутся сразу на диск.

const CHUNK = 64 * 1024;
const HEADER = 12;
const HIGH_WATER = 4 * 1024 * 1024; // не держать в очереди канала больше 4 МБ
const LOW_WATER = 1024 * 1024;

const PREVIEW_MAX = 25 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

import { Emitter } from './events.ts';
import { parseSegment, type DrawSegment } from './draw.ts';
import { builtinSound } from './sounds.ts';
import { AvatarSync } from './avatar-sync.ts';
import { ReactionSync } from './reaction-sync.ts';
import { RateWindow, REACTIONS_PER_PERSON, isCustomReactionKey, isReactionKey } from './reactions.ts';
import type { PeerSession } from './peer.ts';
import type { LinkPreview } from '../../shared/duo-api';

/** Кто поставил реакцию: участников двое, счётчик — 1 или 2 */
export interface ReactionMarks {
  me: boolean;
  peer: boolean;
}

export type TransferStatus = 'offered' | 'sending' | 'finishing' | 'receiving' | 'done' | 'rejected' | 'cancelled' | 'error';

export interface MessageItem {
  kind: 'msg';
  id: number;
  mine: boolean;
  text: string;
  ts: number;
  pending?: boolean;
  /** Карточка первой ссылки в тексте */
  preview?: LinkPreview;
  /** Реакции: ключ → кто поставил, в порядке появления */
  reactions?: Map<string, ReactionMarks>;
}

/** Передача файла — входящая или исходящая */
export interface Transfer {
  kind: 'file';
  id: number;
  mine: boolean;
  name: string;
  size: number;
  status: TransferStatus;
  ts: number;
  pending?: boolean;
  sent: number;
  received: number;
  /** Реакции: ключ → кто поставил, в порядке появления */
  reactions?: Map<string, ReactionMarks>;
  /** Скорость, байт/с */
  speed: number;
  speedMark: { at: number; bytes: number };
  error?: string;
  /** Миниатюра картинки (blob:) */
  preview?: string | null;
  /** Под спойлером: миниатюра скрыта, пока по ней не щёлкнут */
  spoiler?: boolean;
  /** Входящая картинка: её MIME и то, что её приняли без «Принять» */
  imageType?: string | null;
  auto?: boolean;
  /** Файл на диске: принятый в «Загрузки» или сохранённый кнопкой «Сохранить» */
  path?: string;
  /** Идёт «Сохранить» */
  saving?: boolean;
  // отправка
  file?: File;
  token?: object | null;
  readId?: number | null;
  // приём
  fileId?: number;
  writing?: Promise<void>;
  chunks?: ArrayBuffer[] | null;
  /** Принятая картинка — только в памяти, пока её не сохранят */
  blob?: Blob | null;
}

export type ChatItem = MessageItem | Transfer;

/** Управляющие сообщения канала «chat» */
type Control =
  | { t: 'msg'; id: number; text: string; ts: number }
  | { t: 'msg-preview'; id: number; preview: unknown }
  | { t: 'msg-delete'; id: number }
  | { t: 'msg-delete-many'; ids: number[] }
  | { t: 'reaction'; id: number; key: string; on: boolean }
  | { t: 'file-offer'; id: number; name: string; size: number; spoiler?: boolean }
  | { t: 'file-accept'; id: number; offset: number }
  | { t: 'file-reject'; id: number }
  | { t: 'file-cancel'; id: number }
  | { t: 'file-received'; id: number };

type Channels = { chat: RTCDataChannel; file: RTCDataChannel };

/** Спойлер в тексте: ||скрытое|| (как в Discord); может занимать несколько строк */
export const SPOILER_PATTERN = /\|\|([\s\S]+?)\|\|/g;

/** Текст без содержимого спойлеров — для уведомлений, оверлея и карточки ссылки */
export function hideSpoilers(text: string): string {
  return text.replace(SPOILER_PATTERN, '▒▒▒');
}

/** Ссылки в тексте сообщения (без завершающих знаков препинания) */
export const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'«»]+[^\s<>"'«».,;:!?)\]}]/gi;

const MAX_PREVIEW_IMAGE = 200_000; // символов data: URL — сообщение канала не больше 256 КБ

/** Карточка от собеседника: только ожидаемые поля разумной длины, ссылка http(s), картинка — JPEG data: URL */
function sanitizePreview(raw: unknown): LinkPreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const url = text(p.url, 2048);
  const title = text(p.title, 300);
  if (!url || !/^https?:\/\//i.test(url) || !title) return null;
  const image =
    typeof p.image === 'string' && p.image.length <= MAX_PREVIEW_IMAGE && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(p.image)
      ? p.image
      : undefined;
  return { url, title, site: text(p.site, 100), description: text(p.description, 400), image, video: p.video === true };
}

const randomId = () => crypto.getRandomValues(new Uint32Array(1))[0];

/** MIME картинки, которую показываем миниатюрой, по имени и размеру; иначе null */
export function previewType(name: string, size: number): string | null {
  const ext = /\.(\w+)$/.exec(String(name))?.[1]?.toLowerCase() ?? '';
  return size > 0 && size <= PREVIEW_MAX ? (IMAGE_TYPES[ext] ?? null) : null;
}

const STREAM_REACTIONS_PER_SECOND = 5;
const SOUNDS_PER_SECOND = 3;
const PEER_REACTIONS = 40; // реакций на сообщения за PEER_REACTIONS_MS; что не вошло при сбросе очереди, догонит reaction-state
const PEER_REACTIONS_MS = 5000;
const PEER_REACTION_STATES = 6; // сводок за PEER_REACTIONS_MS: честный собеседник шлёт одну на каждое открытие каналов
const DELETE_BATCH = 500; // id в одном msg-delete-many: больше получатель отбрасывает
const SAVE_CHUNK = 1 << 20; // «Сохранить» пишет картинку из памяти кусками по 1 МБ
const IN_FLIGHT: TransferStatus[] = ['offered', 'sending', 'finishing', 'receiving'];
const REACTION_STATE_ITEMS = 200; // сообщений в сводке: она не больше 256 КБ — предела сообщения канала

export interface ChatEvents {
  change: { item: ChatItem | null };
  /** Сообщение или файл удалены — своим действием или собеседником */
  remove: { item: ChatItem };
  /** Сообщение для пользователя: файл не нашёлся, не удалось сохранить */
  notice: { text: string; tone: 'warn' | 'error' };
  /**
   * Реакцию на сообщение поставили или сняли.
   * silent — состояние догнали при новом открытии каналов: без звука, анимации и уведомления
   */
  reaction: { item: ChatItem; key: string; who: 'me' | 'peer'; on: boolean; silent: boolean };
  'stream-reaction': { key: string; who: 'me' | 'peer' };
  /** Собеседник рисует поверх трансляции */
  draw: DrawSegment;
  /** Рисунок стёрли: id линии или null — весь */
  'draw-erase': { id: number | null };
  /** Звуковая панель: встроенный звук ('s:…') или hash своего */
  sound: { key: string; who: 'me' | 'peer' };
}

export class Chat extends Emitter<ChatEvents> {
  /** Сообщения и передачи по порядку */
  readonly items: ChatItem[] = [];
  private readonly transfers = new Map<number, Transfer>(); // входящие и исходящие
  private outbox: Control[] = []; // сообщения, набранные без связи
  private channels: Channels | null = null; // когда оба открыты
  session: PeerSession | null = null;
  /** Аватарки ходят по этому же каналу (js/avatar-sync.ts) */
  readonly avatars = new AvatarSync();
  /** Свои реакции ходят по этому же каналу (js/reaction-sync.ts) */
  readonly reactions = new ReactionSync();
  /** id чужого, удалённого у себя или самим собеседником: повтор того же сообщения или файла после переподключения его не вернёт */
  private readonly gone = new Set<number>();
  /** Сообщения, на которых мы меняли реакции: их итог уходит сводкой при открытии каналов; порядок — от давних к свежим */
  private readonly reactedItems = new Set<number>();
  private readonly peerReactionRate = new RateWindow(PEER_REACTIONS, PEER_REACTIONS_MS);
  private readonly peerReactionStateRate = new RateWindow(PEER_REACTION_STATES, PEER_REACTIONS_MS);
  private readonly peerStreamRate = new RateWindow(STREAM_REACTIONS_PER_SECOND, 1000);
  private readonly peerSoundRate = new RateWindow(SOUNDS_PER_SECOND, 1000);
  private readonly ownSoundRate = new RateWindow(SOUNDS_PER_SECOND, 1000);
  private readonly peerDrawRate = new RateWindow(100, 1000);
  private readonly ownStreamRate = new RateWindow(STREAM_REACTIONS_PER_SECOND, 1000);

  get connected(): boolean {
    return Boolean(this.channels);
  }

  private changed(item: ChatItem | null = null): void {
    // Удалённое могло ещё дорабатывать (запись, создание файла): интерфейс не должен его вернуть
    if (item && !this.items.includes(item)) return;
    this.emit('change', { item });
  }

  // ---------------- каналы ----------------

  /** Новая WebRTC-сессия: ждём открытия её каналов */
  attach(session: PeerSession): void {
    this.detach();
    this.session = session;
    const { chatChannel: chat, fileChannel: file } = session;
    if (!chat || !file) return;
    file.bufferedAmountLowThreshold = LOW_WATER;
    const ready = () => {
      if (this.session !== session || chat.readyState !== 'open' || file.readyState !== 'open') return;
      this.channels = { chat, file };
      this.onOpen();
    };
    chat.onopen = ready;
    file.onopen = ready;
    chat.onclose = () => this.session === session && this.detach();
    chat.onmessage = (e: MessageEvent) => this.session === session && this.onControl(e.data);
    file.onmessage = (e: MessageEvent) => this.session === session && this.onChunk(e.data);
    ready();
  }

  detach(): void {
    const was = this.connected;
    this.session = null;
    this.channels = null;
    this.avatars.close();
    this.reactions.close();
    if (was) this.changed();
  }

  private onOpen(): void {
    this.avatars.open(this.channels!.chat);
    this.reactions.open(this.channels!.chat);
    // Реакции — после сообщений и предложений файлов: иначе они придут к ещё не существующему id
    const queued = this.outbox.splice(0);
    for (const msg of queued) if (msg.t !== 'reaction' && !this.sendControl(msg)) this.outbox.push(msg);
    for (const item of this.items) if (item.pending) item.pending = false;
    for (const t of this.transfers.values()) {
      // Возобновление: получатель сообщает, сколько уже записал
      if (!t.mine && t.status === 'receiving') this.sendControl({ t: 'file-accept', id: t.id, offset: t.received });
      // Подтверждение могло потеряться при обрыве — повторяем, иначе отправитель ждёт его вечно
      if (!t.mine && t.status === 'done') this.sendControl({ t: 'file-received', id: t.id });
      // Предложение файла, которое собеседник мог не получить
      if (t.mine && t.status === 'offered') this.sendControl({ t: 'file-offer', id: t.id, name: t.name, size: t.size, spoiler: t.spoiler });
    }
    // Снятия раньше постановок: иначе у собеседника новая реакция упрётся в предел, который освободится следующим сообщением
    for (const on of [false, true]) for (const msg of queued) if (msg.t === 'reaction' && msg.on === on && !this.sendControl(msg)) this.outbox.push(msg);
    this.sendReactionState();
    this.requestMissingReactions();
    this.changed();
  }

  /**
   * Сводка своих реакций: подтверждений нет, и всё, что лежало в очереди умершего канала или не прошло пределы
   * получателя, иначе разошлось бы до конца чата. Получатель сверяет её с тем, что у него есть
   */
  private sendReactionState(): void {
    const channels = this.channels;
    if (!channels || !this.reactedItems.size || channels.chat.readyState !== 'open') return;
    const byId = new Map(this.items.map((item) => [item.id, item]));
    const items: { id: number; keys: string[] }[] = [];
    for (const id of this.reactedItems) {
      const item = byId.get(id);
      if (!item) continue;
      const keys = [...(item.reactions ?? [])].filter(([, marks]) => marks.me).map(([key]) => key);
      for (const key of keys) this.reactions.announce(key);
      items.push({ id, keys });
    }
    if (!items.length) return;
    try {
      channels.chat.send(JSON.stringify({ t: 'reaction-state', items }));
    } catch {
      // канал закрывается — сводка уйдёт на следующем
    }
  }

  /** Файлы реакций из истории, которые не дошли: новые сообщения — первыми, в очереди не всё поместится */
  private requestMissingReactions(): void {
    const keys = new Set<string>();
    for (let i = this.items.length - 1; i >= 0; i--) for (const key of this.items[i].reactions?.keys() ?? []) keys.add(key);
    this.reactions.requestMissing(keys);
  }

  private sendControl(msg: Control): boolean {
    // Канал мог начать закрываться раньше, чем пришёл onclose: send в этом состоянии бросает
    if (!this.channels || this.channels.chat.readyState !== 'open') return false;
    if (msg.t === 'reaction') this.reactions.announce(msg.key); // описание своей реакции — раньше неё
    try {
      this.channels.chat.send(JSON.stringify(msg));
    } catch {
      return false;
    }
    return true;
  }

  // ---------------- сообщения ----------------

  sendText(text: string): void {
    const value = String(text).trim();
    if (!value) return;
    const msg = { t: 'msg' as const, id: randomId(), text: value.slice(0, 20_000), ts: Date.now() };
    const item: MessageItem = { kind: 'msg', id: msg.id, mine: true, text: msg.text, ts: msg.ts, pending: !this.connected };
    this.items.push(item);
    if (!this.sendControl(msg)) this.outbox.push(msg);
    this.changed();
    void this.attachPreview(item);
  }

  /**
   * Удалить сообщения и файлы.
   * Свои — у обоих: собеседнику уходит одно msg-delete или пачки msg-delete-many (не больше DELETE_BATCH id —
   * больше получатель не примет). Ещё не ушедшие сообщение, карточку ссылки и реакции из очереди убираем;
   * не ушедшее удаление встаёт в очередь и придёт после подключения.
   * Чужие — только у себя: у собеседника они остаются, а их id мы больше не принимаем (gone).
   * Незавершённая передача в обоих случаях отменяется и у собеседника.
   */
  deleteItems(ids: number[]): void {
    const wanted = new Set(ids);
    const items = this.items.filter((i) => wanted.has(i.id));
    if (!items.length) return;
    const own = new Set(items.filter((i) => i.mine).map((i) => i.id));
    // Сообщение, которое ещё лежит в очереди, собеседник не получал: удалять у него нечего
    const unsent = new Set(this.outbox.filter((msg) => msg.t === 'msg' && own.has(msg.id)).map((msg) => (msg as { id: number }).id));
    // Сообщение, карточку и реакции этих id собеседник ещё не получил — из очереди их убираем
    this.outbox = this.outbox.filter((msg) => !((msg.t === 'msg' || msg.t === 'msg-preview' || msg.t === 'reaction') && wanted.has(msg.id)));
    for (const item of items) if (!item.mine) this.gone.add(item.id);
    // Здесь же уходит отмена незавершённых передач — раньше удаления: собеседник на прежней версии
    // удалять файлы не умеет, но передачу остановит
    this.removeItems(items, true);
    const sent = [...own].filter((id) => !unsent.has(id));
    const controls: Control[] = [];
    if (sent.length === 1) controls.push({ t: 'msg-delete', id: sent[0] });
    else for (let i = 0; i < sent.length; i += DELETE_BATCH) controls.push({ t: 'msg-delete-many', ids: sent.slice(i, i + DELETE_BATCH) });
    for (const msg of controls) this.sendOrQueue(msg);
  }

  /** Отправить сейчас или, без связи, — при следующем открытии каналов */
  private sendOrQueue(msg: Control): void {
    if (!this.sendControl(msg)) this.outbox.push(msg);
  }

  /**
   * Убрать из ленты. Событие remove — раньше, чем освобождается миниатюра: интерфейс ещё может сверить её с открытой.
   * @param ourAction удаляем мы: незавершённую передачу отменяем и у собеседника
   */
  private removeItems(items: ChatItem[], ourAction: boolean): void {
    const doomed = new Set<ChatItem>(items);
    for (let i = this.items.length - 1; i >= 0; i--) if (doomed.has(this.items[i])) this.items.splice(i, 1);
    for (const item of items) {
      this.reactedItems.delete(item.id);
      this.emit('remove', { item });
      if (item.kind === 'file') this.disposeTransfer(item, ourAction);
    }
  }

  /**
   * Передача удалена: остановить её, у получателя — стереть недокачанный файл, освободить память и миниатюру.
   * Файл, который уже лежит в «Загрузках» (приняли или сохранили), остаётся: его туда положили по своей воле
   */
  private disposeTransfer(t: Transfer, ourAction: boolean): void {
    if (ourAction && IN_FLIGHT.includes(t.status)) {
      this.sendOrQueue(!t.mine && t.status === 'offered' ? { t: 'file-reject', id: t.id } : { t: 'file-cancel', id: t.id });
    } else if (ourAction && !t.mine && t.status === 'done') {
      // Подтверждение приёма могло потеряться при обрыве; повтор из onOpen после удаления не уйдёт — шлём сейчас
      this.sendOrQueue({ t: 'file-received', id: t.id });
    }
    t.token = null;
    t.chunks = null;
    t.blob = null;
    if (!t.mine && t.fileId !== undefined && t.status !== 'done') {
      t.status = 'cancelled'; // до abort: ошибка недописанных кусков в onChunk тогда молчит
      void window.duo.files.abort(t.fileId).catch(() => {});
    } else if (IN_FLIGHT.includes(t.status)) {
      t.status = 'cancelled';
    }
    if (t.mine) this.closeReader(t);
    this.transfers.delete(t.id);
    if (t.preview?.startsWith('blob:')) URL.revokeObjectURL(t.preview);
    t.preview = null;
  }

  /**
   * Карточка первой ссылки: страницу скачивает наше приложение (src/main/link-preview.ts), собеседнику
   * уходит готовая карточка — у него ничего не загружается
   */
  private async attachPreview(item: MessageItem): Promise<void> {
    const url = hideSpoilers(item.text).match(URL_PATTERN)?.[0]; // ссылка под спойлером карточкой не раскрывается
    if (!url) return;
    const preview = sanitizePreview(await window.duo.linkPreview(url).catch(() => null));
    if (!preview || !this.items.includes(item)) return; // сообщение могли удалить, пока страница качалась
    item.preview = preview;
    this.changed(item);
    const msg: Control = { t: 'msg-preview', id: item.id, preview };
    if (!this.sendControl(msg)) this.outbox.push(msg);
  }

  private onControl(raw: unknown): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const record = parsed as Record<string, unknown>;
    if (this.avatars.handle(record) || this.reactions.handle(record)) return;
    if (record.t === 'reaction-stream') {
      if (isReactionKey(record.key) && this.peerStreamRate.allow()) this.emit('stream-reaction', { key: record.key, who: 'peer' });
      return;
    }
    if (record.t === 'draw') {
      const segment = this.peerDrawRate.allow() ? parseSegment(record) : null;
      if (segment) this.emit('draw', segment);
      return;
    }
    if (record.t === 'draw-erase') {
      if (record.id === null || Number.isSafeInteger(record.id)) this.emit('draw-erase', { id: record.id as number | null });
      return;
    }
    if (record.t === 'sound-play') {
      const { key } = record;
      if ((builtinSound(key) || isCustomReactionKey(key)) && this.peerSoundRate.allow()) this.emit('sound', { key: key as string, who: 'peer' });
      return;
    }
    if (record.t === 'reaction-state') {
      this.onPeerReactionState(record.items);
      return;
    }
    const msg = parsed as Control;
    const t = 'id' in msg ? this.transfers.get(msg.id) : undefined;
    switch (msg.t) {
      case 'msg': {
        if (this.gone.has(msg.id) || this.items.some((i) => i.id === msg.id)) break; // удалённое у себя не возвращается
        const item: MessageItem = { kind: 'msg', id: msg.id, mine: false, text: String(msg.text ?? '').slice(0, 20_000), ts: Number(msg.ts) || Date.now() };
        this.items.push(item);
        this.changed(item);
        break;
      }
      case 'msg-preview': {
        const item = this.items.find((i): i is MessageItem => i.kind === 'msg' && !i.mine && i.id === msg.id);
        const preview = sanitizePreview(msg.preview);
        if (item && preview && !item.preview) {
          item.preview = preview;
          this.changed(item);
        }
        break;
      }
      case 'msg-delete': {
        // Собеседник удалил своё сообщение или файл; чужой id не может удалить наше
        if (typeof msg.id !== 'number') break;
        this.gone.add(msg.id);
        const item = this.items.find((i) => !i.mine && i.id === msg.id);
        if (item) this.removeItems([item], false);
        break;
      }
      case 'msg-delete-many': {
        // То же массовое удаление у собеседника: чужие id наших сообщений не трогаем, пачка — не больше DELETE_BATCH
        if (!Array.isArray(msg.ids) || msg.ids.length > DELETE_BATCH) break;
        const ids = new Set(msg.ids.filter((v): v is number => typeof v === 'number'));
        for (const id of ids) this.gone.add(id);
        const items = this.items.filter((i) => !i.mine && ids.has(i.id));
        if (items.length) this.removeItems(items, false);
        break;
      }
      case 'reaction':
        this.onPeerReaction(msg);
        break;
      case 'file-offer':
        if (t || this.gone.has(msg.id)) return; // повторное предложение после переподключения или удалённое
        {
          const name = String(msg.name ?? 'файл');
          const size = Number(msg.size) || 0;
          const imageType = previewType(name, size);
          this.addTransfer({ id: msg.id, mine: false, name, size, status: 'offered', imageType, auto: Boolean(imageType), spoiler: msg.spoiler === true });
          if (imageType) void this.accept(msg.id); // картинку принимаем сразу — её покажем в чате
        }
        break;
      case 'file-accept':
        if (t?.mine && ['offered', 'sending', 'finishing'].includes(t.status)) this.startSending(t, Number(msg.offset) || 0);
        break;
      case 'file-reject':
        if (t?.mine) this.setStatus(t, 'rejected');
        break;
      case 'file-cancel':
        if (t && !['done', 'rejected', 'cancelled'].includes(t.status)) this.finishCancelled(t, 'собеседник отменил');
        break;
      case 'file-received':
        if (t?.mine) this.setStatus(t, 'done');
        break;
      default:
        break;
    }
  }

  // ---------------- реакции ----------------

  private countReactions(item: ChatItem, who: 'me' | 'peer'): number {
    let count = 0;
    for (const marks of item.reactions?.values() ?? []) if (marks[who]) count++;
    return count;
  }

  private applyReaction(item: ChatItem, key: string, who: 'me' | 'peer', on: boolean, silent = false): void {
    item.reactions ??= new Map();
    const marks = item.reactions.get(key) ?? { me: false, peer: false };
    marks[who] = on;
    if (marks.me || marks.peer) item.reactions.set(key, marks);
    else item.reactions.delete(key);
    this.emit('reaction', { item, key, who, on, silent });
  }

  /** Поставить или снять свою реакцию; false — у человека уже предел реакций на это сообщение */
  toggleReaction(id: number, key: string): boolean {
    const item = this.items.find((i) => i.id === id);
    if (!item || !isReactionKey(key)) return true;
    const on = !item.reactions?.get(key)?.me;
    if (on && this.countReactions(item, 'me') >= REACTIONS_PER_PERSON) return false;
    this.applyReaction(item, key, 'me', on);
    const msg: Control = { t: 'reaction', id, key, on };
    this.reactedItems.delete(id);
    this.reactedItems.add(id); // самое свежее — в конец
    if (this.reactedItems.size > REACTION_STATE_ITEMS) this.reactedItems.delete(this.reactedItems.values().next().value!);
    // Запись в очереди значит, что собеседник ещё видит прежнее состояние: обратное действие их взаимно отменяет
    const queued = this.outbox.findIndex((m) => m.t === 'reaction' && m.id === id && m.key === key);
    if (queued >= 0) this.outbox.splice(queued, 1);
    else if (!this.sendControl(msg)) this.outbox.push(msg);
    return true;
  }

  /** От собеседника: только к существующему сообщению, ключ из набора или формата hash, в пределах частоты и числа */
  private onPeerReaction(msg: { id: unknown; key: unknown; on: unknown }): void {
    if (typeof msg.id !== 'number' || typeof msg.on !== 'boolean' || !isReactionKey(msg.key) || !this.peerReactionRate.allow()) return;
    const item = this.items.find((i) => i.id === msg.id);
    if (!item || Boolean(item.reactions?.get(msg.key)?.peer) === msg.on) return;
    if (msg.on && this.countReactions(item, 'peer') >= REACTIONS_PER_PERSON) return;
    this.applyReaction(item, msg.key, 'peer', msg.on);
  }

  /** Сводка от собеседника: те же проверки, только расходящееся применяется, снятия — раньше постановок */
  private onPeerReactionState(raw: unknown): void {
    if (!Array.isArray(raw) || raw.length > REACTION_STATE_ITEMS || !this.peerReactionStateRate.allow()) return;
    const byId = new Map(this.items.map((item) => [item.id, item]));
    for (const entry of raw as unknown[]) {
      const { id, keys } = (entry ?? {}) as { id?: unknown; keys?: unknown };
      const item = typeof id === 'number' ? byId.get(id) : undefined;
      if (!item || !Array.isArray(keys) || keys.length > REACTIONS_PER_PERSON || !keys.every(isReactionKey)) continue;
      const wanted = new Set<string>(keys);
      for (const [key, marks] of [...(item.reactions ?? [])]) if (marks.peer && !wanted.has(key)) this.applyReaction(item, key, 'peer', false, true);
      for (const key of wanted) if (!item.reactions?.get(key)?.peer) this.applyReaction(item, key, 'peer', true, true);
    }
  }

  /** Реакция на трансляцию: живёт несколько секунд, поэтому без связи не копится */
  sendStreamReaction(key: string): boolean {
    if (!this.channels || this.channels.chat.readyState !== 'open' || !isReactionKey(key) || !this.ownStreamRate.allow()) return false;
    this.reactions.announce(key);
    this.channels.chat.send(JSON.stringify({ t: 'reaction-stream', key }));
    this.emit('stream-reaction', { key, who: 'me' });
    return true;
  }

  /** Кусок рисунка: устаревает за секунды, поэтому без связи не копится */
  sendDrawErase(id: number | null): boolean {
    if (!this.channels || this.channels.chat.readyState !== 'open') return false;
    this.channels.chat.send(JSON.stringify({ t: 'draw-erase', id }));
    return true;
  }

  /** Звук звуковой панели — у обоих. Устаревает сразу, поэтому без связи не копится */
  sendSound(key: string): boolean {
    if (!this.channels || this.channels.chat.readyState !== 'open' || !this.ownSoundRate.allow()) return false;
    this.reactions.announce(key); // описание своего звука — раньше просьбы его сыграть
    this.channels.chat.send(JSON.stringify({ t: 'sound-play', key }));
    this.emit('sound', { key, who: 'me' });
    return true;
  }

  sendDraw({ id, points, end, style }: DrawSegment): boolean {
    if (!this.channels || this.channels.chat.readyState !== 'open') return false;
    this.channels.chat.send(JSON.stringify({ t: 'draw', id, p: points, end, s: style }));
    return true;
  }

  // ---------------- файлы: отправка ----------------

  /** @param spoiler картинка у обоих скрыта, пока по ней не щёлкнут */
  sendFiles(files: Iterable<File>, { spoiler = false } = {}): void {
    for (const file of files) {
      const preview = previewType(file.name, file.size) ? URL.createObjectURL(file) : null;
      const t = this.addTransfer({ id: randomId(), mine: true, name: file.name, size: file.size, status: 'offered', file, preview, spoiler });
      this.sendControl({ t: 'file-offer', id: t.id, name: t.name, size: t.size, spoiler });
    }
  }

  private startSending(t: Transfer, offset: number): void {
    t.sent = Math.min(Math.max(0, offset), t.size);
    this.setStatus(t, 'sending');
    void this.pump(t);
  }

  private async pump(t: Transfer): Promise<void> {
    const channels = this.channels;
    if (!channels) return;
    const token = (t.token = {});
    const alive = () => this.channels === channels && t.token === token && t.status === 'sending';
    while (t.sent < t.size) {
      if (!alive()) return;
      if (channels.file.bufferedAmount > HIGH_WATER) {
        await new Promise((resolve) => {
          channels.file.addEventListener('bufferedamountlow', resolve, { once: true });
          channels.file.addEventListener('close', resolve, { once: true });
        });
        continue;
      }
      const end = Math.min(t.size, t.sent + CHUNK);
      let data: ArrayBuffer;
      try {
        data = await this.readChunk(t, t.sent, end);
      } catch (err) {
        if (!alive()) return;
        this.sendControl({ t: 'file-cancel', id: t.id });
        this.finishCancelled(t, `не удалось прочитать файл: ${(err as Error)?.message ?? err}`);
        return;
      }
      if (!alive()) return;
      if (data.byteLength !== end - t.sent) {
        this.sendControl({ t: 'file-cancel', id: t.id });
        this.finishCancelled(t, 'файл изменился во время отправки');
        return;
      }
      const packet = new Uint8Array(HEADER + data.byteLength);
      const view = new DataView(packet.buffer);
      view.setUint32(0, t.id);
      view.setFloat64(4, t.sent);
      packet.set(new Uint8Array(data), HEADER);
      try {
        channels.file.send(packet.buffer);
      } catch {
        return; // канал закрылся — продолжим на следующем по file-accept
      }
      t.sent = end;
      this.progress(t, t.sent);
    }
    if (alive()) this.setStatus(t, 'finishing'); // всё отправлено, ждём подтверждения получателя
  }

  /**
   * Кусок файла [from, to): с диска через главный процесс (src/main/downloads.ts, Uploads) —
   * File.slice() отказывает, если файл изменился после выбора, облачный или занят другой программой.
   * Если пути на диске нет (вставка из буфера обмена), читаем через File.
   */
  private async readChunk(t: Transfer, from: number, to: number): Promise<ArrayBuffer> {
    const file = t.file!;
    if (t.readId === undefined) {
      t.readId = await window.duo.files.openRead(file).catch(() => null);
      // Пока файл открывался, передачу отменили или удалили: иначе дескриптор провисел бы до выхода
      if (this.transfers.get(t.id) !== t || t.status !== 'sending') {
        this.closeReader(t);
        throw new Error('отменено');
      }
    }
    if (t.readId === null) return file.slice(from, to).arrayBuffer();
    const bytes = await window.duo.files.read(t.readId, from, to - from);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  private closeReader(t: Transfer): void {
    if (t.readId) window.duo.files.closeRead(t.readId).catch(() => {});
    t.readId = undefined;
  }

  // ---------------- файлы: приём ----------------

  async accept(id: number): Promise<void> {
    const t = this.transfers.get(id);
    if (!t || t.mine || t.status !== 'offered') return;
    try {
      if (t.imageType) {
        // Картинка — только в память: в «Загрузки» её кладёт «Сохранить»
        Object.assign(t, { received: 0, writing: Promise.resolve(), chunks: [] });
      } else {
        const { id: fileId, path } = await window.duo.files.create(t.name);
        // Пока создавался файл, передачу могли отменить или удалить — тогда он не нужен
        if (this.transfers.get(id) !== t || t.status !== 'offered') {
          void window.duo.files.abort(fileId).catch(() => {});
          return;
        }
        Object.assign(t, { fileId, path, received: 0, writing: Promise.resolve(), chunks: null });
      }
      this.setStatus(t, 'receiving');
      this.sendControl({ t: 'file-accept', id: t.id, offset: 0 });
      if (t.size === 0) void this.completeReceive(t);
    } catch (err) {
      if (this.transfers.get(id) !== t) return; // удалили, пока создавался файл
      t.error = (err as Error).message;
      this.setStatus(t, 'error');
      this.sendControl({ t: 'file-cancel', id: t.id });
    }
  }

  reject(id: number): void {
    const t = this.transfers.get(id);
    if (!t || t.mine || t.status !== 'offered') return;
    this.setStatus(t, 'rejected');
    this.sendControl({ t: 'file-reject', id: t.id });
  }

  private onChunk(buffer: unknown): void {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < HEADER) return;
    const view = new DataView(buffer);
    const t = this.transfers.get(view.getUint32(0));
    const offset = view.getFloat64(4);
    // Только следующий по порядку кусок: остатки старого канала после возобновления пропускаем
    if (!t || t.mine || t.status !== 'receiving' || offset !== t.received) return;
    const data = buffer.slice(HEADER);
    t.received += data.byteLength;
    t.chunks?.push(data);
    const fileId = t.fileId;
    if (fileId !== undefined) {
      t.writing = (t.writing ?? Promise.resolve()).then(() => window.duo.files.write(fileId, offset, data));
      t.writing.catch((err: Error) => {
        if (t.status !== 'receiving') return;
        t.error = err.message;
        this.finishCancelled(t, `ошибка записи: ${err.message}`);
      });
    }
    this.progress(t, t.received);
    if (t.received >= t.size) void this.completeReceive(t);
  }

  private async completeReceive(t: Transfer): Promise<void> {
    // Передачу могли отменить или удалить, пока дописывались куски: её файл тогда уже стёрт, память освобождена
    const alive = () => this.transfers.get(t.id) === t && t.status === 'receiving';
    try {
      await t.writing;
      if (!alive()) return;
      if (t.fileId !== undefined) await window.duo.files.close(t.fileId);
      if (!alive()) return;
      if (t.chunks) {
        t.blob = new Blob(t.chunks, { type: t.imageType ?? '' });
        t.preview = URL.createObjectURL(t.blob);
      }
      t.chunks = null;
      this.setStatus(t, 'done');
      this.sendControl({ t: 'file-received', id: t.id });
    } catch (err) {
      // Отменили или удалили во время записи: недописанные куски падают с «файл не открыт» — это не ошибка приёма
      if (!alive()) return;
      t.error = (err as Error).message;
      this.setStatus(t, 'error');
    }
  }

  // ---------------- общее ----------------

  cancel(id: number): void {
    const t = this.transfers.get(id);
    if (!t || ['done', 'rejected', 'cancelled', 'error'].includes(t.status)) return;
    this.sendControl({ t: 'file-cancel', id: t.id });
    this.finishCancelled(t, 'отменено');
  }

  private finishCancelled(t: Transfer, reason: string): void {
    t.token = null;
    t.chunks = null;
    t.error = reason;
    if (!t.mine && t.fileId) {
      void window.duo.files.abort(t.fileId); // недокачанный файл удаляем
      t.path = undefined; // и показывать в папке нечего
    }
    this.setStatus(t, 'cancelled');
  }

  /** Есть файл на диске, который можно показать: принятый или сохранённый в «Загрузки», свой — выбранный с диска */
  hasFile(t: Transfer): boolean {
    if (!t.mine) return Boolean(t.path) && t.status === 'done'; // недокачанное при отмене или ошибке стёрто
    return Boolean(t.path || (t.file && window.duo.files.hasPath(t.file)));
  }

  /** «Показать в папке»: файл в «Загрузках» или, у своего, — там, откуда его выбрали */
  async reveal(id: number): Promise<void> {
    const t = this.transfers.get(id);
    if (!t) return;
    let found = false;
    if (t.path) found = await window.duo.files.reveal(t.path);
    else if (t.mine && t.file) found = await window.duo.files.revealOwn(t.file);
    if (found) return;
    // Сохранённую копию картинки убрали, а сама картинка ещё в памяти — снова предлагаем «Сохранить»
    const inMemory = t.mine ? t.file && !window.duo.files.hasPath(t.file) : t.blob;
    if (t.path && inMemory && this.transfers.get(id) === t) {
      t.path = undefined;
      this.changed(t);
      this.emit('notice', { text: 'Сохранённой копии нет на месте — картинку можно сохранить заново', tone: 'warn' });
      return;
    }
    this.emit('notice', { text: 'Файла нет на месте: его переместили или удалили', tone: 'warn' });
  }

  /**
   * «Сохранить»: картинку из памяти (принятую или свою, вставленную из буфера обмена) — в «Загрузки\DuoStream»
   * тем же путём, что и принятые файлы (имя очищается, повтор — «имя (2)»), и показать в папке
   */
  async save(id: number): Promise<void> {
    const t = this.transfers.get(id);
    if (!t || t.saving) return;
    if (t.path) return this.reveal(id);
    const data: Blob | null | undefined = t.mine ? t.file : t.blob;
    if (!data) return;
    t.saving = true;
    this.changed(t);
    let fileId: number | undefined;
    try {
      const created = await window.duo.files.create(t.name);
      fileId = created.id;
      for (let offset = 0; offset < data.size; offset += SAVE_CHUNK) {
        await window.duo.files.write(fileId, offset, await data.slice(offset, offset + SAVE_CHUNK).arrayBuffer());
      }
      await window.duo.files.close(fileId);
      fileId = undefined;
      t.path = created.path;
      if (this.transfers.get(id) === t) await window.duo.files.reveal(created.path);
    } catch (err) {
      if (fileId !== undefined) void window.duo.files.abort(fileId).catch(() => {});
      this.emit('notice', { text: `Не удалось сохранить: ${(err as Error)?.message ?? err}`, tone: 'error' });
    } finally {
      t.saving = false;
      if (this.transfers.get(id) === t) this.changed(t);
    }
  }

  /** Отключились совсем: незавершённые передачи прерываем, недокачанное удаляем */
  interrupt(): void {
    for (const t of this.transfers.values()) {
      if (['offered', 'sending', 'finishing', 'receiving'].includes(t.status)) this.finishCancelled(t, 'соединение закрыто');
    }
    this.outbox = [];
    this.reactedItems.clear();
    this.avatars.resetPeer();
    this.reactions.resetPeer();
    this.detach();
  }

  private addTransfer(fields: Pick<Transfer, 'id' | 'mine' | 'name' | 'size' | 'status'> & Partial<Transfer>): Transfer {
    const t: Transfer = { kind: 'file', sent: 0, received: 0, speed: 0, ts: Date.now(), ...fields, speedMark: { at: performance.now(), bytes: 0 } };
    this.transfers.set(t.id, t);
    this.items.push(t);
    this.changed(t);
    return t;
  }

  private setStatus(t: Transfer, status: TransferStatus): void {
    t.status = status;
    if (t.mine && ['done', 'rejected', 'cancelled', 'error'].includes(status)) this.closeReader(t);
    if (status === 'done') t.speed = 0;
    this.changed(t);
  }

  /** Прогресс и скорость (обновление интерфейса — не чаще 4 раз в секунду) */
  private progress(t: Transfer, bytes: number): void {
    const now = performance.now();
    const mark = t.speedMark;
    if (now - mark.at < 250) return;
    t.speed = ((bytes - mark.bytes) * 1000) / (now - mark.at);
    t.speedMark = { at: now, bytes };
    this.changed(t);
  }
}
