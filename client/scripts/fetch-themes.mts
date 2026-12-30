// Скачивает готовые цветовые темы (base16) из github.com/tinted-theming/schemes (MIT) и складывает их в один файл
// src/renderer/themes/base16.json. Темы уже лежат в репозитории; скрипт нужен, чтобы взять свежие: поменяйте COMMIT.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMIT = '6f92e2d42f1ecff784a7a7b2e1dc9da00a97b8b6';
const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer', 'themes');

const response = await fetch(`https://github.com/tinted-theming/schemes/archive/${COMMIT}.tar.gz`);
if (!response.ok) throw new Error(`GitHub ответил ${response.status}`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duostream-themes-'));
try {
  fs.writeFileSync(path.join(tmp, 'schemes.tar.gz'), Buffer.from(await response.arrayBuffer()));
  execFileSync('tar', ['-xzf', 'schemes.tar.gz'], { cwd: tmp }); // tar есть в Windows 10 и новее
  const root = path.join(tmp, `schemes-${COMMIT}`);
  const themes = [];
  for (const file of fs.readdirSync(path.join(root, 'base16')).sort()) {
    if (!file.endsWith('.yaml')) continue;
    const text = fs.readFileSync(path.join(root, 'base16', file), 'utf8');
    const field = (name: string) => new RegExp(`^${name}:\\s*["']?(.*?)["']?\\s*$`, 'm').exec(text)?.[1] ?? '';
    // base00…base0F подряд, без «#»
    const colors = Array.from({ length: 16 }, (_, i) => {
      const key = `base0${i.toString(16).toUpperCase()}`;
      return new RegExp(`^\\s+${key}:\\s*["']?#?([0-9a-fA-F]{6})\\b`, 'm').exec(text)?.[1].toLowerCase();
    });
    if (colors.includes(undefined)) {
      console.warn(`${file}: не все цвета — пропускаю`);
      continue;
    }
    // Из автора — только имя: ссылки и почта в интерфейсе не нужны
    const author = field('author').replace(/\s*[(<][^)>]*(?:[)>]|$)/g, '').trim();
    themes.push({ id: file.replace(/\.yaml$/, ''), name: field('name'), author, dark: field('variant') !== 'light', colors: colors.join(' ') });
  }
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'base16.json'), `[\n${themes.map((t) => JSON.stringify(t)).join(',\n')}\n]\n`);
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(target, 'LICENSE'));
  console.log(`Тем: ${themes.length}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
