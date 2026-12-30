// Узнаёт смех по исходному звуку. DeepFilterNet3 обучена оставлять речь, и смех она убирает почти целиком (на записях
// ESC-50 — в среднем на 42 дБ, речь — на 0,2 дБ), а Silero VAD речью его не считает, поэтому и голосовой порог закрыт.
// Пока идёт смех, порог открыт, а вместо очищенного звука идёт исходный (VoiceGate.process, dfn-core.ts).
//
// Признаки: громкость, сравнимая с речью этого человека; тон в пределах голоса (автокорреляция); энергия в средних
// частотах. У клавиш и щелчков мыши нет тона, шмыганье — ровный шум, вентилятор и дыхание тихие, скрип кресла
// выше голоса. Измерено на ESC-50: смех слышен в 34 записях из 40 вместо 4, клавиши и мышь — ни в одной.
// Меняете границы — проверьте и паузы в речи: scripts/test-denoiser.mts речь.wav 5 --noise=human --gate (было 44,6 дБ).
// Чего не отличить: пение и музыка из колонок, если микрофон слышит их почти так же громко, как речь.
const FRAME = 480; // 10 мс @ 48 кГц
const WINDOW = 480; // 30 мс @ 16 кГц
const MIN_LAG = 8; // 2000 Гц: искать надо выше голоса, иначе скрип (~900 Гц) сойдёт за тон на октаву ниже
const MIN_VOICE_LAG = 23; // ~700 Гц — выше смех почти не бывает
const MAX_LAG = 123; // 130 Гц
const FFT = 512;
const HISTORY = WINDOW + MAX_LAG + 1;

const MIN_TONE = 0.7;
const PITCH_SHARE = 0.85;
const MIN_MID_DB = 6; // средние частоты (250–3500 Гц) против остальных
const MIN_FLATNESS_DB = -32; // ниже — чистый тон, а не голос
const RECENT = 12; // кадров
const NEEDED = 4; // из них похожих на смех, чтобы открыть
const NEEDED_MORE = 2; // чтобы продлить
const HOLD = 60; // 600 мс: между «ха-ха» паузы
const BELOW_SPEECH_DB = 12;
const DEFAULT_SPEECH_DB = -28; // пока человек ещё ничего не сказал
const MIN_LEVEL_DB = -45;

// Бины через один: шаг 62,5 Гц для этих признаков достаточен. Таблицы — чтобы не считать синусы на каждом кадре
const BINS = Array.from({ length: 127 }, (_, i) => 3 + 2 * i);
const TABLES = BINS.map((bin) => {
  const cos = new Float32Array(FFT);
  const sin = new Float32Array(FFT);
  for (let k = 0; k < FFT; k++) {
    const window = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / FFT);
    cos[k] = window * Math.cos((2 * Math.PI * bin * k) / FFT);
    sin[k] = window * Math.sin((2 * Math.PI * bin * k) / FFT);
  }
  return { hz: (bin * 16000) / FFT, cos, sin };
});

export class LaughDetector {
  private readonly x = new Float32Array(HISTORY); // 16 кГц
  private recent: boolean[] = [];
  private hold = 0;
  private speechDb = DEFAULT_SPEECH_DB;

  reset(): void {
    this.x.fill(0);
    this.recent = [];
    this.hold = 0;
    this.speechDb = DEFAULT_SPEECH_DB;
  }

  /**
   * @param input исходный кадр 48 кГц, выровненный по времени с очищенным
   * @param speechProb вероятность речи по Silero
   */
  push(input: Float32Array, speechProb: number): boolean {
    let energy = 0;
    for (let i = 0; i < FRAME; i++) energy += input[i] * input[i];
    const levelDb = 10 * Math.log10(energy / FRAME + 1e-12);
    const step = FRAME / 3;
    this.x.copyWithin(0, step);
    for (let i = 0; i < step; i++) this.x[HISTORY - step + i] = (input[3 * i] + input[3 * i + 1] + input[3 * i + 2]) / 3;

    const speech = speechProb >= 0.5;
    // Громкость речи — только по уверенной речи; паузы между слогами её не занижают
    if (speechProb >= 0.8 && levelDb > this.speechDb - 15) this.speechDb += 0.02 * (levelDb - this.speechDb);
    const loud = levelDb >= Math.max(MIN_LEVEL_DB, this.speechDb - BELOW_SPEECH_DB);
    // Речь шумодав и так оставляет — исходный звук вместо неё не нужен
    const similar = loud && !speech && this.voiced();
    this.recent.push(similar);
    if (this.recent.length > RECENT) this.recent.shift();
    const count = this.recent.filter(Boolean).length;
    if (count >= NEEDED || (this.hold > 0 && similar && count >= NEEDED_MORE)) this.hold = HOLD;
    else if (this.hold > 0) this.hold--;
    return this.hold > 0;
  }

  private voiced(): boolean {
    return this.tone() >= MIN_TONE && this.spectrumFits();
  }

  /** Насколько звук периодичен с частотой голоса, 0..1; 0 — если его тон выше голоса */
  private tone(): number {
    const { x } = this;
    const from = HISTORY - WINDOW;
    let own = 0;
    for (let k = from; k < HISTORY; k++) own += x[k] * x[k];
    const peaks: { lag: number; r: number }[] = [];
    let best = 0;
    let before = 1;
    let previous = 1;
    for (let lag = MIN_LAG - 2; lag <= MAX_LAG + 1; lag++) {
      let cross = 0;
      let shifted = 0;
      for (let k = from; k < HISTORY; k++) {
        const v = x[k - lag];
        cross += x[k] * v;
        shifted += v * v;
      }
      const r = cross / Math.sqrt(own * shifted + 1e-9);
      // Считается только вершина: у низкого гула соседние сдвиги похожи все, но вершины среди них нет
      if (lag >= MIN_LAG + 1 && previous >= before && previous >= r) {
        peaks.push({ lag: lag - 1, r: previous });
        best = Math.max(best, previous);
      }
      before = previous;
      previous = r;
    }
    // У периодичного звука вершины повторяются на кратных сдвигах — настоящий тон у самой первой из высоких
    const pitch = peaks.find((p) => p.r >= best * PITCH_SHARE);
    return pitch && pitch.lag >= MIN_VOICE_LAG ? best : 0;
  }

  private spectrumFits(): boolean {
    const { x } = this;
    const from = HISTORY - FFT;
    let mid = 0;
    let rest = 0;
    let logSum = 0;
    let count = 0;
    for (const { hz, cos, sin } of TABLES) {
      let re = 0;
      let im = 0;
      for (let k = 0; k < FFT; k++) {
        re += x[from + k] * cos[k];
        im += x[from + k] * sin[k];
      }
      const power = re * re + im * im + 1e-12;
      if (hz < 250 || hz >= 3500) rest += power;
      else {
        mid += power;
        logSum += Math.log(power);
        count++;
      }
    }
    const flatnessDb = 10 * Math.log10(Math.exp(logSum / count) / (mid / count));
    return 10 * Math.log10(mid / rest) >= MIN_MID_DB && flatnessDb >= MIN_FLATNESS_DB;
  }
}
