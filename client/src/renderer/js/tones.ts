// Короткие звуковые сигналы: проверка устройства вывода и подтверждение горячих клавиш
// (окно свёрнуто, в игре не видно, выключился микрофон или включился).

/** Нота: [частота Гц, начало с, длительность с] */
export type Note = [number, number, number];

/** @param deviceId устройство вывода ('default' — системное) */
export async function playTones(deviceId: string, notes: Note[], volume = 0.25): Promise<void> {
  const ctx = new AudioContext();
  try {
    if (deviceId && deviceId !== 'default') await ctx.setSinkId(deviceId);
    const t = ctx.currentTime + 0.05;
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0, t);
    let end = t;
    for (const [freq, start, duration] of notes) {
      const osc = ctx.createOscillator();
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(t + start);
      osc.stop(t + start + duration);
      gain.gain.setTargetAtTime(volume, t + start, 0.01);
      gain.gain.setTargetAtTime(0, t + start + duration - 0.05, 0.015);
      end = Math.max(end, t + start + duration);
    }
    await new Promise((resolve) => setTimeout(resolve, (end - ctx.currentTime + 0.1) * 1000));
  } finally {
    await ctx.close();
  }
}

/** Проверка устройства вывода: два тона вверх */
export const playTestTone = (deviceId: string) =>
  playTones(deviceId, [
    [660, 0, 0.25],
    [880, 0.3, 0.25],
  ]);

export type Cue = 'on' | 'off' | 'deafen' | 'undeafen' | 'join' | 'leave' | 'streamStart' | 'streamEnd' | 'message' | 'ask';

const CUES: Record<Cue, Note[]> = {
  on: [
    [520, 0, 0.09],
    [780, 0.1, 0.12],
  ],
  off: [
    [780, 0, 0.09],
    [520, 0.1, 0.12],
  ],
  deafen: [
    [440, 0, 0.09],
    [330, 0.1, 0.09],
    [262, 0.2, 0.12],
  ],
  undeafen: [
    [262, 0, 0.09],
    [330, 0.1, 0.09],
    [440, 0.2, 0.12],
  ],
  // Собеседник подключился / отключился
  join: [
    [587, 0, 0.1],
    [880, 0.11, 0.16],
  ],
  leave: [
    [880, 0, 0.1],
    [587, 0.11, 0.16],
  ],
  // Трансляция началась / закончилась
  streamStart: [
    [523, 0, 0.08],
    [659, 0.09, 0.08],
    [784, 0.18, 0.08],
    [1047, 0.27, 0.18],
  ],
  streamEnd: [
    [784, 0, 0.08],
    [659, 0.09, 0.08],
    [523, 0.18, 0.2],
  ],
  // Сообщение в чате: короткий высокий «тик-так», не путается с подключением собеседника
  message: [
    [988, 0, 0.08],
    [1319, 0.09, 0.12],
  ],
  // Просьба поменяться ролями: дважды одно и то же — нужен ответ
  ask: [
    [698, 0, 0.1],
    [932, 0.11, 0.14],
    [698, 0.4, 0.1],
    [932, 0.51, 0.14],
  ],
};

/** @param gain множитель громкости 0..1 (настройка громкости звука сообщения) */
export function playCue(kind: Cue, deviceId: string, gain = 1): Promise<void> {
  return playTones(deviceId, CUES[kind], 0.15 * gain).catch(() => {});
}

/** Прослушать звук сообщения из настроек: ошибку устройства вывода показываем, а не глушим */
export const playMessageCue = (deviceId: string, gain: number) => playTones(deviceId, CUES.message, 0.15 * gain);
