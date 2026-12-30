// Панель инструментов рисования над видео: инструмент, цвет, толщина, «не исчезает», отмена и «стереть всё».
import { $, iconSvg } from './ui.ts';
import { DEFAULT_STYLE, DRAW_COLORS, DRAW_TOOLS, DRAW_WIDTHS, type DrawStyle, type DrawTool } from './draw.ts';

const TOOL_NAME: Record<DrawTool, string> = {
  pen: 'Карандаш',
  marker: 'Маркер',
  arrow: 'Стрелка',
  rect: 'Прямоугольник',
  ellipse: 'Овал',
  laser: 'Указка — следует за мышью, нажимать не нужно',
};
const COLOR_NAME = ['Красный', 'Жёлтый', 'Зелёный', 'Синий', 'Белый', 'Чёрный'];
const WIDTH_NAME = ['Тонко', 'Средне', 'Толсто'];
const STORAGE_KEY = 'drawStyle';

export class DrawToolbar {
  style: DrawStyle = { ...DEFAULT_STYLE };
  private readonly root = $('#drawToolbar');

  constructor({ onUndo, onClear, onClose }: { onUndo: () => void; onClear: () => void; onClose: () => void }) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<DrawStyle>;
      if (DRAW_TOOLS.includes(saved.tool as DrawTool)) this.style.tool = saved.tool as DrawTool;
      if (DRAW_COLORS[saved.color ?? -1]) this.style.color = saved.color!;
      if (DRAW_WIDTHS[saved.width ?? -1]) this.style.width = saved.width!;
      this.style.keep = saved.keep === true;
    } catch {
      // запомненного нет или оно испорчено — значения по умолчанию
    }
    const button = (title: string, html: string, onClick: () => void, dataset: Record<string, string> = {}) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'icon-btn switch';
      el.title = title;
      el.innerHTML = html; // только свои значки
      Object.assign(el.dataset, dataset);
      el.addEventListener('click', onClick);
      return el;
    };
    const divider = () => Object.assign(document.createElement('span'), { className: 'divider' });
    const colors = DRAW_COLORS.map((color, i) => {
      const el = button(COLOR_NAME[i], '<i class="swatch"></i>', () => this.set({ color: i }), { color: String(i) });
      el.querySelector<HTMLElement>('i')!.style.background = color;
      return el;
    });
    const widths = DRAW_WIDTHS.map((_, i) => button(WIDTH_NAME[i], `<i class="nib nib-${i}"></i>`, () => this.set({ width: i }), { width: String(i) }));
    this.root.replaceChildren(
      ...DRAW_TOOLS.map((tool) => button(TOOL_NAME[tool], iconSvg(`draw-${tool}`), () => this.set({ tool }), { tool })),
      divider(),
      ...colors,
      divider(),
      ...widths,
      divider(),
      button('Не исчезает: рисунок остаётся, пока его не сотрут', iconSvg('pin'), () => this.set({ keep: !this.style.keep }), { keep: '' }),
      button('Убрать последнее (Ctrl+Z)', iconSvg('undo'), onUndo),
      button('Стереть всё', iconSvg('trash'), onClear),
      button('Закончить рисовать (Esc)', iconSvg('close'), onClose),
    );
    this.mark();
  }

  private set(change: Partial<DrawStyle>): void {
    Object.assign(this.style, change);
    this.mark();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.style));
    } catch {
      // не критично
    }
  }

  private mark(): void {
    const { tool, color, width, keep } = this.style;
    for (const el of this.root.querySelectorAll<HTMLElement>('button')) {
      const d = el.dataset;
      const on = d.tool === tool || d.color === String(color) || d.width === String(width) || (d.keep !== undefined && keep);
      el.setAttribute('aria-pressed', String(on));
    }
  }
}
