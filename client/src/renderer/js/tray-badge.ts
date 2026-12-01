// Число непрочитанных в чате на значке в трее и на кнопке окна в панели задач. Главный процесс рисовать
// не умеет (там нет canvas), поэтому картинки — здесь: значок приложения с красным кружком (трей, 32×32)
// и отдельный кружок (наложение на кнопку окна, 16×16). Отправляются, только когда число меняется.

const RED = '#e5484d';
let icon: Promise<ImageBitmap | null> | null = null;
let shown = -1;
let token = 0;

const label = (count: number) => (count > 99 ? '99+' : String(count));

/** Значок приложения 32×32, уменьшенный качественно (как resize 'best' у обычного значка в главном процессе) */
function baseIcon(): Promise<ImageBitmap | null> {
  icon ??= fetch(new URL('../img/icon-256.png', import.meta.url))
    .then((r) => r.blob())
    .then((b) => createImageBitmap(b, { resizeWidth: 32, resizeHeight: 32, resizeQuality: 'high' }))
    .catch(() => {
      icon = null; // не загрузился — попробуем в следующий раз, а не навсегда
      return null;
    });
  return icon;
}

/**
 * Кружок с числом: центр (cx, cy), радиус r; при длинном числе — «пилюля» не шире maxHalf в каждую сторону
 * (дальше уменьшается шрифт: на кнопке окна 16×16 места нет)
 */
function drawBadge(ctx: OffscreenCanvasRenderingContext2D, text: string, cx: number, cy: number, r: number, outline: number, maxHalf = Infinity): void {
  let fontSize = Math.round(r * (text.length > 2 ? 1.05 : 1.3));
  const fit = () => {
    ctx.font = `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
    return Math.max(r, ctx.measureText(text).width / 2 + r * 0.25);
  };
  let half = fit();
  while (half > maxHalf && fontSize > 6) {
    fontSize--;
    half = fit();
  }
  half = Math.min(half, maxHalf);
  const path = new Path2D();
  path.roundRect(cx - half, cy - r, half * 2, r * 2, r);
  if (outline) {
    ctx.lineWidth = outline * 2;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke(path);
  }
  ctx.fillStyle = RED;
  ctx.fill(path);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy + fontSize * 0.04);
}

async function png(canvas: OffscreenCanvas): Promise<ArrayBuffer> {
  return (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
}

/** Сообщить главному процессу число непрочитанных (0 — убрать отметку) */
export async function setTrayUnread(count: number): Promise<void> {
  if (count === shown) return;
  shown = count;
  const my = ++token;
  if (!count) {
    window.duo.tray.setUnread(0, null, null);
    return;
  }
  const text = label(count);
  let trayPng: ArrayBuffer | null = null;
  let overlayPng: ArrayBuffer | null = null;
  try {
    // Без значка приложения кружок в трее не рисуем: главный процесс оставит обычный значок, число — в подсказке
    const base = await baseIcon();
    if (base) {
      const tray = new OffscreenCanvas(32, 32);
      const tctx = tray.getContext('2d')!;
      tctx.drawImage(base, 0, 0);
      // Кружок в правом нижнем углу, как у мессенджеров; белая обводка отделяет его от значка
      drawBadge(tctx, text, text.length > 2 ? 20 : 22, 22, 9, 1.5, 11);
      trayPng = await png(tray);
    }

    const overlay = new OffscreenCanvas(16, 16);
    drawBadge(overlay.getContext('2d')!, text, 8, 8, 8, 0, 8);
    overlayPng = await png(overlay);
  } catch {
    // Не нарисовалось — число останется в подсказке значка
  }
  if (my !== token) return; // пока рисовали, число сменилось
  window.duo.tray.setUnread(count, trayPng, overlayPng);
}
