/**
 * Рисунок зрителя поверх экрана стримера: прозрачное окно ровно над тем, что показывается, — над всем экраном или
 * над окном (его положение сообщает процесс захвата, native/capture). Клики проходят насквозь, фокус не забирается.
 * В захват экрана окно не попадает (setContentProtection): иначе зритель видел бы свои линии дважды, второй раз —
 * с задержкой. Видно, только пока на нём что-то нарисовано. Поверх эксклюзивного полноэкранного режима не видно.
 */
import { BrowserWindow, desktopCapturer, screen, type Rectangle } from 'electron';
import type { DrawSegmentData } from '../shared/duo-api';

/** Обычные линии живут меньше 5 с (js/draw.ts); после этого окно не нужно, если нет оставленных («Не исчезает») */
const IDLE_MS = 9000;

export class DrawOverlay {
  private readonly preload: string;
  private readonly url: string;
  private win: BrowserWindow | null = null;
  private loaded = false;
  private queue: DrawSegmentData[] = [];
  private idle: NodeJS.Timeout | undefined;
  /** На окне что-то нарисовано (пусть и свёрнутом сейчас вместе с источником) */
  private active = false;
  /** Линии, которые сами не исчезнут */
  private readonly kept = new Set<number>();
  private target: 'screen' | 'window' | null = null;
  private targetId = 0;
  private bounds: Rectangle | null = null;
  /** Положение окна от процесса захвата: приходит раньше, чем интерфейс сообщает об источнике */
  private windowBounds: { session: number; rect: Rectangle | null } = { session: 0, rect: null };

  constructor({ preload, url }: { preload: string; url: string }) {
    this.preload = preload;
    this.url = url;
  }

  /** Что сейчас показывается: id из desktopCapturer; null — ничего (или положение источника неизвестно) */
  async setTarget(sourceId: string | null): Promise<void> {
    const id = ++this.targetId;
    this.target = null;
    this.bounds = null;
    this.hide();
    if (sourceId?.startsWith('window:')) {
      this.target = 'window';
      this.bounds = this.windowBounds.rect;
    } else if (sourceId?.startsWith('screen:')) {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      if (id !== this.targetId) return; // пока искали, источник сменился
      const source = sources.find((s) => s.id === sourceId);
      const display = screen.getAllDisplays().find((d) => String(d.id) === String(source?.display_id));
      this.target = display ? 'screen' : null;
      this.bounds = display?.bounds ?? null;
    }
  }

  /** @param rect физические пиксели; null — окно свёрнуто */
  setWindowRect(session: number, rect: Rectangle | null): void {
    if (session < this.windowBounds.session) return; // прежний захват, который вот-вот остановится
    const dip = rect && screen.screenToDipRect(null, rect);
    this.windowBounds = { session, rect: dip };
    if (this.target !== 'window') return;
    this.bounds = dip;
    const win = this.win;
    if (!win || win.isDestroyed() || !this.active) return;
    if (!dip) return win.hide(); // источник свёрнут; развернут — рисунок вернётся
    win.setBounds(dip);
    if (!win.isVisible()) win.showInactive();
  }

  draw(segment: DrawSegmentData): void {
    if (!this.target || !this.bounds) return;
    const win = this.ensure();
    if (this.loaded) win.webContents.send('draw:segment', segment);
    else if (this.queue.length < 300) this.queue.push(segment);
    if (!win.isVisible()) {
      win.setBounds(this.bounds);
      win.showInactive();
    }
    this.active = true;
    if (segment.style?.keep) this.kept.add(segment.id);
    this.armIdle();
  }

  erase(id: number | null): void {
    if (id === null) this.kept.clear();
    else this.kept.delete(id);
    if (!this.active || !this.win || this.win.isDestroyed()) return;
    this.queue = id === null ? [] : this.queue.filter((s) => s.id !== id);
    this.win.webContents.send('draw:erase', id);
    this.armIdle();
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    if (!this.kept.size) this.idle = setTimeout(() => this.hide(), IDLE_MS);
  }

  private ensure(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const win = new BrowserWindow({
      ...this.bounds!,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      enableLargerThanScreen: true,
      webPreferences: { preload: this.preload, contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true);
    win.setContentProtection(true);
    this.loaded = false;
    win.webContents.on('did-finish-load', () => {
      this.loaded = true;
      for (const segment of this.queue.splice(0)) win.webContents.send('draw:segment', segment);
    });
    void win.loadURL(this.url);
    this.win = win;
    return win;
  }

  private hide(): void {
    clearTimeout(this.idle);
    this.queue = [];
    this.active = false;
    this.kept.clear();
    if (!this.win || this.win.isDestroyed()) return;
    this.win.webContents.send('draw:erase', null);
    this.win.hide();
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  destroy(): void {
    clearTimeout(this.idle);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}
