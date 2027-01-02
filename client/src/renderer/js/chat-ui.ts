// Панель чата: сообщения, файлы с прогрессом, отправка (кнопка, Enter, перетаскивание файлов в окно).
import { $, iconSvg, toast } from './ui.ts';
import { FilePreview } from './file-preview.ts';
import { setTrayUnread } from './tray-badge.ts';
import { URL_PATTERN, SPOILER_PATTERN, hideSpoilers, previewType, type Chat, type ChatItem, type MessageItem, type Transfer, type TransferStatus } from './chat.ts';
import { avatarThumbSrc, renderAvatarThumb, updateAvatarThumbCrop, type AvatarMedia } from './avatar.ts';
import type { AvatarWho } from './avatar-sync.ts';
import { ReactionPicker, bindHoverPreview, reactionAnimClass, reactionGlyph, stopHoverPreview } from './reaction-ui.ts';
import { isBuiltinReaction } from './reactions.ts';
import type { ReactionSync } from './reaction-sync.ts';
import type { AvatarCrop } from '../../shared/duo-api';

const STATUS: Record<TransferStatus, (t: Transfer) => string> = {
  offered: (t) => (t.mine ? 'ждёт, пока собеседник примет' : 'собеседник предлагает файл'),
  sending: () => 'отправка',
  finishing: () => 'отправлено, ждём подтверждения',
  receiving: () => 'приём',
  // Принятая картинка лежит только в памяти — «сохранён» значит, что файл есть в «Загрузках»
  done: (t) => (t.mine ? 'доставлен' : t.path ? 'сохранён' : 'получен'),
  rejected: (t) => (t.mine ? 'собеседник отказался' : 'отклонён'),
  cancelled: (t) => `не передан: ${t.error ?? 'отменено'}`,
  error: (t) => `ошибка: ${t.error ?? ''}`,
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[i]}`;
}

const time = (ts: number) => new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Длиннее — сообщение отправляется файлом .txt */
const LONG_TEXT_CHARS = 2000;

/** Уведомление о реакции при закрытом чате — не чаще */
const REACTION_TOAST_MS = 2500;

/** Метка времени для имени файла: 2026-10-27 22-45-10 */
const fileStamp = () => new Date().toLocaleString('sv-SE').replace(/:/g, '-');

/** Русское склонение по числу: 1 сообщение, 2 сообщения, 5 сообщений */
function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
  return many;
}

/** Картинку — в буфер обмена (PNG: другие форматы буфер обмена Windows через браузер не принимает) */
async function copyImage(img: HTMLImageElement): Promise<void> {
  try {
    await img.decode().catch(() => {});
    const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
    canvas.getContext('2d')!.drawImage(img, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Картинка скопирована', 'ok', 2000);
  } catch (err) {
    toast(`Не удалось скопировать картинку: ${(err as Error).message}`, 'error');
  }
}

export class ChatPanel {
  private readonly chat: Chat;
  private readonly peerName: () => string;
  private readonly canSend: () => boolean;
  /** Непрочитанные входящие: по id, чтобы удаление уже прочитанного не уменьшало счётчик */
  private readonly unread = new Set<number>();
  /** Открытые спойлеры: «id сообщения:номер» и «f<id передачи>» — переживают перерисовку */
  private readonly revealed = new Set<string>();
  /** Следующее отправленное — под спойлер (кнопка в поле ввода) */
  private spoilerNext = false;
  /** Прикреплённое к полю ввода: уходит вместе с сообщением; url — картинка для плитки */
  private attached: { file: File; url: string | null }[] = [];
  private readonly filePreview = new FilePreview({
    size: formatBytes,
    onRemove: (file) => {
      const entry = this.attached.find((a) => a.file === file);
      if (entry) this.detach(entry);
    },
  });
  /** Картинка под курсором — её копирует Ctrl+C */
  private hoverImage: HTMLImageElement | null = null;
  private readonly nodes = new Map<number, HTMLElement>(); // id → элемент списка
  private readonly panel = $('#chatPanel');
  private readonly avatar: (who: AvatarWho) => { media: AvatarMedia | null; name: string };
  /** Что сейчас нарисовано в аватарках у сообщений: без изменений список не обходим */
  private readonly avatarKeys: Record<AvatarWho, string> = { me: '', peer: '' };
  private readonly avatarCrops: Record<AvatarWho, AvatarCrop | undefined> = { me: undefined, peer: undefined };
  /** Имена ушедших собеседников у их сообщений: история не должна приписываться следующему */
  private readonly sealedAuthors = new Map<number, string>();
  private readonly reactions: ReactionSync;
  private readonly picker: ReactionPicker;
  private readonly pickerRoot = $('#chatReactionPicker');
  /** Сообщение, для которого открыт выбор реакции */
  private pickerFor: number | null = null;
  /** Выбор открыт с клавиатуры: фокус вернётся на кнопку сообщения */
  private pickerByKeyboard = false;
  /** Новые чипы «id:ключ»: анимируются один раз, при следующей отрисовке */
  private readonly freshReactions = new Set<string>();
  private lastReactionToast = -Infinity;
  /** Новое входящее (сообщение, файл, картинка) — для звука уведомления */
  private readonly onIncoming: (item: ChatItem) => void;
  /** Режим выбора сообщений и файлов для массового удаления */
  private selecting = false;
  /** Отмеченные сообщения: id — ключ, чтобы порядок не важен */
  private readonly selected = new Set<number>();

  constructor(
    chat: Chat,
    {
      peerName,
      canSend,
      avatar,
      openReactionSettings,
      onIncoming,
    }: {
      peerName: () => string;
      canSend: () => boolean;
      avatar: (who: AvatarWho) => { media: AvatarMedia | null; name: string };
      openReactionSettings: () => void;
      onIncoming: (item: ChatItem) => void;
    },
  ) {
    this.chat = chat;
    this.onIncoming = onIncoming;
    this.peerName = peerName;
    this.canSend = canSend;
    this.avatar = avatar;
    this.reactions = chat.reactions;
    this.picker = new ReactionPicker(this.pickerRoot, this.reactions, {
      onPick: (key) => this.pickReaction(key),
      onCreate: () => {
        this.closePicker();
        openReactionSettings();
      },
    });

    chat.on('change', ({ item }) => this.onChange(item));
    chat.on('reaction', ({ item, key, who, on, silent }) => this.onReaction(item, key, who, on, silent));
    chat.on('remove', ({ item }) => this.onRemoved(item));
    chat.on('notice', ({ text, tone }) => toast(text, tone, 5000));
    // Вернулись в окно с открытым чатом — пришедшее, пока окна не было видно, прочитано
    window.addEventListener('focus', () => {
      if (!this.open || !this.unread.size) return;
      this.unread.clear();
      this.renderBadge();
    });
    this.reactions.on('change', ({ key }) => key !== null && this.refreshReaction(key));
    document.addEventListener('pointerdown', (e) => {
      const target = e.target as Element;
      if (!this.pickerRoot.hidden && !target.closest('#chatReactionPicker') && !target.closest('.reaction-add')) this.closePicker();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!this.pickerRoot.hidden) this.closePicker(true);
      else if (this.selecting) this.setSelecting(false);
    });
    $('#chatList').addEventListener('scroll', () => this.closePicker(), { passive: true });
    $('#btnChat').addEventListener('click', () => this.toggle());
    $('#chatClose').addEventListener('click', () => this.toggle(false));
    $('#chatSelect').addEventListener('click', () => this.setSelecting(!this.selecting));
    $('#chatSelectCancel').addEventListener('click', () => this.setSelecting(false));
    $('#chatSelectAll').addEventListener('click', () => this.selectAll());
    $('#chatSelectDelete').addEventListener('click', () => this.confirmDeleteSelected());
    $('#chatForm').addEventListener('submit', (e) => {
      e.preventDefault();
      this.sendInput();
    });
    $('#chatInput').addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        this.sendInput();
      }
    });
    $('#chatAttach').addEventListener('click', () => $('#chatFile').click());
    $('#chatFile').addEventListener('change', (e) => {
      const input = e.target as HTMLInputElement;
      this.attach(input.files);
      input.value = '';
    });
    $('#chatAttached').addEventListener('click', (e) => {
      const target = e.target as Element;
      const tile = target.closest<HTMLElement>('.attached');
      if (!tile) return;
      const index = Number(tile.dataset.index);
      if (target.closest('.attached-remove')) this.detach(this.attached[index]);
      else this.filePreview.open(this.attached.map((a) => a.file), index);
    });
    $('#chatSpoiler').addEventListener('click', () => {
      this.setSpoilerNext(!this.spoilerNext);
      $('#chatInput').focus();
    });
    $('#chatList').addEventListener('click', (e) => {
      const target = e.target as Element;
      // Закрытый спойлер: первый щелчок только открывает (ссылку и картинку под ним — следующим)
      const spoiler = target.closest<HTMLElement>('.spoiler:not(.revealed)');
      if (spoiler) {
        e.preventDefault();
        this.revealed.add(spoiler.dataset.spoiler ?? '');
        spoiler.classList.add('revealed');
        return;
      }
      const link = target.closest<HTMLAnchorElement>('a.chat-link, a.link-card');
      if (link) {
        e.preventDefault(); // внутри окна переходы запрещены — открываем в браузере
        void window.duo.openLink(link.href);
        return;
      }
      const thumb = target.closest<HTMLImageElement>('img.chat-thumb');
      if (thumb) this.viewImage(thumb.src, thumb.alt);
      else this.onAction(target.closest<HTMLButtonElement>('button[data-act]'), e.detail === 0);
    });
    $('#imageView').addEventListener('click', () => $<HTMLDialogElement>('#imageView').close());
    $('#chatList').addEventListener('mousemove', (e) => {
      const img = (e.target as Element).closest<HTMLImageElement>('img.chat-thumb');
      this.hoverImage = img && !img.closest('.spoiler:not(.revealed)') ? img : null;
    });
    $('#chatList').addEventListener('mouseleave', () => (this.hoverImage = null));
    this.bindCopyImage();
    this.bindDrop();
    this.bindPaste();
  }

  get open(): boolean {
    return !this.panel.hidden;
  }

  toggle(show = !this.open): void {
    this.panel.hidden = !show;
    $('#stage').classList.toggle('chat-open', show);
    if (show) {
      this.unread.clear();
      this.renderBadge();
      $('#chatInput').focus();
      this.scrollDown();
    } else if (this.selecting) this.setSelecting(false); // закрыли чат — выбор сбрасывается
  }

  /** Длинный текст (лог, код) уходит файлом .txt — в ленте он нечитаем, а сообщение ограничено 20 000 символов */
  private sendInput(): void {
    const input = $<HTMLTextAreaElement>('#chatInput');
    const text = input.value.trim();
    const long = text.length > LONG_TEXT_CHARS;
    const files = this.attached.map((a) => a.file);
    if (!text && !files.length) return;
    if ((files.length || long) && !this.canSend()) {
      // Набранное и прикреплённое остаются в поле ввода
      toast(files.length ? 'Файлы можно отправить, когда собеседник подключён' : 'Длинный текст уйдёт файлом — его можно отправить, когда собеседник подключён', 'warn');
      return;
    }
    if (long) files.push(new File([text], `Сообщение ${fileStamp()}.txt`, { type: 'text/plain' }));
    if (files.length) this.chat.sendFiles(files, { spoiler: this.spoilerNext });
    if (text && !long) this.chat.sendText(this.spoilerNext ? `||${text}||` : text); // подпись — под картинками
    for (const { url } of this.attached) if (url) URL.revokeObjectURL(url);
    this.attached = [];
    this.renderAttached();
    this.setSpoilerNext(false);
    input.value = '';
  }

  private setSpoilerNext(on: boolean): void {
    this.spoilerNext = on;
    const button = $('#chatSpoiler');
    button.setAttribute('aria-pressed', String(on));
    button.classList.toggle('active', on);
  }

  /**
   * Ctrl+C без выделенного текста копирует картинку: открытую во весь размер или ту, что под курсором в чате.
   * Выделенный текст копируется как обычно
   */
  private bindCopyImage(): void {
    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== 'KeyC') return;
      if (window.getSelection()?.toString()) return;
      const viewer = $<HTMLDialogElement>('#imageView');
      const img = viewer.open ? $<HTMLImageElement>('#imageViewImg') : (this.filePreview.image ?? this.hoverImage);
      if (!img?.isConnected) return;
      e.preventDefault();
      void copyImage(img);
    });
  }

  /** Прикрепить к полю ввода; отправит кнопка или Enter */
  private attach(files: Iterable<File> | null | undefined): void {
    const list = [...(files ?? [])];
    if (!list.length) return;
    if (!this.canSend()) {
      toast('Файлы можно отправить, когда собеседник подключён', 'warn');
      return;
    }
    this.attached.push(...list.map((file) => ({ file, url: previewType(file.name, file.size) ? URL.createObjectURL(file) : null })));
    this.renderAttached();
    if (!this.open) this.toggle(true);
    $('#chatAttached').scrollTop = $('#chatAttached').scrollHeight;
    $('#chatInput').focus();
  }

  private detach(entry: { file: File; url: string | null }): void {
    if (entry.url) URL.revokeObjectURL(entry.url);
    this.attached = this.attached.filter((a) => a !== entry);
    this.renderAttached();
    if (!$<HTMLDialogElement>('#filePreview').open) $('#chatInput').focus();
  }

  /** Плитки над полем ввода: картинки — миниатюрами, остальные файлы — именем и размером */
  private renderAttached(): void {
    const root = $('#chatAttached');
    root.hidden = !this.attached.length;
    root.replaceChildren(
      ...this.attached.map(({ file, url }, i) => {
        const tile = document.createElement('div');
        tile.className = `attached${url ? ' image' : ''}`;
        tile.dataset.index = String(i);
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'attached-open';
        open.title = `${file.name} · ${formatBytes(file.size)} — посмотреть`;
        if (url) {
          const img = document.createElement('img');
          img.src = url;
          img.alt = file.name;
          open.append(img);
        } else {
          const name = document.createElement('span');
          name.className = 'attached-name';
          name.textContent = file.name;
          const size = document.createElement('span');
          size.className = 'hint';
          size.textContent = formatBytes(file.size);
          open.append(name, size);
        }
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'attached-remove';
        remove.title = 'Убрать';
        remove.innerHTML = iconSvg('close');
        tile.append(open, remove);
        return tile;
      }),
    );
  }

  /** Файлы, перетащенные в окно, прикрепляются к сообщению */
  private bindDrop(): void {
    const stage = $('#stage');
    let depth = 0;
    const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e) || !this.canSend()) return;
      depth++;
      stage.classList.add('drop-target');
    });
    window.addEventListener('dragleave', () => {
      if (--depth <= 0) {
        depth = 0;
        stage.classList.remove('drop-target');
      }
    });
    window.addEventListener('dragover', (e) => {
      if (hasFiles(e)) e.preventDefault();
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      stage.classList.remove('drop-target');
      this.attach(e.dataTransfer?.files);
    });
  }

  /**
   * Ctrl+V с картинкой или файлами в буфере (скриншот Win+Shift+S, «Копировать» в Проводнике)
   * прикрепляет их к сообщению. Картинка из буфера называется «image.png», переименовываем в «Скриншот <дата время>».
   * Обычный текст вставляется как обычно; в полях настроек вставка не перехватывается.
   */
  private bindPaste(): void {
    window.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (!files.length) return;
      if ((e.target as Element | null)?.closest?.('dialog')) return;
      e.preventDefault();
      const stamp = fileStamp();
      this.attach(
        files.map((f, i) =>
          f.type.startsWith('image/') && /^image\.\w+$/i.test(f.name)
            ? new File([f], `Скриншот ${stamp}${files.length > 1 ? ` (${i + 1})` : ''}.${f.type.split('/')[1].replace('jpeg', 'jpg')}`, { type: f.type })
            : f,
        ),
      );
    });
  }

  /** Картинка во весь размер поверх окна; закрывается щелчком или Esc */
  private viewImage(src: string, name: string): void {
    const img = $<HTMLImageElement>('#imageViewImg');
    img.src = src;
    img.alt = name;
    $('#imageViewName').textContent = name;
    $<HTMLDialogElement>('#imageView').showModal();
  }

  /** @param byKeyboard щелчок сделан Enter или пробелом */
  private onAction(button: HTMLButtonElement | null, byKeyboard: boolean): void {
    if (!button) return;
    const id = Number(button.dataset.id);
    const act = button.dataset.act;
    if (act === 'accept') void this.chat.accept(id);
    else if (act === 'reject') this.chat.reject(id);
    else if (act === 'cancel') this.chat.cancel(id);
    else if (act === 'reveal') void this.chat.reveal(id);
    else if (act === 'save') void this.chat.save(id);
    else if (act === 'react') this.togglePicker(button, id, byKeyboard);
    else if (act === 'toggle-reaction') this.toggleReaction(id, button.dataset.key ?? '');
    else if (act === 'copy') void this.copyItem(id);
    else if (act === 'delete') this.confirmDelete(id);
    else if (act === 'select') this.onSelectClick(id);
  }

  private toggleReaction(id: number, key: string): void {
    if (!this.chat.toggleReaction(id, key)) toast('На одно сообщение — не больше 8 реакций', 'warn', 2500);
  }

  /** Включить/выключить режим выбора: сообщения и файлы получают чекбоксы, header — панель действий */
  private setSelecting(on: boolean): void {
    this.selecting = on;
    if (!on) this.selected.clear();
    const button = $('#chatSelect');
    button.setAttribute('aria-pressed', String(on));
    button.classList.toggle('active', on);
    button.title = on ? 'Выйти из выбора' : 'Выбрать сообщения и файлы для удаления';
    $('#chatSelectBar').hidden = !on;
    $('#chatList').classList.toggle('selecting', on);
    this.renderSelectable();
  }

  /** Отметить всё */
  private selectAll(): void {
    for (const item of this.chat.items) this.selected.add(item.id);
    this.renderSelectable();
  }

  private onSelectClick(id: number): void {
    const item = this.chat.items.find((i) => i.id === id);
    if (!item) return;
    if (this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.renderSelectBar();
    this.syncSelectCheck(item);
  }

  /** Чекбоксы ставятся и снимаются на месте: перерисовка пузырей пересоздавала бы картинки и сбивала прокрутку */
  private renderSelectable(): void {
    this.renderSelectBar();
    for (const it of this.chat.items) this.syncSelectCheck(it);
  }

  /** Чекбокс выбора в уже нарисованном пузыре: есть в режиме выбора, отражает отметку */
  private syncSelectCheck(item: ChatItem): void {
    const node = this.nodes.get(item.id);
    if (!node) return;
    const focused = node.querySelector('.msg-select') === document.activeElement;
    node.querySelector('.msg-select')?.remove();
    if (!this.selecting) return;
    const check = this.selectCheck(item);
    node.prepend(check);
    if (focused) check.focus({ preventScroll: true });
  }

  /** Панель действий: сколько отмечено и чем управлять */
  private renderSelectBar(): void {
    $('#chatSelectCount').textContent = String(this.selected.size);
    $<HTMLButtonElement>('#chatSelectDelete').disabled = this.selected.size === 0;
  }

  /** Одиночное удаление — после подтверждения: своё у собеседника не вернуть, чужое у себя — тоже */
  private confirmDelete(id: number): void {
    const item = this.chat.items.find((i) => i.id === id);
    if (!item) return;
    // Картинку узнаём по типу, а не по миниатюре: у принимаемой её ещё нет
    const isImage = item.kind === 'file' && Boolean(item.preview || (!item.mine && item.imageType));
    const what = item.kind === 'msg' ? 'сообщение' : `${isImage ? 'картинку' : 'файл'} «${item.name}»`;
    const inFlight = item.kind === 'file' && ['offered', 'sending', 'finishing', 'receiving'].includes(item.status);
    // Чужое удаляется только у себя, но незавершённая передача обрывается у обоих
    const where = item.mine ? 'у себя и у собеседника' : inFlight ? 'у себя (передача прервётся и у собеседника)' : 'у себя (у собеседника останется)';
    toast(`${inFlight ? 'Отменить передачу и удалить' : 'Удалить'} ${what} ${where}?`, 'warn', 0, {
      label: 'Удалить',
      onClick: () => this.chat.deleteItems([id]),
    });
  }

  /** Удаление отмеченных — после подтверждения, как и одиночное */
  private confirmDeleteSelected(): void {
    const items = this.chat.items.filter((i) => this.selected.has(i.id));
    if (!items.length) return;
    const count = (n: number, one: string, few: string, many: string) => `${n} ${pluralRu(n, one, few, many)}`;
    const own = items.filter((i) => i.mine).length;
    const peer = items.length - own;
    const inFlight = items.filter((i) => i.kind === 'file' && ['offered', 'sending', 'finishing', 'receiving'].includes(i.status)).length;
    const parts = [];
    if (own) parts.push(`${count(own, 'своё', 'своих', 'своих')} — у себя и у собеседника`);
    if (peer) parts.push(`${count(peer, 'чужое', 'чужих', 'чужих')} — только у себя`);
    const flight = inFlight ? `, ${count(inFlight, 'передача будет отменена', 'передачи будут отменены', 'передач будут отменены')}` : '';
    toast(`Удалить ${parts.join(', ')}${flight}?`, 'warn', 0, {
      label: 'Удалить',
      onClick: () => {
        this.chat.deleteItems(items.map((i) => i.id));
        this.setSelecting(false);
      },
    });
  }

  private togglePicker(anchor: HTMLElement, id: number, byKeyboard: boolean): void {
    if (this.pickerFor === id) return this.closePicker();
    this.pickerFor = id;
    this.pickerByKeyboard = byKeyboard;
    const root = this.pickerRoot;
    root.hidden = false;
    this.picker.render();
    const a = anchor.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    const margin = 8;
    root.style.left = `${Math.max(margin, Math.min(window.innerWidth - box.width - margin, a.right - box.width))}px`;
    // Не заезжать на верхнюю панель: там перетаскивание окна и его кнопки. Во весь экран панели нет
    const minTop = document.body.classList.contains('fs') ? margin : $('.topbar').getBoundingClientRect().bottom + margin;
    const above = a.top - box.height - 6;
    root.style.top = `${above >= minTop ? above : Math.max(minTop, Math.min(window.innerHeight - box.height - margin, a.bottom + 6))}px`;
    // Выбор стоит в конце документа: с клавиатуры до него иначе не дойти
    if (byKeyboard) root.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  }

  /** @param restoreFocus вернуть фокус на кнопку сообщения, если выбор открывали с клавиатуры */
  private closePicker(restoreFocus = false): void {
    const id = this.pickerFor;
    this.pickerFor = null;
    this.pickerRoot.hidden = true;
    if (restoreFocus && this.pickerByKeyboard && id !== null) this.nodes.get(id)?.querySelector<HTMLElement>('.reaction-add')?.focus({ preventScroll: true });
    this.pickerByKeyboard = false;
  }

  private pickReaction(key: string): void {
    const id = this.pickerFor;
    this.closePicker(true);
    if (id !== null && !this.chat.items.find((i) => i.id === id)?.reactions?.get(key)?.me) this.toggleReaction(id, key);
  }

  private onReaction(item: ChatItem, key: string, who: 'me' | 'peer', on: boolean, silent: boolean): void {
    if (on && !silent) this.freshReactions.add(`${item.id}:${key}`);
    this.renderItem(item, true);
    if (who === 'peer' && on && !silent && !this.open) this.notifyReaction(item, key);
  }

  /** Реакция при закрытой панели: короткое уведомление без содержимого спойлеров; частые — схлопываются */
  private notifyReaction(item: ChatItem, key: string): void {
    const now = performance.now();
    if (now - this.lastReactionToast < REACTION_TOAST_MS) return;
    this.lastReactionToast = now;
    const target = item.kind === 'msg' ? `«${hideSpoilers(item.text).slice(0, 60)}»` : `файл «${item.name}»`;
    toast(`${this.peerName()}: ${this.reactions.label(key)} на ${target}`, 'info', 3500, { label: 'Открыть чат', onClick: () => this.toggle(true) });
  }

  /** Файл реакции дошёл или вытеснен: перерисовать сообщения с этой реакцией */
  private refreshReaction(key: string): void {
    for (const item of this.chat.items) if (item.reactions?.has(key)) this.renderItem(item, true);
  }

  private onChange(item: ChatItem | null): void {
    this.renderStatus();
    if (!item) {
      this.renderAll();
      return;
    }
    const isNew = !this.nodes.has(item.id);
    this.renderItem(item);
    if (isNew && !item.mine) {
      this.notify(item);
      this.onIncoming(item);
    }
  }

  /** Перерисовать всю ленту: изменилось общее состояние (связь, сброс) */
  private renderAll(): void {
    this.renderSelectBar();
    const list = $('#chatList');
    const keep = list.scrollHeight - list.scrollTop; // расстояние до низа не должно измениться
    for (const it of this.chat.items) this.renderItem(it);
    list.scrollTop = list.scrollHeight - keep;
  }

  /** Сообщение или файл удалены: строка уходит из ленты, непрочитанное больше не считается */
  private onRemoved(item: ChatItem): void {
    const node = this.nodes.get(item.id);
    if (this.pickerFor === item.id) this.closePicker();
    this.sealedAuthors.delete(item.id);
    this.revealed.delete(`f${item.id}`);
    // Удалённую картинку не оставляем открытой во весь размер (миниатюра ещё не освобождена — src совпадает)
    const viewer = $<HTMLDialogElement>('#imageView');
    if (item.kind === 'file' && item.preview && viewer.open && $<HTMLImageElement>('#imageViewImg').src === item.preview) viewer.close();
    this.selected.delete(item.id); // выбранное могли удалить собеседнику, пока мы отмечали
    this.renderSelectBar();
    if (!node) return;
    this.nodes.delete(item.id);
    node.closest('.chat-row')?.remove();
    if (this.unread.delete(item.id)) this.renderBadge();
  }

  /**
   * Входящее: непрочитанное, если чат закрыт или окно не в фокусе (свёрнуто, спрятано в трей, поверх игра) —
   * счётчик и на кнопке чата, и в трее. Всплывающее уведомление — только при закрытом чате
   */
  private notify(item: ChatItem): void {
    if (this.open && document.hasFocus()) return;
    this.unread.add(item.id);
    this.renderBadge();
    if (this.open) return;
    const who = this.peerName();
    if (item.kind === 'msg') toast(`${who}: ${hideSpoilers(item.text).slice(0, 140)}`, 'info', 6000, { label: 'Ответить', onClick: () => this.toggle(true) });
    else if (item.auto) toast(`${who} прислал картинку «${item.name}»`, 'info', 6000, { label: 'Открыть чат', onClick: () => this.toggle(true) });
    else toast(`${who} предлагает файл «${item.name}» (${formatBytes(item.size)})`, 'info', 0, { label: 'Открыть чат', onClick: () => this.toggle(true) });
  }

  private renderBadge(): void {
    const badge = $('#chatBadge');
    badge.hidden = this.unread.size === 0;
    badge.textContent = this.unread.size > 99 ? '99+' : String(this.unread.size);
    void setTrayUnread(this.unread.size);
  }

  private renderStatus(): void {
    $('#chatStatus').textContent = this.chat.connected ? '' : 'нет связи — отправится позже';
  }

  /** Включает кнопку чата, когда есть с кем говорить */
  setAvailable(available: boolean): void {
    $<HTMLButtonElement>('#btnChat').disabled = !available && this.chat.items.length === 0;
  }

  /** @param reactionOnly изменились только реакции или отметка выбора: своё сообщение не должно прокручивать ленту вниз */
  private renderItem(item: ChatItem, reactionOnly = false): void {
    const list = $('#chatList');
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    let node = this.nodes.get(item.id);
    if (!node) {
      node = document.createElement('div');
      this.nodes.set(item.id, node);
      // Аватарка живёт рядом с пузырём: пузырь перерисовывается целиком, а её картинка не должна пересоздаваться
      const row = document.createElement('div');
      row.className = `chat-row${item.mine ? ' mine' : ''}`;
      row.append(this.messageAvatar(item.mine ? 'me' : 'peer'), node);
      list.append(row);
    }
    node.className = `chat-item${item.mine ? ' mine' : ''}${item.pending ? ' pending' : ''}`;
    if (node.querySelector('.rx-hover-live')) stopHoverPreview(); // mouseleave с убранного узла не придёт
    // Кнопки пересоздаются целиком: фокус возвращается на такую же кнопку, чтобы с клавиатуры не терялось место
    const focused = node.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : null;
    const focusAct = focused?.act;
    const focusKey = focused?.key;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${item.mine ? 'Вы' : (this.sealedAuthors.get(item.id) ?? this.peerName())} · ${time(item.ts)}${item.pending ? ' · ждёт связи' : ''}`;
    const kids: (HTMLElement | Node)[] = [meta, ...(item.kind === 'msg' ? this.messageBody(item) : this.fileBody(item)), ...this.reactionRow(item), this.messageTools(item)];
    if (this.selecting) kids.unshift(this.selectCheck(item));
    node.replaceChildren(...kids);
    if (focusAct) {
      const buttons = [...node.querySelectorAll<HTMLElement>('button[data-act]')];
      (buttons.find((b) => b.dataset.act === focusAct && b.dataset.key === focusKey) ?? node.querySelector<HTMLElement>('.reaction-add'))?.focus({ preventScroll: true });
    }
    if (atBottom || (item.mine && !reactionOnly)) this.scrollDown();
  }

  /** Панелька действий над сообщением: появляется при наведении, содержимое не закрывает */
  private messageTools(item: ChatItem): HTMLElement {
    const tools = document.createElement('div');
    tools.className = 'msg-tools';
    tools.append(this.reactionAddButton(item), ...this.copyButton(item), this.deleteButton(item));
    return tools;
  }

  private reactionAddButton(item: ChatItem): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'reaction-add';
    button.title = 'Поставить реакцию';
    button.innerHTML = iconSvg('smile');
    Object.assign(button.dataset, { act: 'react', id: String(item.id) });
    return button;
  }

  /** Копирование текста или картинки; у остальных файлов копировать нечего — для них «Показать в папке» */
  private copyButton(item: ChatItem): HTMLElement[] {
    if (item.kind === 'file' && !item.preview) return [];
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'msg-copy';
    button.title = item.kind === 'msg' ? 'Копировать текст' : 'Копировать картинку';
    button.innerHTML = iconSvg('copy');
    Object.assign(button.dataset, { act: 'copy', id: String(item.id) });
    return [button];
  }

  private async copyItem(id: number): Promise<void> {
    const item = this.chat.items.find((i) => i.id === id);
    if (!item) return;
    if (item.kind === 'file') {
      const img = this.nodes.get(id)?.querySelector<HTMLImageElement>('img.chat-thumb');
      if (img) await copyImage(img);
      return;
    }
    try {
      // Как на экране: без черт, которыми размечен спойлер
      await navigator.clipboard.writeText(item.text.replace(SPOILER_PATTERN, '$1'));
      toast('Сообщение скопировано', 'ok', 2000);
    } catch (err) {
      toast(`Не удалось скопировать сообщение: ${(err as Error).message}`, 'error');
    }
  }

  /** Удаление — своё у себя и у собеседника, чужое только у себя; кнопка появляется при наведении */
  private deleteButton(item: ChatItem): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'msg-delete';
    button.title = item.mine ? 'Удалить у себя и у собеседника' : 'Удалить у себя';
    button.innerHTML = iconSvg('trash');
    Object.assign(button.dataset, { act: 'delete', id: String(item.id) });
    return button;
  }

  /** Чекбокс выбора при массовом удалении */
  private selectCheck(item: ChatItem): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `msg-select${this.selected.has(item.id) ? ' checked' : ''}`;
    button.title = this.selected.has(item.id) ? 'Снять отметку' : 'Отметить для удаления';
    button.setAttribute('aria-pressed', String(this.selected.has(item.id)));
    Object.assign(button.dataset, { act: 'select', id: String(item.id) });
    button.innerHTML = iconSvg('check');
    return button;
  }

  /** Чипы под сообщением: реакция и счётчик, своя подсвечена; щелчок ставит или снимает */
  private reactionRow(item: ChatItem): HTMLElement[] {
    if (!item.reactions?.size) return [];
    const row = document.createElement('div');
    row.className = 'reaction-row';
    for (const [key, marks] of item.reactions) {
      const chip = document.createElement('button');
      chip.type = 'button';
      // Новая реакция: чип появляется один раз с анимацией, у встроенной ещё и своя анимация эмодзи
      const fresh = this.freshReactions.delete(`${item.id}:${key}`);
      const builtin = isBuiltinReaction(key);
      const pop = fresh ? ` pop${builtin ? ` ${reactionAnimClass(key)}` : ''}` : '';
      chip.className = `reaction-chip${marks.me ? ' mine' : ''}${pop}`;
      if (fresh) {
        // Класс снимается сразу: иначе выход панели из display: none запускал бы анимацию заново при каждом открытии чата
        const finish = (e: AnimationEvent) => {
          if (e.type === 'animationend' && builtin && e.target === chip) return; // у эмодзи анимация длиннее, чем у чипа
          chip.classList.remove('pop', reactionAnimClass(key));
        };
        chip.addEventListener('animationend', finish);
        chip.addEventListener('animationcancel', finish);
      }
      chip.title = this.reactions.label(key);
      Object.assign(chip.dataset, { act: 'toggle-reaction', id: String(item.id), key });
      const count = document.createElement('span');
      count.className = 'reaction-count';
      count.textContent = String(Number(marks.me) + Number(marks.peer));
      chip.append(reactionGlyph(key, this.reactions), count);
      if (!builtin) bindHoverPreview(chip, key, this.reactions); // в чипе статичная картинка, живая — под курсором; заодно подгрузит файл
      row.append(chip);
    }
    return [row];
  }

  private messageAvatar(who: AvatarWho): HTMLElement {
    const el = document.createElement('span');
    el.className = 'avatar avatar-chat';
    el.dataset.who = who;
    const { media, name } = this.avatar(who);
    renderAvatarThumb(el, avatarThumbSrc(media), name, media?.crop);
    return el;
  }

  /** Собеседник ушёл или сменился: его сообщения остаются за ним — с его именем и буквой, без аватарки */
  sealPeerHistory(name: string): void {
    for (const item of this.chat.items) if (!item.mine && !this.sealedAuthors.has(item.id)) this.sealedAuthors.set(item.id, name);
    for (const el of $('#chatList').querySelectorAll<HTMLElement>('.avatar[data-who="peer"]')) {
      delete el.dataset.who; // дальше updateAvatars эти кружки не трогает
      renderAvatarThumb(el, null, name);
    }
  }

  /** Аватарка или имя сменились: обновляет кружки у всех сообщений */
  updateAvatars(): void {
    for (const who of ['me', 'peer'] as const) {
      const { media, name } = this.avatar(who);
      const src = avatarThumbSrc(media);
      const key = `${src ?? ''}|${name}`;
      const crop = media?.crop;
      const circles = () => $('#chatList').querySelectorAll<HTMLElement>(`.avatar[data-who="${who}"]`);
      if (this.avatarKeys[who] !== key) {
        this.avatarKeys[who] = key;
        this.avatarCrops[who] = crop;
        for (const el of circles()) renderAvatarThumb(el, src, name, crop);
      } else if (this.avatarCrops[who] !== crop) {
        // Сменилось только кадрирование: GIF в кружках не должен начинаться сначала
        this.avatarCrops[who] = crop;
        if (crop) for (const el of circles()) updateAvatarThumbCrop(el, crop);
      }
    }
  }

  /** Текст со ссылками (открываются в браузере), спойлерами ||…|| и карточка первой ссылки */
  private messageBody(item: MessageItem): Node[] {
    const text = document.createElement('div');
    const linkify = (target: HTMLElement, s: string) => {
      let last = 0;
      for (const match of s.matchAll(URL_PATTERN)) {
        const at = match.index ?? 0;
        target.append(s.slice(last, at));
        const link = document.createElement('a');
        link.href = match[0];
        link.textContent = match[0];
        link.className = 'chat-link';
        link.title = 'Открыть в браузере';
        target.append(link);
        last = at + match[0].length;
      }
      target.append(s.slice(last));
    };
    let last = 0;
    let n = 0;
    for (const match of item.text.matchAll(SPOILER_PATTERN)) {
      const at = match.index ?? 0;
      linkify(text, item.text.slice(last, at));
      const key = `${item.id}:${n++}`;
      const spoiler = document.createElement('span');
      spoiler.className = `spoiler${this.revealed.has(key) ? ' revealed' : ''}`;
      spoiler.dataset.spoiler = key;
      spoiler.title = 'Спойлер — щёлкните, чтобы показать';
      linkify(spoiler, match[1]);
      text.append(spoiler);
      last = at + match[0].length;
    }
    linkify(text, item.text.slice(last));
    const parts: Node[] = [text];
    const p = item.preview;
    if (p) {
      const card = document.createElement('a');
      card.href = p.url;
      card.className = 'link-card';
      card.title = p.url;
      if (p.image) {
        const media = document.createElement('div');
        media.className = `link-card-media${p.video ? ' video' : ''}`;
        const img = document.createElement('img');
        img.src = p.image;
        img.alt = '';
        media.append(img);
        card.append(media);
      }
      const body = document.createElement('div');
      body.className = 'link-card-body';
      for (const [cls, value] of [['link-card-site', p.site], ['link-card-title', p.title], ['link-card-desc', p.description]] as const) {
        if (!value) continue;
        const line = document.createElement('div');
        line.className = cls;
        line.textContent = value;
        body.append(line);
      }
      card.append(body);
      parts.push(card);
    }
    return parts;
  }

  private fileBody(t: Transfer): HTMLElement[] {
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = `${t.name} · ${formatBytes(t.size)}`;
    const parts: HTMLElement[] = [];
    if (t.preview) {
      const img = document.createElement('img');
      img.className = 'chat-thumb';
      img.src = t.preview;
      img.alt = t.name;
      img.title = 'Открыть во весь размер (Ctrl+C — скопировать)';
      if (t.spoiler) {
        const key = `f${t.id}`;
        const wrap = document.createElement('div');
        wrap.className = `spoiler spoiler-media${this.revealed.has(key) ? ' revealed' : ''}`;
        wrap.dataset.spoiler = key;
        wrap.title = 'Спойлер — щёлкните, чтобы показать';
        wrap.append(img);
        parts.push(wrap);
      } else {
        parts.push(img);
      }
    }
    parts.push(name);
    const done = t.mine ? t.sent : t.received;
    if (['sending', 'receiving', 'finishing'].includes(t.status)) {
      const bar = document.createElement('progress');
      bar.max = Math.max(1, t.size);
      bar.value = done;
      parts.push(bar);
    }
    const status = document.createElement('div');
    status.className = 'meta';
    const speed = t.speed > 0 && ['sending', 'receiving'].includes(t.status) ? ` · ${formatBytes(t.speed)}/с` : '';
    const progress = ['sending', 'receiving'].includes(t.status) ? ` · ${formatBytes(done)} из ${formatBytes(t.size)}` : '';
    status.textContent = `${STATUS[t.status]?.(t) ?? t.status}${progress}${speed}`;
    parts.push(status);

    const actions = document.createElement('div');
    actions.className = 'actions';
    const button = (act: string, label: string, primary = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      Object.assign(b.dataset, { act, id: String(t.id) });
      if (primary) b.className = 'primary';
      actions.append(b);
      return b;
    };
    if (!t.mine && t.status === 'offered') {
      button('accept', 'Принять', true);
      button('reject', 'Отклонить');
    } else if (['offered', 'sending', 'finishing', 'receiving'].includes(t.status)) {
      button('cancel', 'Отменить');
    } else if (t.saving) {
      button('save', 'Сохранение…').disabled = true;
    } else if (this.chat.hasFile(t)) {
      // Принятый в «Загрузки», сохранённый или свой, выбранный с диска
      button('reveal', 'Показать в папке');
    } else if ((t.mine && t.file) || (!t.mine && t.status === 'done' && t.blob)) {
      // Картинка только в памяти (принятая или своя, вставленная из буфера обмена)
      button('save', 'Сохранить').title = 'Сохранить в «Загрузки\\DuoStream» и показать в папке';
    }
    if (actions.children.length) parts.push(actions);
    return parts;
  }

  private scrollDown(): void {
    const list = $('#chatList');
    list.scrollTop = list.scrollHeight;
  }
}
