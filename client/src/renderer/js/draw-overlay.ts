// Окно рисунка поверх экрана стримера (src/main/draw-overlay.ts): размером ровно с показываемый экран или окно.
import { DrawLayer, type DrawSegment } from './draw.ts';

const canvas = document.querySelector('canvas')!;
const layer = new DrawLayer(canvas, () => ({ x: 0, y: 0, width: canvas.clientWidth, height: canvas.clientHeight }));
window.duo.draw.onSegment((segment) => layer.add(segment as DrawSegment, 'peer'));
window.duo.draw.onErase((id) => layer.erase(id));
