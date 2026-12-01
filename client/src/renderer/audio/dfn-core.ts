// DeepFilterNet3 (MIT/Apache-2.0, github.com/Rikorose/DeepFilterNet) — полнодиапазонный шумодав 48 кГц.
// Потоковый ONNX-экспорт (github.com/grazder/DeepFilterNet, torchDF): один граф на шаг 10 мс,
// STFT, ERB-признаки и deep filtering внутри графа, рекуррентные состояния — явным тензором.
// Работает и в Web Worker приложения, и в Node (scripts/test-denoiser.mts).
import type { Ort, OrtSession, OrtTensor } from './ort-types.ts';

export const DFN_FRAME = 480; // 10 мс @ 48 кГц — шаг STFT модели
const STATE_SIZE = 45304;
/** Задержка очищенного звука: окно STFT (10 мс) + заглядывание вперёд на 2 кадра — 30 мс */
export const DFN_DELAY = 1440;

export class DfnDenoiser {
  /** @param model denoiser_model.onnx */
  static async create(ort: Ort, model: ArrayBuffer | Uint8Array): Promise<DfnDenoiser> {
    const session = await ort.InferenceSession.create(model instanceof Uint8Array ? model : new Uint8Array(model), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    return new DfnDenoiser(ort, session);
  }

  private readonly ort: Ort;
  private readonly session: OrtSession;
  private readonly input = new Float32Array(DFN_FRAME);
  /** Модели предел всегда 0: свой она подмешивает со сдвигом (см. setAttenuationLimit) */
  private readonly noLimit = new Float32Array(1);
  /** Доля исходного звука в выходе: 10^(−предел/20), 0 — без предела */
  private mix = 0;
  /** Исходный звук за последние DFN_DELAY отсчётов — выровнен с очищенным */
  private readonly history = new Float32Array(DFN_DELAY + DFN_FRAME);
  private states!: OrtTensor;
  /** Оценка SNR последнего кадра, дБ (выход модели lsnr) */
  lsnr = 0;

  constructor(ort: Ort, session: OrtSession) {
    this.ort = ort;
    this.session = session;
    this.reset();
  }

  reset(): void {
    this.states = new this.ort.Tensor('float32', new Float32Array(STATE_SIZE), [STATE_SIZE]);
    this.history.fill(0);
  }

  /**
   * Предел подавления: шум ослабляется не больше чем на db дБ (остаток звучит естественнее).
   * 0 — без предела, максимальное подавление.
   *
   * Вход atten_lim_db самой модели не используется: экспорт torchDF подмешивает исходный звук
   * с задержкой 40 мс к очищенному с задержкой 30 мс — голос звучит дважды со сдвигом 10 мс,
   * гребёнкой, «роботом». Подмешиваем сами, с той же задержкой, что у очищенного
   */
  setAttenuationLimit(db: number): void {
    const limit = Math.max(0, db);
    this.mix = limit > 0 ? 10 ** (-limit / 20) : 0;
  }

  /** @param frame ровно DFN_FRAME отсчётов 48 кГц; возвращает кадр с задержкой 30 мс */
  async process(frame: Float32Array, output = new Float32Array(DFN_FRAME)): Promise<Float32Array> {
    if (frame.length !== DFN_FRAME) throw new Error(`expected ${DFN_FRAME} samples, got ${frame.length}`);
    const { Tensor } = this.ort;
    this.input.set(frame);
    const result = await this.session.run({
      input_frame: new Tensor('float32', this.input, [DFN_FRAME]),
      states: this.states,
      atten_lim_db: new Tensor('float32', this.noLimit, []),
    });
    const enhanced = result.enhanced_audio_frame.data as Float32Array;
    // Исходный звук, выровненный с очищенным: history[0..DFN_FRAME) — вход DFN_DELAY отсчётов назад
    const h = this.history;
    h.copyWithin(0, DFN_FRAME);
    h.set(frame, DFN_DELAY);
    // Рекуррентная сеть может «разойтись» на патологическом входе — тогда начинаем с чистого состояния
    if (!Number.isFinite(enhanced[0]) || !Number.isFinite(enhanced[DFN_FRAME - 1])) {
      this.reset();
      output.set(frame);
      return output;
    }
    this.states = result.new_states;
    this.lsnr = (result.lsnr.data as Float32Array)[0];
    const mix = this.mix;
    if (mix > 0) for (let i = 0; i < DFN_FRAME; i++) output[i] = mix * h[i] + (1 - mix) * enhanced[i];
    else output.set(enhanced);
    return output;
  }
}

/**
 * Голосовой порог (как автоматическая чувствительность микрофона в Discord): между фразами
 * глушит микрофон полностью. Решение «говорит / молчит» принимает не громкость, а распознаватель речи
 * (Silero VAD, vad-core.ts) или, если его нет, оценка SNR самой DeepFilterNet3 (lsnr). Поэтому тихий
 * голос не обрезается, а громкий вентилятор, скрип или шмыганье порог не открывают.
 * Решение считается по входу, а очищенный звук отстаёт на 30 мс — начало слова не теряется.
 *
 * Silero изредка на мгновение принимает за речь шумные всплески (смыв унитаза, плеск, бульканье),
 * и порог открывался на 250 мс. DeepFilterNet3 такие звуки при этом считает шумом и убирает почти
 * целиком (−50…−60 дБ), а от речи даже на громком фоне оставляет большую часть (обычно −1…−7 дБ).
 * Поэтому порог открывается, только если модель оставила хотя бы OPEN_KEEP_DB; уже открытый порог
 * держится по одному Silero, чтобы речь на шумном фоне не рвалась.
 */
const OPEN_KEEP_DB = -20;

export class VoiceGate {
  private readonly holdFrames: number;
  private readonly attackStep: number;
  private readonly releaseStep: number;
  private gain = 0;
  private holdLeft = 0;
  private energyIn = 0;
  private energyOut = 0;

  constructor({ holdMs = 250, attackMs = 5, releaseMs = 80, frame = DFN_FRAME, sampleRate = 48000 } = {}) {
    this.holdFrames = Math.round((holdMs / 1000) * (sampleRate / frame));
    this.attackStep = 1 / ((attackMs / 1000) * sampleRate);
    this.releaseStep = 1 / ((releaseMs / 1000) * sampleRate);
    this.reset();
  }

  reset(): void {
    this.gain = 0;
    this.holdLeft = 0;
    this.energyIn = 0;
    this.energyOut = 0;
  }

  get open(): boolean {
    return this.holdLeft > 0;
  }

  /** Сколько энергии оставил шумодав, дБ (сглажено ~50 мс) */
  get keepDb(): number {
    return 10 * Math.log10((this.energyOut + 1e-12) / (this.energyIn + 1e-12));
  }

  /** Учитывает кадр до и после шумодава — до process() */
  observe(input: Float32Array, output: Float32Array): void {
    let a = 0;
    let b = 0;
    for (let i = 0; i < input.length; i++) a += input[i] * input[i];
    for (let i = 0; i < output.length; i++) b += output[i] * output[i];
    this.energyIn = 0.8 * this.energyIn + 0.2 * a;
    this.energyOut = 0.8 * this.energyOut + 0.2 * b;
  }

  /** Речь по Silero: открыть с 0,5 (если шумодав не счёл звук шумом), держать открытым, пока не ниже 0,35 */
  speechByVad(prob: number): boolean {
    if (this.open) return prob >= 0.35;
    return prob >= 0.5 && this.keepDb >= OPEN_KEEP_DB;
  }

  /** Речь по оценке SNR DeepFilterNet3 (если Silero не загрузился) */
  speechByLsnr(lsnr: number): boolean {
    return lsnr >= -5;
  }

  /** Применяет порог к кадру на месте. speech — в этом кадре речь. */
  process(samples: Float32Array, speech: boolean): Float32Array {
    if (speech) this.holdLeft = this.holdFrames;
    else if (this.holdLeft > 0) this.holdLeft--;
    const target = this.holdLeft > 0 ? 1 : 0;
    for (let i = 0; i < samples.length; i++) {
      if (this.gain < target) this.gain = Math.min(target, this.gain + this.attackStep);
      else if (this.gain > target) this.gain = Math.max(target, this.gain - this.releaseStep);
      samples[i] *= this.gain;
    }
    return samples;
  }
}
