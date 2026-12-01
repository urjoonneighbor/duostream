/**
 * Значок в трее. Крестик окна не выходит из приложения, а прячет окно в трей: звонок, трансляция,
 * горячие клавиши и оверлей продолжают работать. Об этом при первом закрытии за запуск предупреждает
 * всплывающее уведомление. Выход — «Выйти» в меню значка.
 */
import { Menu, Tray, nativeImage, type BrowserWindow, type NativeImage } from 'electron';

export class AppTray {
  private readonly icon: string;
  private readonly onQuit: () => void;
  private tray: Tray | null = null;
  private win: BrowserWindow | null = null;
  quitting = false;
  private warned = false;
  /** Непрочитанные в чате и значок с их числом (рисует страница, js/tray-badge.ts) */
  private unread = 0;
  private badge: NativeImage | null = null;
  /** Кружок с числом на кнопке окна в панели задач */
  private overlay: NativeImage | null = null;

  constructor({ icon, onQuit }: { icon: string; onQuit: () => void }) {
    this.icon = icon;
    this.onQuit = onQuit;
  }

  private baseImage(): NativeImage {
    return nativeImage.createFromPath(this.icon).resize({ width: 32, height: 32, quality: 'best' });
  }

  create(): void {
    if (this.tray) return;
    this.tray = new Tray(this.baseImage());
    this.applyUnread();
    this.tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Открыть DuoStream', click: () => this.show() },
        { type: 'separator' },
        { label: 'Выйти', click: () => this.onQuit() },
      ]),
    );
    this.tray.on('click', () => this.show());
  }

  attach(win: BrowserWindow): void {
    this.win = win;
    win.on('close', (event) => {
      if (this.quitting) return;
      event.preventDefault();
      win.hide();
      if (this.warned) return;
      this.warned = true;
      this.tray?.displayBalloon({
        iconType: 'info',
        title: 'DuoStream свёрнут в трей',
        content: 'Звонок и трансляция продолжаются. Чтобы выйти, щёлкните значок правой кнопкой → «Выйти».',
      });
    });
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    // Кнопка в панели задач появляется чуть позже события — наложение ставим следующим тиком
    const reapply = () => setImmediate(() => this.applyOverlay());
    win.on('show', reapply);
    win.on('restore', reapply);
    // Страницу перезагрузили: её счётчик начинается с нуля — старое число не должно висеть
    win.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.setUnread(0, null, null);
    });
  }

  show(): void {
    const win = this.win;
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /**
   * Непрочитанные в чате: число на значке трея и на кнопке окна (если страница их нарисовала) и в подсказке;
   * 0 — обычный значок
   */
  setUnread(count: number, badge: NativeImage | null, overlay: NativeImage | null): void {
    this.unread = count;
    this.badge = count && badge && !badge.isEmpty() ? badge : null;
    this.overlay = count && overlay && !overlay.isEmpty() ? overlay : null;
    this.applyUnread();
    this.applyOverlay();
  }

  private applyUnread(): void {
    if (!this.tray) return;
    this.tray.setImage(this.badge ?? this.baseImage());
    this.tray.setToolTip(this.unread ? `DuoStream — непрочитанных в чате: ${this.unread}` : 'DuoStream');
  }

  /**
   * Кружок на кнопке окна в панели задач. У спрятанного в трей окна кнопки нет, а новая кнопка при показе
   * рождается без наложения — поэтому ставим его заново при каждом показе окна
   */
  private applyOverlay(): void {
    const win = this.win;
    if (process.platform !== 'win32' || !win || win.isDestroyed() || !win.isVisible()) return;
    win.setOverlayIcon(this.overlay, this.overlay ? `Непрочитанных в чате: ${this.unread}` : '');
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = null;
  }
}
