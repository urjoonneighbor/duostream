// Темы оформления: готовые цветовые схемы base16 (themes/base16.json, взяты scripts/fetch-themes.mts из
// github.com/tinted-theming/schemes, MIT). Схема — 16 цветов для редактора кода; здесь из них получаются цвета
// интерфейса (переменные в styles.css). Своя тема 'duostream' — значения из самого styles.css.
import { $ } from './ui.ts';

export const DEFAULT_THEME = 'duostream';

interface Theme {
  id: string;
  name: string;
  author: string;
  dark: boolean;
  /** base00…base0F через пробел, без «#» */
  colors: string;
}

/** Известные темы — в начале списка, дальше по алфавиту */
const POPULAR = [
  'catppuccin-mocha', 'dracula', 'nord', 'gruvbox-dark', 'tokyo-night-dark', 'onedark', 'rose-pine', 'everforest', 'kanagawa',
  'monokai', 'solarized-dark', 'catppuccin-latte', 'gruvbox-light', 'one-light', 'solarized-light', 'github',
];

type Rgb = [number, number, number];
const parse = (hex: string): Rgb => [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const css = (c: Rgb) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const mix = (a: Rgb, b: Rgb, share: number) => a.map((v, i) => v + (b[i] - v) * share) as Rgb;

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** Сдвигает цвет к target, пока он не станет читаться на фоне: схемы рассчитаны на код, не на мелкий текст панелей */
function readable(c: Rgb, bg: Rgb, target: Rgb, min: number): Rgb {
  let out = c;
  for (let share = 0.1; contrast(out, bg) < min && share <= 1.001; share += 0.1) out = mix(c, target, share);
  return out;
}

/** Насыщенность: 0 — серый */
const colorfulness = (c: Rgb) => Math.max(...c) - Math.min(...c);

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

function interfaceColors(theme: Theme): Record<string, string> {
  const c = theme.colors.split(' ').map(parse);
  const bg = c[0];
  const extreme = theme.dark ? WHITE : BLACK;
  // base01 — «фон панелей», но в части схем он сливается с фоном или, наоборот, слишком яркий
  const apart = contrast(c[1], bg);
  const panel = apart > 1.04 && apart < 1.5 ? c[1] : mix(bg, c[5], 0.06);
  const text = readable(c[5], panel, extreme, 7);
  const accent = readable(c[13], panel, extreme, 3);
  const onAccent = contrast(WHITE, accent) >= 3 || contrast(WHITE, accent) > contrast(BLACK, accent) ? WHITE : BLACK;
  // base04 — цвет подписей, но в схемах с цветным текстом (Digital Rain) он бывает серым и выглядит чужим:
  // тогда подписи — тот же текст, только тусклее
  const muted = colorfulness(c[4]) < colorfulness(text) * 0.5 && colorfulness(text) > 60 ? mix(text, panel, 0.35) : c[4];
  return {
    '--bg': css(bg),
    '--panel': css(panel),
    '--panel-2': css(mix(panel, text, 0.06)),
    '--line': css(mix(panel, text, 0.15)),
    '--text': css(text),
    '--muted': css(readable(muted, panel, text, 4.5)),
    '--accent': css(accent),
    '--accent-2': css(mix(accent, onAccent === WHITE ? BLACK : WHITE, 0.15)),
    '--on-accent': css(onAccent),
    '--good': css(readable(c[11], panel, extreme, 3)),
    '--fair': css(readable(c[10], panel, extreme, 3)),
    '--poor': css(readable(c[8], panel, extreme, 3)),
  };
}

let loading: Promise<Theme[]> | null = null;
const loadThemes = () =>
  (loading ??= fetch('themes/base16.json')
    .then((r) => r.json() as Promise<Theme[]>)
    .catch((err: Error) => {
      console.warn('[theme] темы не загрузились:', err.message);
      return [];
    }));

let applied: string[] = [];
let wanted = '';

/** Применяет тему; неизвестная (файл тем обновился) — своя */
export async function applyTheme(id: string): Promise<void> {
  wanted = id;
  const theme = id === DEFAULT_THEME ? undefined : (await loadThemes()).find((t) => t.id === id);
  if (wanted !== id) return; // пока грузилось, выбрали другую
  const style = document.documentElement.style;
  for (const name of applied) style.removeProperty(name);
  const colors = theme ? interfaceColors(theme) : {};
  applied = Object.keys(colors);
  for (const [name, value] of Object.entries(colors)) style.setProperty(name, value);
  style.colorScheme = theme && !theme.dark ? 'light' : 'dark';
  // Кнопки окна рисует Windows — цвета ей нужно сообщить отдельно
  const actual = getComputedStyle(document.documentElement);
  const color = (name: string) => actual.getPropertyValue(name).trim();
  window.duo.setWindowColors({ background: color('--bg'), panel: color('--panel'), text: color('--text') });
}

/** Список тем в настройках: поиск, тёмные и светлые; щелчок применяет сразу */
export class ThemePicker {
  private current = DEFAULT_THEME;
  private readonly onPick: (id: string) => void;
  private buttons: { el: HTMLButtonElement; theme: Theme }[] = [];

  constructor(onPick: (id: string) => void) {
    this.onPick = onPick;
    $('#sThemeSearch').addEventListener('input', () => this.filter());
    $('#sThemeKind').addEventListener('change', () => this.filter());
    // Enter в поиске не должен сохранять и закрывать настройки
    $('#sThemeSearch').addEventListener('keydown', (e) => (e as KeyboardEvent).key === 'Enter' && e.preventDefault());
  }

  async open(current: string): Promise<void> {
    this.current = current;
    if (!this.buttons.length) this.build(await loadThemes());
    this.mark();
  }

  private build(themes: Theme[]): void {
    const own: Theme = { id: DEFAULT_THEME, name: 'DuoStream', author: 'исходная', dark: true, colors: '' };
    const rank = (t: Theme) => (POPULAR.includes(t.id) ? POPULAR.indexOf(t.id) : POPULAR.length);
    const sorted = [...themes].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    this.buttons = [own, ...sorted].map((theme) => ({ theme, el: this.button(theme) }));
    $('#sThemeList').replaceChildren(...this.buttons.map((b) => b.el));
  }

  private button(theme: Theme): HTMLButtonElement {
    const colors: Record<string, string> = theme.colors
      ? interfaceColors(theme)
      : { '--bg': '#0d0f13', '--panel': '#151820', '--text': '#e7e9ee', '--accent': '#5b8cff', '--good': '#3ccf7a', '--poor': '#f2555a' };
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'theme';
    el.title = theme.author ? `${theme.name} — ${theme.author}` : theme.name;
    Object.assign(el.style, { background: colors['--panel'], color: colors['--text'], borderColor: colors['--bg'] });
    const name = document.createElement('span');
    name.textContent = theme.name;
    const dots = document.createElement('span');
    dots.className = 'theme-dots';
    for (const key of ['--accent', '--good', '--poor']) {
      const dot = document.createElement('i');
      dot.style.background = colors[key];
      dots.append(dot);
    }
    el.append(name, dots);
    el.addEventListener('click', () => {
      this.current = theme.id;
      this.mark();
      this.onPick(theme.id);
    });
    return el;
  }

  private mark(): void {
    for (const { el, theme } of this.buttons) el.setAttribute('aria-pressed', String(theme.id === this.current));
  }

  private filter(): void {
    const query = $<HTMLInputElement>('#sThemeSearch').value.trim().toLowerCase();
    const kind = $<HTMLSelectElement>('#sThemeKind').value;
    let shown = 0;
    for (const { el, theme } of this.buttons) {
      el.hidden = !theme.name.toLowerCase().includes(query) || (kind === 'dark' && !theme.dark) || (kind === 'light' && theme.dark);
      if (!el.hidden) shown++;
    }
    $('#sThemeEmpty').hidden = shown > 0;
  }
}
