// Звуковая панель: встроенные звуки (sounds.ts) и свои файлы. Щелчок — звук играет у обоих.
import { $, iconSvg, toast } from './ui.ts';
import { BUILTIN_SOUNDS } from './sounds.ts';
import type { ReactionSound } from './reaction-sound.ts';
import type { ReactionSync } from './reaction-sync.ts';

const PICTURE_SIDE = 96;

/**
 * Свой звук передаётся собеседнику как реакция со звуком, а ей нужна картинка — рисуем значок с нотой. Нижняя строка
 * пикселей — hash звука: ключ реакции — hash картинки, у разных звуков он должен быть разным
 */
async function soundPicture(hash: string): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(PICTURE_SIDE, PICTURE_SIDE);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = `hsl(${parseInt(hash.slice(0, 4), 16) % 360} 55% 42%)`;
  ctx.beginPath();
  ctx.roundRect(0, 0, PICTURE_SIDE, PICTURE_SIDE, 20);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = '60px "Segoe UI Symbol", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('♪', PICTURE_SIDE / 2, PICTURE_SIDE / 2);
  for (let i = 0; i < 11; i++) {
    ctx.fillStyle = `#${hash.slice(i * 6, i * 6 + 6).padEnd(6, '0')}`;
    ctx.fillRect(20 + i, PICTURE_SIDE - 1, 1, 1);
  }
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

export class SoundPanel {
  private readonly root = $('#soundPanel');
  private readonly sync: ReactionSync;
  private readonly player: () => ReactionSound | null;
  private readonly enabled: () => boolean;

  constructor(sync: ReactionSync, { player, enabled, onPlay }: { player: () => ReactionSound | null; enabled: () => boolean; onPlay: (key: string) => void }) {
    this.sync = sync;
    this.player = player;
    this.enabled = enabled;
    this.root.addEventListener('click', (e) => {
      const target = e.target as Element;
      const remove = target.closest<HTMLElement>('[data-remove]');
      if (remove) return void this.remove(remove.dataset.remove!);
      const key = target.closest<HTMLElement>('[data-sound]')?.dataset.sound;
      if (key) onPlay(key);
      else if (target.closest('.sound-add')) void this.add();
    });
    sync.on('change', ({ key }) => key === null && !this.root.hidden && this.render());
  }

  render(): void {
    const title = Object.assign(document.createElement('h3'), { textContent: 'Звуки — слышат оба' });
    const grid = Object.assign(document.createElement('div'), { className: 'sound-grid' });
    const item = (key: string, icon: string, name: string, own: boolean) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sound';
      button.dataset.sound = key;
      button.title = name;
      const emoji = Object.assign(document.createElement('span'), { className: 'sound-emoji', textContent: icon });
      const label = Object.assign(document.createElement('span'), { className: 'sound-name', textContent: name });
      button.append(emoji, label);
      if (own) {
        const remove = Object.assign(document.createElement('span'), { className: 'sound-remove', title: 'Удалить звук' });
        remove.dataset.remove = key;
        remove.innerHTML = iconSvg('close');
        button.append(remove);
      }
      return button;
    };
    // Свои — первыми: ради них панель и открывают
    grid.append(...this.sync.ownSounds.map((s) => item(s.id, '🎵', s.name, true)), ...BUILTIN_SOUNDS.map((s) => item(`s:${s.id}`, s.emoji, s.name, false)));
    const add = Object.assign(document.createElement('button'), { type: 'button', className: 'sound-add ghost', textContent: 'Добавить свой звук…' });
    add.title = 'MP3, OGG, WAV, M4A или FLAC до 2 МБ; играют первые 5 секунд';
    const nodes: Node[] = [title, grid, add];
    if (!this.enabled()) nodes.push(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'У вас эти звуки выключены: «Настройки» → «Реакции». Собеседник их услышит.' }));
    this.root.replaceChildren(...nodes);
  }

  private async add(): Promise<void> {
    const picked = await window.duo.reactions.pickSound();
    if (!picked.ok) return toast(picked.error, 'warn', 7000);
    const { file } = picked;
    if (!file) return;
    try {
      const blob = new Blob([file.data as BlobPart], { type: file.mime });
      if (!(await this.player()?.hasAudio(file.hash, blob))) throw new Error('файл не удалось раскодировать');
      const result = await window.duo.reactions.createSound({ name: file.name || 'Звук', picture: await soundPicture(file.hash) });
      if (!result.ok) throw new Error(result.error);
      this.sync.addOwn(result.reaction);
      toast(`Звук «${result.reaction.name}» добавлен`, 'ok', 2500);
    } catch (err) {
      void window.duo.reactions.cancelPick().catch(() => {});
      toast(`Звук не добавлен: ${(err as Error).message}`, 'warn', 7000);
    }
  }

  private async remove(id: string): Promise<void> {
    const name = this.sync.label(id);
    const result = await window.duo.reactions.remove(id);
    if (!result.ok) return toast(`Не удалось удалить: ${result.error}`, 'warn');
    this.sync.removeOwn(id);
    toast(`Звук «${name}» удалён`, 'info', 2500);
  }
}
