// Встроенные звуки звуковой панели. Готовых записей нет: каждый звук один раз синтезируется (OfflineAudioContext) —
// ничьих прав не касается и места в сборке не занимает. Свои звуки — файлы, см. reaction-sync.ts.

type Ctx = OfflineAudioContext;
const RATE = 48000;

export interface BuiltinSound {
  id: string;
  emoji: string;
  name: string;
  seconds: number;
  build: (ctx: Ctx) => void;
}

/** Огибающая: быстро вверх, спад к концу */
function envelope(ctx: Ctx, at: number, length: number, peak: number, attack = 0.01): GainNode {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(peak, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0008, at + length);
  gain.connect(ctx.destination);
  return gain;
}

function tone(ctx: Ctx, out: AudioNode, type: OscillatorType, at: number, length: number, from: number, to = from): OscillatorNode {
  const osc = ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, at + length);
  osc.connect(out);
  osc.start(at);
  osc.stop(at + length);
  return osc;
}

function filter(ctx: Ctx, out: AudioNode, type: BiquadFilterType, frequency: number, q = 1): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = frequency;
  node.Q.value = q;
  node.connect(out);
  return node;
}

function noise(ctx: Ctx, out: AudioNode, at: number, length: number): void {
  const buffer = ctx.createBuffer(1, Math.ceil(length * RATE), RATE);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(out);
  source.start(at);
}

const drum = (ctx: Ctx, at: number, frequency: number, peak = 0.8) => tone(ctx, envelope(ctx, at, 0.25, peak, 0.003), 'sine', at, 0.25, frequency, frequency * 0.5);
const snare = (ctx: Ctx, at: number, peak: number, length = 0.14) => noise(ctx, filter(ctx, envelope(ctx, at, length, peak, 0.002), 'highpass', 1200), at, length);
const bell = (ctx: Ctx, at: number, frequency: number, length: number, peak = 0.35) =>
  [1, 2.76, 5.4].forEach((k, i) => tone(ctx, envelope(ctx, at, length / (i + 1), peak / (i + 1), 0.003), 'sine', at, length, frequency * k));

export const BUILTIN_SOUNDS: readonly BuiltinSound[] = [
  {
    id: 'airhorn',
    emoji: '📯',
    name: 'Гудок',
    seconds: 1.6,
    build: (ctx) => {
      for (const [at, length] of [[0, 0.16], [0.22, 0.16], [0.44, 1.1]]) {
        const out = filter(ctx, envelope(ctx, at, length + 0.05, 0.3, 0.015), 'lowpass', 4200);
        for (const f of [466, 470, 587, 698]) tone(ctx, out, 'sawtooth', at, length, f * 0.97, f);
      }
    },
  },
  {
    id: 'badumtss',
    emoji: '🥁',
    name: 'Ба-дум-тсс',
    seconds: 1.8,
    build: (ctx) => {
      drum(ctx, 0, 190);
      snare(ctx, 0, 0.35);
      drum(ctx, 0.2, 130);
      drum(ctx, 0.5, 90);
      noise(ctx, filter(ctx, envelope(ctx, 0.5, 1.2, 0.4, 0.004), 'highpass', 6000), 0.5, 1.2);
    },
  },
  {
    id: 'trombone',
    emoji: '🎺',
    name: 'Тромбон',
    seconds: 3,
    build: (ctx) => {
      const notes: [number, number, number][] = [[0, 0.42, 311], [0.45, 0.42, 294], [0.9, 0.42, 277], [1.35, 1.5, 262]];
      for (const [at, length, f] of notes) {
        const last = length > 1;
        const wah = filter(ctx, envelope(ctx, at, length + 0.1, 0.4, 0.05), 'lowpass', 500, 3);
        wah.frequency.setValueAtTime(400, at);
        wah.frequency.linearRampToValueAtTime(1500, at + length * 0.3);
        wah.frequency.linearRampToValueAtTime(450, at + length);
        const osc = tone(ctx, wah, 'sawtooth', at, length, f, last ? f * 0.89 : f * 0.985);
        if (!last) continue;
        const depth = ctx.createGain(); // вибрато на последней ноте
        depth.gain.value = 7;
        depth.connect(osc.frequency);
        tone(ctx, depth, 'sine', at, length, 5.5);
      }
    },
  },
  {
    id: 'crickets',
    emoji: '🦗',
    name: 'Сверчки',
    seconds: 3.4,
    build: (ctx) => {
      for (const at of [0, 0.75, 1.5, 2.25]) for (let i = 0; i < 6; i++) tone(ctx, envelope(ctx, at + i * 0.055, 0.045, 0.22, 0.008), 'sine', at + i * 0.055, 0.045, 4300 + 60 * (i % 2));
    },
  },
  {
    id: 'applause',
    emoji: '👏',
    name: 'Аплодисменты',
    seconds: 3.6,
    build: (ctx) => {
      for (let i = 0; i < 260; i++) {
        const at = 3.2 * Math.random();
        const loud = Math.min(1, at / 0.4) * Math.min(1, (3.4 - at) / 1.2);
        noise(ctx, filter(ctx, envelope(ctx, at, 0.035, (0.15 + 0.3 * Math.random()) * loud + 0.001, 0.001), 'bandpass', 900 + 1500 * Math.random(), 1.2), at, 0.035);
      }
    },
  },
  {
    id: 'tada',
    emoji: '🎉',
    name: 'Та-да!',
    seconds: 1.7,
    build: (ctx) => {
      for (const [at, length] of [[0, 0.14], [0.18, 1.4]]) {
        const out = filter(ctx, envelope(ctx, at, length, 0.22, 0.01), 'lowpass', 3500);
        for (const f of [523, 659, 784, 1047]) tone(ctx, out, 'sawtooth', at, length, f);
      }
    },
  },
  {
    id: 'drumroll',
    emoji: '🎬',
    name: 'Дробь',
    seconds: 3.4,
    build: (ctx) => {
      for (let at = 0; at < 2.5; at += 0.045) snare(ctx, at, 0.08 + 0.12 * (at / 2.5), 0.06);
      drum(ctx, 2.6, 110);
      noise(ctx, filter(ctx, envelope(ctx, 2.6, 0.8, 0.45, 0.003), 'highpass', 5000), 2.6, 0.8);
    },
  },
  {
    id: 'duck',
    emoji: '🦆',
    name: 'Кря',
    seconds: 0.75,
    build: (ctx) => {
      for (const at of [0, 0.32]) {
        const out = envelope(ctx, at, 0.26, 0.9, 0.012);
        const mouth = filter(ctx, out, 'bandpass', 1150, 4);
        mouth.frequency.setValueAtTime(1400, at);
        mouth.frequency.linearRampToValueAtTime(850, at + 0.24);
        tone(ctx, mouth, 'sawtooth', at, 0.25, 260, 190);
      }
    },
  },
  {
    id: 'boing',
    emoji: '🌀',
    name: 'Пружина',
    seconds: 1,
    build: (ctx) => {
      const osc = tone(ctx, envelope(ctx, 0, 0.95, 0.5, 0.005), 'triangle', 0, 0.95, 160, 320);
      const depth = ctx.createGain();
      depth.gain.setValueAtTime(110, 0);
      depth.gain.linearRampToValueAtTime(10, 0.9);
      depth.connect(osc.frequency);
      tone(ctx, depth, 'sine', 0, 0.95, 16, 28);
    },
  },
  {
    id: 'right',
    emoji: '✅',
    name: 'Верно',
    seconds: 1.3,
    build: (ctx) => {
      bell(ctx, 0, 988, 0.5);
      bell(ctx, 0.12, 1319, 1.1);
    },
  },
  {
    id: 'wrong',
    emoji: '❌',
    name: 'Неверно',
    seconds: 0.9,
    build: (ctx) => {
      for (const [at, length] of [[0, 0.2], [0.27, 0.55]]) {
        const out = filter(ctx, envelope(ctx, at, length + 0.04, 0.35, 0.005), 'lowpass', 1800);
        for (const f of [147, 156]) tone(ctx, out, 'square', at, length, f);
      }
    },
  },
  {
    id: 'suspense',
    emoji: '😱',
    name: 'Дан-дан-дааан',
    seconds: 3,
    build: (ctx) => {
      const chords: [number, number, number[]][] = [[0, 0.35, [156, 185, 220]], [0.42, 0.35, [139, 165, 196]], [0.85, 2, [117, 139, 165]]];
      for (const [at, length, notes] of chords) {
        const out = filter(ctx, envelope(ctx, at, length, 0.3, 0.008), 'lowpass', 2200);
        for (const f of notes) for (const k of [1, 2, 3.01]) tone(ctx, out, 'sawtooth', at, length, f * k);
      }
    },
  },
];

const BY_ID = new Map(BUILTIN_SOUNDS.map((s) => [s.id, s]));
/** Ключ встроенного звука в сообщении собеседнику; у своих звуков ключ — hash */
export const builtinSound = (key: unknown): BuiltinSound | null => (typeof key === 'string' && key.startsWith('s:') ? (BY_ID.get(key.slice(2)) ?? null) : null);

const rendered = new Map<string, Promise<AudioBuffer>>();

/** Готовый звук одинаковой громкости (пик −3 дБ) */
export function renderSound(sound: BuiltinSound): Promise<AudioBuffer> {
  let job = rendered.get(sound.id);
  if (!job) {
    const ctx = new OfflineAudioContext(1, Math.ceil(sound.seconds * RATE), RATE);
    sound.build(ctx);
    job = ctx.startRendering().then((buffer) => {
      const data = buffer.getChannelData(0);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      if (peak > 0) for (let i = 0; i < data.length; i++) data[i] *= 0.7 / peak;
      return buffer;
    });
    rendered.set(sound.id, job);
  }
  return job;
}
