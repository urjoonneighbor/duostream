// Рисование поверх трансляции. Рисует зритель; рисунок виден у него на видео, у стримера — на предпросмотре и на самом
// экране (src/main/draw-overlay.ts). Координаты — доли кадра (0..1), поэтому размеры окон у сторон могут быть любыми.
// Обычно рисунок сам исчезает через несколько секунд; с «Не исчезает» остаётся, пока его не сотрут.

export const DRAW_TOOLS = ['pen', 'marker', 'arrow', 'rect', 'ellipse', 'laser'] as const;
export type DrawTool = (typeof DRAW_TOOLS)[number];
export const DRAW_COLORS = ['#ff4060', '#ffd23f', '#3ddc84', '#3fa7ff', '#ffffff', '#101014'] as const;
export const DRAW_WIDTHS = [1, 2, 3.5] as const;

export interface DrawStyle {
  tool: DrawTool;
  /** Номер в DRAW_COLORS */
  color: number;
  /** Номер в DRAW_WIDTHS */
  width: number;
  /** Не исчезает сам */
  keep: boolean;
}

export const DEFAULT_STYLE: DrawStyle = { tool: 'pen', color: 0, width: 0, keep: false };

/** Кусок линии. Точки подряд: x, y, x, y… У стрелки, прямоугольника и овала важны только первая и последняя */
export interface DrawSegment {
  id: number;
  points: number[];
  end: boolean;
  /**
   * В каждом куске: линию, долго стоявшую без движения, слой уже убрал и начнёт с этого куска заново.
   * Нет — перо по умолчанию (так рисует версия без инструментов)
   */
  style?: DrawStyle;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const LIFE_MS = 4000; // сколько законченная линия видна целиком
const FADE_MS = 700;
const LASER_MS = 700; // хвост указки
const STALLED_MS = 8000; // конец линии не пришёл (обрыв связи) — всё равно убираем
const MAX_STROKES = 200;
const MAX_POINTS = 4000; // чисел в одной линии
const MAX_SEGMENT = 256; // чисел в одном куске от собеседника
const SEND_MS = 33;

const isIndex = (v: unknown, list: readonly unknown[]): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < list.length;

function parseStyle(raw: unknown): DrawStyle | undefined {
  const s = raw as Partial<DrawStyle> | null | undefined;
  if (!s || typeof s !== 'object' || !DRAW_TOOLS.includes(s.tool as DrawTool) || !isIndex(s.color, DRAW_COLORS) || !isIndex(s.width, DRAW_WIDTHS)) return undefined;
  return { tool: s.tool as DrawTool, color: s.color, width: s.width, keep: s.keep === true && s.tool !== 'laser' };
}

/** Кусок от собеседника: только числа в пределах кадра и разумного размера */
export function parseSegment(raw: Record<string, unknown>): DrawSegment | null {
  const { id, p, end } = raw;
  if (!Number.isSafeInteger(id) || !Array.isArray(p) || p.length > MAX_SEGMENT || p.length % 2) return null;
  if (!p.every((v) => typeof v === 'number' && v >= 0 && v <= 1)) return null;
  return { id: id as number, points: p as number[], end: end === true, style: parseStyle(raw.s) };
}

/** Где внутри элемента лежит кадр при object-fit: contain */
export function containRect(boxWidth: number, boxHeight: number, width: number, height: number): Rect {
  if (!width || !height) return { x: 0, y: 0, width: boxWidth, height: boxHeight };
  const k = Math.min(boxWidth / width, boxHeight / height);
  return { x: (boxWidth - width * k) / 2, y: (boxHeight - height * k) / 2, width: width * k, height: height * k };
}

type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Stroke {
  id: number;
  who: 'me' | 'peer';
  style: DrawStyle;
  points: number[];
  /** Когда пришла каждая точка — для хвоста указки */
  times: number[];
  touchedAt: number;
  endedAt: number | null;
}

function shapePath(s: Stroke, r: Rect, width: number): Path2D {
  const px = (i: number) => r.x + s.points[i] * r.width;
  const py = (i: number) => r.y + s.points[i + 1] * r.height;
  const path = new Path2D();
  const last = s.points.length - 2;
  const [x0, y0, x1, y1] = [px(0), py(0), px(last), py(last)];
  if (s.style.tool === 'rect') path.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
  else if (s.style.tool === 'ellipse') path.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.abs(x1 - x0) / 2, Math.abs(y1 - y0) / 2, 0, 0, Math.PI * 2);
  else if (s.style.tool === 'arrow') {
    path.moveTo(x0, y0);
    path.lineTo(x1, y1);
    const angle = Math.atan2(y1 - y0, x1 - x0);
    const head = Math.min(Math.hypot(x1 - x0, y1 - y0) * 0.5, width * 5);
    for (const side of [-0.5, 0.5]) {
      path.moveTo(x1, y1);
      path.lineTo(x1 - head * Math.cos(angle + side), y1 - head * Math.sin(angle + side));
    }
  } else {
    path.moveTo(x0, y0);
    // Точка — линия нулевой длины с круглыми концами
    if (last === 0) path.lineTo(x0, y0);
    for (let i = 2; i < s.points.length; i += 2) path.lineTo(px(i), py(i));
  }
  return path;
}

/** Слой с рисунком: сам перерисовывается, пока на нём что-то меняется */
export class DrawLayer {
  private readonly canvas: HTMLCanvasElement;
  private readonly frame: () => Rect;
  private readonly strokes = new Map<string, Stroke>();
  private raf = 0;

  /** @param frame где на холсте лежит кадр (в пикселях CSS) */
  constructor(canvas: HTMLCanvasElement, frame: () => Rect) {
    this.canvas = canvas;
    this.frame = frame;
    // Оставленный рисунок не перерисовывается постоянно (в игре это лишняя нагрузка) — только когда холст изменился
    new ResizeObserver(() => this.strokes.size && this.schedule()).observe(canvas);
  }

  add(segment: DrawSegment, who: 'me' | 'peer'): void {
    const key = `${who}:${segment.id}`;
    let stroke = this.strokes.get(key);
    if (!stroke) {
      if (this.strokes.size >= MAX_STROKES) this.strokes.delete(this.strokes.keys().next().value!);
      stroke = { id: segment.id, who, style: segment.style ?? DEFAULT_STYLE, points: [], times: [], touchedAt: 0, endedAt: null };
      this.strokes.set(key, stroke);
    }
    const now = performance.now();
    stroke.touchedAt = now;
    if (stroke.points.length < MAX_POINTS || stroke.style.tool === 'laser') {
      stroke.points.push(...segment.points);
      for (let i = 0; i < segment.points.length; i += 2) stroke.times.push(now);
    }
    if (segment.end) stroke.endedAt = now;
    this.schedule();
  }

  /** @param id какую линию стереть; null — все */
  erase(id: number | null): void {
    if (id === null) this.strokes.clear();
    else for (const who of ['me', 'peer']) this.strokes.delete(`${who}:${id}`);
    this.schedule();
  }

  /** Последняя своя линия, которая ещё видна */
  lastOwn(): number | null {
    return [...this.strokes.values()].filter((s) => s.who === 'me' && s.style.tool !== 'laser').at(-1)?.id ?? null;
  }

  /** Есть ли то, что само не исчезнет */
  get kept(): boolean {
    return [...this.strokes.values()].some((s) => s.style.keep);
  }

  /** Рисунок поверх чего угодно — на своём холсте и на стоп-кадре */
  paint(ctx: Ctx, r: Rect): void {
    const now = performance.now();
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of this.strokes.values()) {
      const left = this.leftMs(s, now);
      if (left <= 0 || !s.points.length) continue;
      const base = Math.max(3, r.height * 0.006) * DRAW_WIDTHS[s.style.width];
      const color = DRAW_COLORS[s.style.color];
      if (s.style.tool === 'laser') {
        this.paintLaser(ctx, r, s, base, color, now);
        continue;
      }
      const alpha = Math.min(1, left / FADE_MS);
      const path = shapePath(s, r, base);
      ctx.strokeStyle = color;
      if (s.style.tool === 'marker') {
        ctx.globalAlpha = 0.4 * alpha;
        ctx.lineWidth = base * 4;
        ctx.stroke(path);
        continue;
      }
      ctx.globalAlpha = alpha;
      // Кайма: линия видна и на светлом, и на своём цвете; у тёмной — светлая
      ctx.strokeStyle = s.style.color === DRAW_COLORS.length - 1 ? 'rgba(255, 255, 255, 0.6)' : 'rgba(0, 0, 0, 0.55)';
      ctx.lineWidth = base + 3;
      ctx.stroke(path);
      ctx.strokeStyle = color;
      ctx.lineWidth = base;
      ctx.stroke(path);
    }
    ctx.restore();
  }

  /** Указка: яркая точка и хвост, который тает от старых точек к новым */
  private paintLaser(ctx: Ctx, r: Rect, s: Stroke, width: number, color: string, now: number): void {
    const at = (i: number): [number, number] => [r.x + s.points[2 * i] * r.width, r.y + s.points[2 * i + 1] * r.height];
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    for (let i = 1; i < s.times.length; i++) {
      const share = 1 - (now - s.times[i]) / LASER_MS;
      if (share <= 0) continue;
      ctx.globalAlpha = share * 0.8;
      ctx.lineWidth = width * (0.3 + share);
      ctx.beginPath();
      ctx.moveTo(...at(i - 1));
      ctx.lineTo(...at(i));
      ctx.stroke();
    }
    const head = s.times.length - 1;
    if (head < 0) return;
    ctx.globalAlpha = s.endedAt === null ? 1 : Math.max(0, 1 - (now - s.endedAt) / LASER_MS);
    ctx.shadowColor = color;
    ctx.shadowBlur = width * 3;
    ctx.beginPath();
    ctx.arc(...at(head), width * 1.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  private leftMs(s: Stroke, now: number): number {
    if (s.endedAt === null) return s.style.keep ? Infinity : STALLED_MS - (now - s.touchedAt);
    if (s.style.keep) return Infinity;
    return (s.style.tool === 'laser' ? LASER_MS : LIFE_MS + FADE_MS) - (now - s.endedAt);
  }

  private schedule(): void {
    this.raf ||= requestAnimationFrame(() => this.render());
  }

  private render(): void {
    this.raf = 0;
    const { canvas } = this;
    const k = devicePixelRatio;
    const width = Math.round(canvas.clientWidth * k);
    const height = Math.round(canvas.clientHeight * k);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const now = performance.now();
    let moving = false;
    for (const [key, s] of this.strokes) {
      if (this.leftMs(s, now) <= 0) this.strokes.delete(key);
      else if (!s.style.keep) moving = true;
      if (s.style.tool === 'laser') {
        const old = s.times.findIndex((t) => now - t < LASER_MS);
        const drop = old < 0 ? s.times.length - 1 : old; // последняя точка остаётся: указка может стоять на месте
        if (drop > 0) {
          s.times.splice(0, drop);
          s.points.splice(0, 2 * drop);
        }
      }
    }
    ctx.setTransform(k, 0, 0, k, 0, 0);
    this.paint(ctx, this.frame());
    if (moving) this.schedule();
  }
}

/** Рисование мышью или пером по холсту: куски линии уходят ~30 раз в секунду. Указка следует за курсором без нажатия */
export function bindPen(canvas: HTMLCanvasElement, frame: () => Rect, style: () => DrawStyle, onSegment: (s: DrawSegment) => void): void {
  let id = 0;
  let pending: number[] = [];
  let timer = 0;
  let current: DrawStyle | null = null;
  const point = (e: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    const r = frame();
    const unit = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;
    pending.push(unit((e.clientX - box.left - r.x) / r.width), unit((e.clientY - box.top - r.y) / r.height));
  };
  const emit = (points: number[], end: boolean) => {
    onSegment({ id, points, end, style: current! });
  };
  const flush = (end: boolean) => {
    clearTimeout(timer);
    timer = 0;
    while (pending.length > MAX_SEGMENT) emit(pending.splice(0, MAX_SEGMENT), false);
    if (pending.length || end) emit(pending, end);
    pending = [];
  };
  const start = (e: PointerEvent) => {
    current = { ...style() };
    id = crypto.getRandomValues(new Uint32Array(1))[0];
    point(e);
    flush(false);
  };
  const stop = () => {
    if (!current) return;
    flush(true);
    current = null;
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || style().tool === 'laser') return;
    stop();
    canvas.setPointerCapture(e.pointerId);
    start(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!current) {
      if (style().tool === 'laser') start(e);
      return;
    }
    if (current.tool === 'laser' && style().tool !== 'laser') return stop();
    point(e);
    timer ||= window.setTimeout(() => flush(false), SEND_MS);
  });
  canvas.addEventListener('pointerup', () => current?.tool !== 'laser' && stop());
  canvas.addEventListener('pointercancel', stop);
  canvas.addEventListener('pointerleave', () => current?.tool === 'laser' && stop());
}
