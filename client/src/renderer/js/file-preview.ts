// Предпросмотр прикреплённых файлов до отправки: картинка, видео, звук, начало текста; у остальных — имя и размер.
// Файл никуда не уходит и целиком в память не читается: видео и звук играют с диска, у текста берётся начало.
import { $, iconSvg } from './ui.ts';

const TEXT_BYTES = 64 * 1024;

const VIDEO = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i;
const AUDIO = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;

/** Начало текстового файла или null, если это не текст */
async function readText(file: File): Promise<string | null> {
  const bytes = new Uint8Array(await file.slice(0, TEXT_BYTES).arrayBuffer());
  const decode = (encoding: string, fatal = false) => new TextDecoder(encoding, { fatal }).decode(bytes, { stream: true });
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode('utf-16le');
  // Управляющие символы, кроме табуляции и переводов строк, в тексте не встречаются
  if (bytes.some((b) => b < 9 || (b > 13 && b < 32 && b !== 27))) return null;
  try {
    return decode('utf-8', true);
  } catch {
    return decode('windows-1251'); // старые русские .txt
  }
}

export class FilePreview {
  private readonly dialog = $<HTMLDialogElement>('#filePreview');
  private readonly body = $('#filePreviewBody');
  private readonly size: (n: number) => string;
  private readonly onRemove: (file: File) => void;
  private files: File[] = [];
  private index = 0;
  private url: string | null = null;

  constructor({ size, onRemove }: { size: (n: number) => string; onRemove: (file: File) => void }) {
    this.size = size;
    this.onRemove = onRemove;
    $('#filePreviewPrev').addEventListener('click', () => this.step(-1));
    $('#filePreviewNext').addEventListener('click', () => this.step(1));
    $('#filePreviewClose').addEventListener('click', () => this.dialog.close());
    $('#filePreviewRemove').addEventListener('click', () => this.removeCurrent());
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.dialog.close(); // щелчок мимо окна
    });
    this.dialog.addEventListener('close', () => this.clear());
    this.dialog.addEventListener('keydown', (e) => {
      if ((e.target as Element).closest('video, audio')) return; // там стрелки перематывают
      if (e.key === 'ArrowLeft') this.step(-1);
      else if (e.key === 'ArrowRight') this.step(1);
    });
  }

  /** Открытая сейчас картинка — для Ctrl+C */
  get image(): HTMLImageElement | null {
    return this.dialog.open ? this.body.querySelector('img') : null;
  }

  open(files: File[], index: number): void {
    this.files = [...files];
    this.index = index;
    this.render();
    this.dialog.showModal();
  }

  private step(by: number): void {
    const next = this.index + by;
    if (next < 0 || next >= this.files.length) return;
    this.index = next;
    this.render();
  }

  private removeCurrent(): void {
    const [file] = this.files.splice(this.index, 1);
    if (file) this.onRemove(file);
    if (!this.files.length) return this.dialog.close();
    this.index = Math.min(this.index, this.files.length - 1);
    this.render();
  }

  /** Убрать содержимое: видео и звук замолкают, ссылка на файл освобождается */
  private clear(): void {
    for (const media of this.body.querySelectorAll('video, audio')) (media as HTMLMediaElement).pause();
    this.body.replaceChildren();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }

  private render(): void {
    this.clear();
    const file = this.files[this.index];
    $('#filePreviewName').textContent = file.name;
    $('#filePreviewInfo').textContent = `${this.size(file.size)}${this.files.length > 1 ? ` · ${this.index + 1} из ${this.files.length}` : ''}`;
    $<HTMLButtonElement>('#filePreviewPrev').hidden = this.files.length < 2;
    $<HTMLButtonElement>('#filePreviewNext').hidden = this.files.length < 2;
    $<HTMLButtonElement>('#filePreviewPrev').disabled = this.index === 0;
    $<HTMLButtonElement>('#filePreviewNext').disabled = this.index === this.files.length - 1;

    const tag = file.type.startsWith('image/') ? 'img' : file.type.startsWith('video/') || VIDEO.test(file.name) ? 'video' : file.type.startsWith('audio/') || AUDIO.test(file.name) ? 'audio' : null;
    if (!tag) {
      void this.showText(file);
      return;
    }
    const media = document.createElement(tag);
    if (media instanceof HTMLMediaElement) media.controls = true;
    // Формат, который Chromium не умеет (HEIC, некоторые MKV): отправке это не мешает
    media.addEventListener('error', () => media.isConnected && this.showNothing());
    media.src = this.url = URL.createObjectURL(file);
    this.body.append(media);
  }

  private async showText(file: File): Promise<void> {
    const text = file.size ? await readText(file).catch(() => null) : null;
    if (!this.dialog.open || this.files[this.index] !== file) return; // пока читали, открыли другой
    if (text === null) return this.showNothing(file.size ? undefined : 'Файл пустой');
    const pre = document.createElement('pre');
    pre.textContent = text + (file.size > TEXT_BYTES ? '\n\n… показано начало файла' : '');
    pre.tabIndex = 0;
    this.body.replaceChildren(pre);
  }

  private showNothing(text = 'Этот файл здесь не показать, но отправить можно'): void {
    const box = document.createElement('div');
    box.className = 'file-preview-none';
    box.innerHTML = iconSvg('clip');
    box.append(text);
    this.body.replaceChildren(box);
  }
}
