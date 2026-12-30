// Главный контроллер интерфейса DuoStream: подключение к серверу, сессия WebRTC,
// захват экрана, микрофон с шумодавом, индикатор качества и настройки.
import { SignalingClient, type PeerInfo, type Signal, type SignalingEvents } from './signaling.ts';
import { PeerSession, type OfferSignal, type PeerEvents } from './peer.ts';
import { MicPipeline, DENOISE_MODELS, type DenoiseState } from './audio.ts';
import { probeVideoCodecs, orderCodecs, probeHardwareDecode, preferPeerDecodable, type CodecProbe } from './codecs.ts';
import { StatsMonitor, describeStats, describeIce, formatKbps, formatPath, type Row, type StatsSample } from './stats.ts';
import { closeSourcePicker, openSourcePicker, type SourcePick } from './picker.ts';
import { NativeCaptureTrack, nativeCaptureStatus } from './native-capture.ts';
import { AppAudioTrack } from './app-audio.ts';
import { GlitchDetector, type GlitchInfo } from './glitch.ts';
import { FrameRecorder } from './frame-recorder.ts';
import { Playback, SendGain } from './playback.ts';
import { Chat, hideSpoilers } from './chat.ts';
import { ChatPanel } from './chat-ui.ts';
import { SettingsDialog, setSelect } from './settings.ts';
import { AvatarView, SpeakingGate } from './avatar.ts';
import type { AvatarWho } from './avatar-sync.ts';
import { ReactionSound } from './reaction-sound.ts';
import { ReactionLayer, ReactionPicker } from './reaction-ui.ts';
import { isCustomReactionKey } from './reactions.ts';
import { applyTheme } from './themes.ts';
import { DrawToolbar } from './draw-toolbar.ts';
import { SoundPanel } from './sound-ui.ts';
import { builtinSound, renderSound } from './sounds.ts';
import { DrawLayer, bindPen, containRect } from './draw.ts';
import { OTHER_ROLE, parseRoles, reconcileRoles, roleAfter } from './roles.ts';
import { $, toast, renderIcons, setIcon, renderList } from './ui.ts';
import { playCue, type Cue } from './tones.ts';
import type { CodecName, Config, HotkeyAction, Renderer, Role } from '../../shared/config';
import type { DesktopSource, HotkeyPhase, NativeCaptureEvent, NativeCaptureStatus, UpdateState, UpdateStatus, UpnpState } from '../../shared/duo-api';

// Всё, что интерфейс пишет в консоль (в том числе каждое уведомление), — ещё и в журнал сеанса
// (src/main/logger.ts): по нему разбираются проблемы, которые сложно поймать вживую
const formatLogArg = (a: unknown): string => {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.stack ?? a.message;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
};
const consoleLevels: ['log' | 'info' | 'warn' | 'error', 'info' | 'warn' | 'error'][] = [
  ['log', 'info'],
  ['info', 'info'],
  ['warn', 'warn'],
  ['error', 'error'],
];
for (const [method, level] of consoleLevels) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    original(...args);
    window.duo.log(level, args.map(formatLogArg).join(' '));
  };
}
window.addEventListener('error', (e) => console.error('[ui] ошибка:', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => console.error('[ui] необработанный отказ:', e.reason));
const STATS_LOG_MS = 60_000; // сводка статистики в журнал раз в минуту (и сразу при важных изменениях)

const ROLE_NAME: Record<Role, string> = { streamer: 'Стример', viewer: 'Зритель' };
const FATAL_CODES = new Set(['auth-failed', 'banned', 'replaced', 'bad-version', 'bad-role']);
/** Сколько секунд подряд кодирование должно идти на CPU, прежде чем переключить кодек */
const SW_ENCODER_STRIKES = 5;
/** Пересоздавать сессию из-за ухода энкодера на CPU не чаще, чем раз в 20 с */
const ENCODER_RESTART_COOLDOWN_MS = 20_000;

/** Захват источника трансляции (стример) */
interface Capture {
  stream: MediaStream;
  engine: 'native' | 'chromium';
  native?: NativeCaptureTrack;
  width: number;
  height: number;
  /** Во сколько раз уменьшается кадр перед кодированием */
  scale: number;
  /** Площадь кадра, под который создан энкодер */
  lastArea: number;
  grewSinceEncoderStart?: boolean;
  audioSource?: 'app' | 'system' | null;
  appAudio?: AppAudioTrack;
  sendGain?: SendGain;
}

/** Состояние трансляции, которое стример сообщает зрителю (сигнал stream-state) */
interface StreamStateSignal {
  kind: 'stream-state';
  live: boolean;
  source?: string;
  width?: number;
  height?: number;
  frameRate?: number;
  engine?: Capture['engine'];
  audio?: boolean;
}

type MicPresence = 'on' | 'off' | 'ptt' | 'none';
type NativeStats = Extract<NativeCaptureEvent, { type: 'stats' }> & { write: { avgMs: number; maxMs: number } };
/** Что попало в последнюю сводку журнала (logStatsIfNeeded) */
type StatsMark = { video: string; path: string; freezes: number; lossy: boolean; crackle: boolean; fps: number };

interface AppState {
  cfg: Config;
  configPath: string;
  /** Кто мы сейчас: показываем экран или смотрим. Меняется во время сеанса (js/roles.ts) */
  role: Role;
  /** Место на сервере, выбранное при подключении: 'streamer' держит сервер и порты. До отключения не меняется */
  seat: Role;
  /** Это подключение: новое при каждом «Подключиться» (js/roles.ts) */
  selfId: string;
  /** Пара подключений, для которой действует счётчик смен ролей */
  rolePair: [string, string] | null;
  /** Сколько раз с этим собеседником менялись ролями */
  swaps: number;
  /** Умеет ли собеседник меняться ролями; null — ещё не сообщил, false — у него прежняя версия */
  peerCanSwap: boolean | null;
  /** Наша просьба поменяться, на которую ждём ответа */
  swapOut: { id: string; timer: number; pick: SourcePick | null } | null;
  /** Собеседник увидит рисунок поверх трансляции (сигнал presence); у прежних версий — нет */
  peerCanDraw: boolean;
  /** Собеседник услышит звуковую панель (сигнал presence) */
  peerCanHear: boolean;
  /** Зритель: включено рисование поверх видео */
  drawing: boolean;
  /** Зритель: звук трансляции приглушён клавишей или кнопкой */
  streamQuiet: boolean;
  signaling: SignalingClient | null;
  sigInfo: string;
  /** Второй участник по данным сервера */
  peer: PeerInfo | null;
  peerPresence: { mic: MicPresence; deafened: boolean } | null;
  /** Стример: какие кодеки зритель декодирует аппаратно (сигнал decode-caps); null — неизвестно */
  peerHwDecode: CodecName[] | null;
  presenceSent: string | null;
  session: PeerSession | null;
  monitor: StatsMonitor | null;
  stats: StatsSample | null;
  mic: MicPipeline | null;
  denoiseErrorShown: boolean;
  denoiseWarningShown: string;
  /** MediaStream захвата экрана (стример) */
  screen: MediaStream | null;
  capture: Capture | null;
  /** Встроенный сигнальный сервер стримера */
  hostedServer: { port: number; own: boolean } | null;
  /** Стример: что передать зрителю */
  share: { address: string; port: number; fromRouter?: boolean } | null;
  /** Стример: проброс портов на роутере через UPnP (src/main/upnp.ts) */
  upnp: UpnpState | null;
  /** Белый IP стримера (настройка, HTTPS или STUN) */
  publicIp: string | null;
  /** Последний выбранный источник — для отката на захват Chromium */
  lastPick: SourcePick | null;
  /** Доступен ли собственный захват (src/main/native-capture.ts) */
  nativeStatus: NativeCaptureStatus | null;
  nativeStats: NativeStats | null;
  sourceName: string;
  /** MediaStream видео от стримера (зритель) */
  remoteVideo: MediaStream | null;
  remote: { live: boolean; info: StreamStateSignal | null };
  probe: CodecProbe[] | null;
  codecOrder: CodecName[];
  swStrikes: number;
  /** Когда последний раз пересоздавали сессию из-за ухода энкодера на CPU */
  lastEncoderRestart: number;
  growthTimer: number;
  pathAnnounced: boolean;
  /** Когда P2P-соединился с текущим собеседником — с этого момента идёт счёт времени звонка; null — звонка нет */
  callStartedAt: number | null;
  /** Интервал (1 с) обновления таймера звонка в шапке */
  callTimer: number;
  hudOpen: boolean;
  /** Микрофон выключен кнопкой или горячей клавишей */
  micMuted: boolean;
  /** Звук собеседника выключен (и микрофон вместе с ним) */
  deafened: boolean;
  /** Режим рации: клавиша зажата */
  pttHeld: boolean;
  pttTimer: number;
  /** Версия, о которой уже показали уведомление */
  updateShown: string | null;
  statsLogged: StatsMark | null;
  statsLoggedAt: number;
  /** Чат и файлы (js/chat.ts) — переживает пересоздание WebRTC-сессии */
  chat: Chat;
  /** Зритель: детектор кадров-выбросов (js/glitch.ts) */
  glitches: GlitchDetector | null;
  /** Последние кадры видео для «Отметить глюк» (js/frame-recorder.ts) */
  recorder: FrameRecorder;
  glitchMarking: boolean;
  /** deviceId → название устройства вывода звука */
  outputs: Map<string, string>;
  /** Максимум уровня голоса собеседника с прошлого тика статистики */
  voicePeakDb: number;
  /** То же за последнюю завершённую секунду (для окна статистики) */
  voiceDb: number;
  playback: { voice: Playback; system: Playback };
  overlayActive: boolean;
  /** Последнее входящее сообщение — в оверлей */
  lastChat: { id: number; from: string; text: string; at: number } | null;
  /** Последняя реакция собеседника на трансляцию — в оверлей */
  lastReaction: { text: string; at: number } | null;
  /** Чем рисует окно в этом запуске: выбирается при старте по роли из настроек */
  activeRenderer: Renderer;
}

const state: AppState = {
  cfg: null as unknown as Config, // настройки приходят в init() до всего остального
  configPath: '',
  role: 'streamer',
  seat: 'streamer',
  selfId: '',
  rolePair: null,
  swaps: 0,
  peerCanSwap: null,
  swapOut: null,
  peerCanDraw: false,
  peerCanHear: false,
  drawing: false,
  streamQuiet: false,
  signaling: null,
  sigInfo: '',
  peer: null,
  peerPresence: null,
  peerHwDecode: null,
  presenceSent: null,
  session: null,
  monitor: null,
  stats: null,
  mic: null,
  denoiseErrorShown: false,
  denoiseWarningShown: '',
  screen: null,
  capture: null,
  hostedServer: null,
  share: null,
  upnp: null,
  publicIp: null,
  lastPick: null,
  nativeStatus: null,
  nativeStats: null,
  sourceName: '',
  remoteVideo: null,
  remote: { live: false, info: null },
  probe: null,
  codecOrder: [],
  swStrikes: 0,
  lastEncoderRestart: 0,
  growthTimer: 0,
  pathAnnounced: false,
  callStartedAt: null,
  callTimer: 0,
  hudOpen: false,
  micMuted: false,
  deafened: false,
  pttHeld: false,
  pttTimer: 0,
  updateShown: null,
  statsLogged: null,
  statsLoggedAt: 0,
  chat: new Chat(),
  glitches: null,
  recorder: new FrameRecorder(),
  glitchMarking: false,
  outputs: new Map(),
  voicePeakDb: -Infinity,
  voiceDb: -Infinity,
  playback: null as unknown as AppState['playback'], // создаётся в init()
  overlayActive: false,
  lastChat: null,
  lastReaction: null,
  activeRenderer: 'd3d11',
};

// Для отладки в DevTools (F12): duoDebug.session.pc.remoteDescription.sdp и т. п.
globalThis.duoDebug = state;

let settingsDialog: SettingsDialog;
let chatPanel: ChatPanel | undefined;
let reactionSound: ReactionSound | null = null;
let reactionLayer: ReactionLayer | undefined;
let streamReactionPicker: ReactionPicker | undefined;
let soundPanel: SoundPanel | undefined;
/** Постоянные места аватарок; чат рисует свои сам. Создаются в init(), когда интерфейс готов */
let avatarViews: Record<'chip' | 'stagePeer' | 'stageSelf', AvatarView> | undefined;
/** Мерцание при речи: класс переключается только при смене состояния, с удержанием после спада */
const speakingGates = {
  me: new SpeakingGate((on) => avatarViews?.stageSelf.setSpeaking(on)),
  peer: new SpeakingGate((on) => [avatarViews?.chip, avatarViews?.stagePeer].forEach((view) => view?.setSpeaking(on))),
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ======================= подключение =======================

function fillConnectForm() {
  const s = state.cfg.signaling;
  for (const radio of document.querySelectorAll<HTMLInputElement>('input[name=role]')) radio.checked = radio.value === s.role;
  $<HTMLInputElement>('#fUrl').value = s.url;
  $<HTMLInputElement>('#fHostServer').checked = s.hostServer;
  $<HTMLInputElement>('#fPort').value = String(s.serverPort);
  $<HTMLInputElement>('#fPassword').value = s.password;
  $<HTMLInputElement>('#fName').value = s.displayName;
  updateConnectFields();
}

function selectedRole(): Role {
  return document.querySelector<HTMLInputElement>('input[name=role]:checked')?.value === 'viewer' ? 'viewer' : 'streamer';
}

/** Стример со встроенным сервером указывает порт, остальные — адрес сервера. */
function hostsServer() {
  return selectedRole() === 'streamer' && $<HTMLInputElement>('#fHostServer').checked;
}

function updateConnectFields() {
  const streamer = selectedRole() === 'streamer';
  $('#fHostField').hidden = !streamer;
  $('#fPortField').hidden = !hostsServer();
  $('#btnGenPassword').hidden = !hostsServer();
  $('#fUrlField').hidden = hostsServer();
  updateConnectHint();
}

function updateConnectHint(text?: string, isError = false): void {
  const hint = $('#connectHint');
  hint.classList.toggle('error', isError);
  let fallback;
  if (hostsServer()) {
    fallback = 'Сервер запустится в приложении. Пробросьте этот порт на роутере — адрес для зрителя появится после подключения.';
  } else if (selectedRole() === 'streamer') {
    fallback = 'Отдельный сервер (server/) на этом ПК — обычно ws://127.0.0.1:8787.';
  } else {
    fallback = 'Адрес и пароль даст стример: ws://<его белый IP>:8787.';
  }
  hint.textContent = text ?? fallback;
}

/**
 * Внешний IP стримера для адреса зрителю и кандидатов проброшенного порта: из настроек, иначе
 * по HTTPS (так же, как зритель придёт к серверу по TCP), и только в крайнем случае через STUN —
 * провайдер или роутер может уводить UDP к серверам Google через другой адрес.
 */
async function detectPublicIp(network: Config['network']): Promise<string | null> {
  if (network.publicIp) return network.publicIp;
  return (await window.duo.getPublicIp()) ?? stunPublicIp(network);
}

async function stunPublicIp(network: Config['network']): Promise<string | null> {
  const pc = new RTCPeerConnection({ iceServers: network.iceServers });
  try {
    const found = new Promise<string | null>((resolve) => {
      setTimeout(() => resolve(null), 4000);
      pc.onicecandidate = (e) => {
        if (!e.candidate) resolve(null);
        else if (e.candidate.type === 'srflx' && e.candidate.address && !e.candidate.address.includes(':')) resolve(e.candidate.address);
      };
    });
    pc.createDataChannel('probe');
    await pc.setLocalDescription(await pc.createOffer());
    return await found;
  } catch {
    return null;
  } finally {
    pc.close();
  }
}

/** 16 случайных символов без похожих (0/O, 1/l/I) — около 93 бит, перебрать нереально */
async function generatePassword() {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(16));
  const password = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  const field = $<HTMLInputElement>('#fPassword');
  field.value = password;
  field.type = 'text'; // показываем: его нужно передать зрителю
  try {
    await navigator.clipboard.writeText(password);
    toast('Пароль скопирован — передайте его зрителю', 'ok', 5000);
  } catch {
    toast('Пароль создан — передайте его зрителю', 'ok', 5000);
  }
}

/** Запускает встроенный сервер; если порт уже занят (работает отдельный server/), подключаемся к нему. */
async function startHostedServer(port: number, password: string): Promise<void> {
  const result = await window.duo.server.start(port, password, state.cfg.signaling.allowedIps);
  if (!result.ok) {
    const weak = /^password: (.+?) \(config\.json/.exec(result.error ?? '');
    if (weak) throw new Error(`${weak[1]}. Нажмите «Сгенерировать» — получится надёжный пароль`);
    if (result.code !== 'EADDRINUSE') throw new Error(`встроенный сервер не запустился: ${result.error}`);
    toast(
      `Порт ${port} занят другим сервером (например, запущенным отдельно через npm start в папке server) — подключаюсь к нему. ` +
        'Если пароль «неверный», закройте тот сервер или смените порт.',
      'warn',
      12000,
    );
  }
  state.hostedServer = { port, own: result.ok };
}

/** Стример: адрес, который нужно передать зрителю, и белый IP для кандидатов проброшенного порта. */
function prepareShareAddress(port: number): void {
  state.share = { address: `ws://<ваш белый IP>:${port}`, port };
  void detectPublicIp(state.cfg.network).then((ip) => {
    // Адрес, который сообщил сам роутер (UPnP), точнее — его не перебиваем
    if (ip && !state.share?.fromRouter) applyPublicIp(ip);
  });
}

function applyPublicIp(ip: string, { fromRouter = false } = {}): void {
  if (!state.share) return;
  state.publicIp = ip;
  state.share.address = `ws://${ip}:${state.share.port}`;
  if (fromRouter) state.share.fromRouter = true;
  if (state.seat === 'streamer') state.session?.addPublicIp(ip);
  render();
}

/**
 * Стример: просим роутер открыть порт сервера и UDP-диапазон WebRTC (UPnP) — без ручного проброса.
 * Не ждём: подключение к серверу идёт параллельно, результат появится под адресом для зрителя.
 */
function openRouterPorts(serverPort: number | null): void {
  const n = state.cfg.network;
  if (!n.upnp) return;
  const { min, max } = n.udpPortRange;
  const udp = min ? Array.from({ length: max - min + 1 }, (_, i) => min + i) : [];
  state.upnp = { status: 'working' };
  render();
  void window.duo.upnp
    .open(serverPort ? [serverPort] : [], udp)
    .catch((err: Error): UpnpState => ({ status: 'unavailable', message: err.message }))
    .then((result) => {
      if (!state.signaling || state.seat !== 'streamer') return;
      state.upnp = result;
      if (result.cgnat) {
        toast(
          `У роутера нет белого IP: провайдер выдал ему серый адрес ${result.externalIp}. Зритель не сможет ` +
            'подключиться — нужен белый IP у провайдера (docs/03-static-ip.md).',
          'error',
          15000,
        );
      } else if (result.externalIp && !n.publicIp) {
        applyPublicIp(result.externalIp, { fromRouter: true });
      }
      render();
    });
}

function upnpNote() {
  const u = state.upnp;
  if (!u) return '';
  if (u.status === 'working') return 'Открываю порты на роутере (UPnP)…';
  if (u.status === 'unavailable') {
    return 'Роутер не открыл порты сам (UPnP выключен или не поддерживается). Если порты уже проброшены вручную — всё в порядке, иначе включите UPnP в настройках роутера.';
  }
  const manual = u.manual ? `, ${u.manual} уже были проброшены вручную` : '';
  if (u.status === 'partial') return `Часть портов роутер не открыл: ${u.message}`;
  return `Порты открыты на роутере автоматически (UPnP${u.router ? `, ${u.router}` : ''}${manual}) — до отключения.`;
}

async function connect(event: Event): Promise<void> {
  event.preventDefault();
  const role = selectedRole();
  const hostServer = role === 'streamer' && $<HTMLInputElement>('#fHostServer').checked;
  const port = Math.round(Number($<HTMLInputElement>('#fPort').value));
  const url = hostServer ? `ws://127.0.0.1:${port}` : $<HTMLInputElement>('#fUrl').value.trim();
  const password = $<HTMLInputElement>('#fPassword').value;
  const name = $<HTMLInputElement>('#fName').value.trim();
  if (hostServer && !(port >= 1 && port <= 65535)) return updateConnectHint('Порт — число от 1 до 65535, обычно 8787', true);
  if (!/^wss?:\/\/[^\s/]+/i.test(url)) return updateConnectHint('Адрес должен начинаться с ws://, например ws://203.0.113.10:8787', true);
  if (password.length < 8) return updateConnectHint('Пароль — не короче 8 символов, одинаковый у стримера и зрителя', true);

  $<HTMLButtonElement>('#btnConnect').disabled = true;
  console.log(`[connect] ${role}, сервер ${hostServer ? `встроенный, порт ${port}` : url}`);
  try {
    const signalingCfg = { ...state.cfg.signaling, password, role, displayName: name, hostServer, serverPort: port || state.cfg.signaling.serverPort };
    if (!hostServer) signalingCfg.url = url;
    state.cfg = await window.duo.saveConfig({ ...state.cfg, signaling: signalingCfg });
    Object.assign(state, { role, seat: role, selfId: crypto.randomUUID(), rolePair: null, swaps: 0, peerCanSwap: null });
    if (hostServer) await startHostedServer(port, password);
    if (role === 'streamer') prepareShareAddress(hostServer ? port : Number(new URL(url).port) || 80);
    if (role === 'streamer') openRouterPorts(hostServer ? port : null);
    await ensureMic();
    if (role === 'streamer') {
      await ensureCodecProbe();
      warnStreamerRenderer();
    }

    const signaling = new SignalingClient({ url, password, role, name: name || ROLE_NAME[role] });
    state.signaling = signaling;
    signaling.onSignal = handleSignal;
    signaling.on('state', onSignalingState);
    signaling.on('welcome', ({ peer }) => {
      const was = state.peer;
      state.peer = peer;
      // Подключились заново и увидели другого человека (или никого) — чужая аватарка не должна остаться
      if (was && (peer?.name !== was.name || peer?.role !== was.role || peer?.ip !== was.ip)) {
        forgetPeer(was);
        stopCallTimer(true); // звонок с прежним собеседником кончился — время нового считается с нуля
        state.peerCanSwap = null;
      }
      if (state.peer) {
        if (!was) uiCue('join');
        onPeerPresent();
      }
      render();
    });
    signaling.on('peer-joined', ({ peer }) => {
      forgetPeer(state.peer); // свою аватарку он предложит, когда откроются каналы
      stopCallTimer(true); // пришёл новый собеседник на место прежнего — время звонка заново
      state.peer = peer;
      state.peerCanSwap = null;
      toast(`${peerDisplayName()} подключился`, 'ok');
      uiCue('join');
      onPeerPresent();
      render();
    });
    signaling.on('peer-left', onPeerLeft);
    signaling.on('server-error', onServerError);
    await signaling.connect();
  } catch (err) {
    toast(`Не удалось подключиться: ${(err as Error).message}`, 'error');
    teardown();
  } finally {
    $<HTMLButtonElement>('#btnConnect').disabled = false;
    render();
  }
}

function onSignalingState(detail: SignalingEvents['state']): void {
  if (detail.state !== 'open') dropSwapRequest('Связь с сервером прервалась — роли не поменялись. Попробуйте ещё раз.');
  if (detail.state === 'reconnecting') {
    state.sigInfo = `Сервер: ${detail.message}, повтор через ${Math.round((detail.delay ?? 0) / 1000)} с`;
  } else if (detail.state === 'failed') {
    toast(`Сигнальный сервер: ${detail.message}`, 'error', 8000);
    teardown();
    updateConnectHint(detail.message, true);
  }
  render();
}

function onServerError({ code, message }: SignalingEvents['server-error']): void {
  // no-peer — сообщение ушло в момент, когда собеседник отключался; фатальные покажет onSignalingState
  if (code === 'no-peer' || FATAL_CODES.has(code)) return;
  toast(message, 'error', 8000);
}

function onPeerPresent() {
  state.presenceSent = null; // собеседник (пере)подключился — сообщаем ему своё состояние заново
  sendPresence();
  if (state.role !== 'streamer') {
    void sendDecodeCaps();
    return; // зритель ждёт offer
  }
  startStreamerSession().catch((err: Error) => toast(`Ошибка WebRTC: ${err.message}`, 'error'));
}

/** Собеседника больше нет или это другой человек: его аватарка и подпись в чате не должны перейти к следующему */
function forgetPeer(was: PeerInfo | null): void {
  if (was) chatPanel?.sealPeerHistory(was.name);
  state.chat.avatars.resetPeer();
  state.chat.reactions.resetPeer();
}

function onPeerLeft() {
  toast(`${peerDisplayName()} отключился`, 'warn');
  uiCue('leave');
  dropSwapRequest();
  state.peerCanSwap = null;
  forgetPeer(state.peer);
  state.peer = null;
  state.peerPresence = null;
  state.peerHwDecode = null;
  stopCallTimer(true);
  void closeSession();
  render();
}

async function disconnect(): Promise<void> {
  await Promise.race([closeSession({ bye: true }), sleep(500)]);
  teardown();
}

function teardown(): void {
  dropSwapRequest();
  window.duo.draw.setTarget(null);
  setStreamQuiet(false);
  closeSourcePicker();
  void closeSession();
  if (state.screen) {
    stopCapture(state.screen, state.capture);
    Object.assign(state, { screen: null, capture: null, nativeStats: null });
  }
  const signaling = state.signaling;
  state.signaling = null;
  forgetPeer(state.peer);
  state.peer = null;
  state.peerPresence = null;
  state.peerHwDecode = null;
  Object.assign(state, { role: state.seat, rolePair: null, swaps: 0, peerCanSwap: null });
  stopCallTimer(true);
  signaling?.close();
  // Встроенный сервер живёт, пока стример подключён
  if (state.hostedServer?.own) void window.duo.server.stop();
  state.hostedServer = null;
  state.share = null;
  if (state.upnp) void window.duo.upnp.close(); // порты на роутере больше не нужны
  state.upnp = null;
  state.mic?.stop();
  state.mic = null;
  state.glitches?.stop();
  state.glitches = null;
  state.chat.interrupt();
  console.log('[connect] отключено');
  render();
}

// ======================= WebRTC-сессия =======================

function createSession(role: Role, sid?: string): PeerSession {
  let serverHost = '';
  try {
    serverHost = new URL(state.signaling?.url ?? '').hostname;
  } catch {
    // адрес уже проверен при подключении
  }
  const session = new PeerSession({
    role,
    hosting: state.seat === 'streamer',
    sid,
    cfg: state.cfg,
    send: (msg) => state.signaling?.sendSignal(msg) ?? Promise.resolve(false),
    micTrack: state.mic?.track ?? null,
    serverHost,
    publicIp: state.seat === 'streamer' ? state.publicIp : null,
  });
  session.on('track', onRemoteTrack);
  session.on('datachannels', () => state.chat.attach(session));
  session.on('state', ({ state: pcState }) => onPeerState(session, pcState));
  session.on('gave-up', () =>
    toast('Не удалось восстановить P2P-соединение. Проверьте сеть и проброс портов, затем переподключитесь.', 'error', 10000),
  );
  session.on('forwarded-candidate', ({ ip, port }) => console.log(`[ice] кандидат через проброшенный порт: ${ip}:${port}`));
  state.session = session;
  console.log(`[session] новая WebRTC-сессия (${role}, ${session.sid})`);
  state.monitor = new StatsMonitor(session);
  state.stats = null;
  state.swStrikes = 0;
  state.pathAnnounced = false;
  return session;
}

async function startStreamerSession(): Promise<void> {
  if (state.role !== 'streamer') return;
  void closeSession();
  const session = createSession('streamer');
  await session.startAsStreamer({
    codecOrder: sessionCodecOrder(),
    screenStream: state.screen,
    scaleDownBy: state.capture?.scale ?? 1,
  });
  sendStreamState();
}

/** Закрывает текущую сессию; с bye=true предупреждает собеседника. Возвращает промис отправки bye. */
function closeSession({ bye = false } = {}): Promise<unknown> {
  const session = state.session;
  if (!session) return Promise.resolve();
  const sent = bye ? session.send({ kind: 'bye' }) : Promise.resolve();
  console.log(`[session] сессия ${session.sid} закрыта`);
  if (state.chat.session === session) state.chat.detach(); // передачи файлов продолжатся в следующей сессии
  session.close();
  state.session = null;
  state.monitor = null;
  state.stats = null;
  state.remoteVideo = null;
  if (state.role !== 'streamer') state.recorder.attach(null);
  state.remote = { live: false, info: null };
  state.playback.voice.detach();
  state.playback.system.detach();
  render();
  return sent;
}

async function handleSignal(msg: Signal): Promise<void> {
  if (msg.kind === 'glitch-mark') {
    void markGlitch(false);
    return;
  }
  if (msg.kind === 'decode-caps') {
    const names = Array.isArray(msg.hw) ? msg.hw.filter((c): c is CodecName => ['AV1', 'H264', 'VP9', 'VP8'].includes(String(c))) : [];
    state.peerHwDecode = names;
    console.log(`[codecs] собеседник декодирует аппаратно: ${names.length ? names.join(', ') : 'ничего'}`);
    applyPeerCodecOrder();
    return;
  }
  if (msg.kind === 'presence') {
    // Микрофон и звук собеседника — не зависят от WebRTC-сессии
    state.peerCanDraw = msg.draw === true;
    state.peerCanHear = msg.sounds === true;
    reconcileSwaps(msg.roles);
    const mic: MicPresence = ['on', 'off', 'ptt', 'none'].includes(msg.mic as string) ? (msg.mic as MicPresence) : 'on';
    state.peerPresence = { mic, deafened: Boolean(msg.deafened) };
    console.log(`[peer] микрофон ${mic}, звук ${msg.deafened ? 'выключен' : 'включён'}`);
    render();
    return;
  }
  if (msg.kind === 'role-swap') {
    onSwapSignal(msg);
    return;
  }
  try {
    if (msg.kind === 'offer') {
      if (state.role !== 'viewer') return;
      let session = state.session;
      if (!session || session.sid !== msg.sid) {
        void closeSession();
        session = createSession('viewer', msg.sid as string);
      }
      state.remote.live = Boolean(msg.live);
      await session.handleOffer(msg as unknown as OfferSignal);
      return;
    }
    const session = state.session;
    if (!session || msg.sid !== session.sid) return;
    switch (msg.kind) {
      case 'answer':
        await session.handleAnswer(msg as unknown as { sdp: string });
        break;
      case 'candidate':
        await session.addRemoteCandidate(msg.candidate as RTCIceCandidateInit);
        break;
      case 'restart-request':
        // Просьба могла уйти до смены ролей — тогда восстанавливает уже собеседник
        if (state.role === 'streamer') session.recover({ force: true });
        break;
      case 'stream-state': {
        if (state.role !== 'viewer') break; // отправлено до смены ролей
        const info = msg as unknown as StreamStateSignal;
        const wasLive = state.remote.live;
        state.remote = { live: Boolean(info.live), info };
        if (!info.live) drawLayer?.erase(null);
        if (info.live && !wasLive) {
          toast(`Трансляция началась: ${info.source || 'экран'}`, 'ok');
          uiCue('streamStart');
        }
        if (!info.live && wasLive) {
          toast('Стример остановил трансляцию', 'warn');
          uiCue('streamEnd');
        }
        break;
      }
      case 'bye':
        toast('Собеседник завершил сеанс', 'warn');
        stopCallTimer(true);
        void closeSession();
        break;
      default:
        break;
    }
  } catch (err) {
    toast(`Ошибка согласования WebRTC: ${(err as Error).message}`, 'error', 8000);
  } finally {
    render();
  }
}

function onPeerState(session: PeerSession, pcState: RTCPeerConnectionState): void {
  if (session !== state.session) return;
  console.log(`[session] P2P: ${pcState}`);
  if (pcState === 'connected' && !state.pathAnnounced) {
    state.pathAnnounced = true;
    setTimeout(async () => {
      if (session !== state.session) return;
      const stats = await state.monitor?.sample().catch(() => null);
      if (stats?.path) toast(`Соединение: ${formatPath(stats.path)}`, stats.path.relay ? 'warn' : 'ok', 6000);
    }, 700);
  }
  // Таймер звонка переживает пересоздание WebRTC-сессии: считается время с текущим собеседником, а не с одной сессией
  if (pcState === 'connected') startCallTimer();
  render();
}

/** Время звонка: ЧЧ:ММ:СС, часы — только когда они есть */
function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderCallTimer(): void {
  const el = $<HTMLElement>('#callTimer');
  const startedAt = state.callStartedAt;
  el.hidden = startedAt === null;
  if (startedAt !== null) el.textContent = formatCallDuration(Date.now() - startedAt);
}

function startCallTimer(): void {
  if (state.callStartedAt !== null) return;
  state.callStartedAt = Date.now();
  state.callTimer = window.setInterval(renderCallTimer, 1000);
  console.log('[call] P2P-соединение установлено, счёт времени звонка начат');
}

/** @param summary записать в журнал, сколько длился звонок */
function stopCallTimer(summary: boolean): void {
  window.clearInterval(state.callTimer);
  state.callTimer = 0;
  const startedAt = state.callStartedAt;
  state.callStartedAt = null;
  if (summary && startedAt !== null) {
    console.log(`[call] звонок завершён, длительность ${formatCallDuration(Date.now() - startedAt)}`);
  }
}

function onRemoteTrack({ kind, stream, track }: PeerEvents['track']): void {
  if (kind === 'video') {
    state.remoteVideo = stream;
    syncDebugFrames();
    track.addEventListener('unmute', render);
  } else {
    const playback = kind === 'system' ? state.playback.system : state.playback.voice;
    playback.attach(stream);
    void applySink(playback);
  }
  render();
}

/**
 * Отладочные инструменты кадров (настройка app.debugFrames): запись последних кадров для «Отметить глюк»
 * (у стримера — захваченных, у зрителя — декодированных) и поиск кадров-выбросов у зрителя. Оба работают на
 * каждом кадре: копия в памяти видеокарты и чтение кадра с неё — на слабом ПК это заметно, поэтому только по запросу.
 */
function syncDebugFrames(): void {
  const on = state.cfg.app.debugFrames;
  const track = state.role === 'streamer' ? state.screen?.getVideoTracks()[0] : state.remoteVideo?.getVideoTracks()[0];
  state.recorder.attach(on ? (track ?? null) : null);
  if (on && state.role !== 'streamer' && state.remoteVideo && !state.glitches) {
    state.glitches = new GlitchDetector($<HTMLVideoElement>('#video'), onGlitch);
    state.glitches.start();
  } else if (!on && state.glitches) {
    state.glitches.stop();
    state.glitches = null;
  }
}

/**
 * «Отметить глюк»: последние ~2 с кадров видео — у зрителя декодированных, у стримера захваченных — в папку
 * рядом с журналом. Нажал один — сохраняют оба (сигнал собеседнику), по кадрам видно, где рождается глюк.
 * @param local отметили здесь (а не собеседник)
 */
async function markGlitch(local: boolean): Promise<void> {
  if (local && state.peer) void state.signaling?.sendSignal({ kind: 'glitch-mark' });
  if (state.glitchMarking) return;
  if (!state.cfg.app.debugFrames) {
    if (local) toast('Отметка глюка: включите в настройках «Отладка: кадры для поиска глюков»', 'warn', 8000);
    else console.warn('[glitch] собеседник отметил глюк, но запись кадров здесь выключена (настройка «Отладка: кадры»)');
    return;
  }
  const who = local ? 'вы' : state.peer?.name ?? 'собеседник';
  if (!state.recorder.frames.length) {
    console.warn(`[glitch] отметка (${who}): кадров нет — видео не идёт`);
    if (local) toast('Отметка глюка: видео сейчас не идёт — сохранять нечего', 'warn');
    return;
  }
  state.glitchMarking = true;
  try {
    const frames = await state.recorder.dump();
    const role = state.role === 'streamer' ? 'streamer' : 'viewer';
    const res = await window.duo.saveLogFrames(`mark-${role}`, frames);
    const v = state.stats?.video;
    const context = v ? ` | видео ${v.codec} ${v.impl} ${v.width}×${v.height} @ ${v.fps} к/с, потери ${state.stats?.lossPct?.toFixed(2) ?? '—'}%` : '';
    console.warn(`[glitch] отметка (${who}): ${res ? `${res.saved} кадров → ${res.dir}` : 'не сохранено (лимит за сеанс)'}${context}`);
    if (res) {
      toast(`Глюк отмечен${local ? '' : ` (${who})`}: ${res.saved} последних кадров сохранено рядом с журналом`, 'ok', 6000, {
        label: 'Показать',
        onClick: () => void window.duo.revealLog(),
      });
    }
  } catch (err) {
    console.warn(`[glitch] отметка не сохранилась: ${(err as Error).message}`);
  } finally {
    state.glitchMarking = false;
  }
}

/** Кадр-выброс у зрителя: в журнал (с картинкой «до — глюк — после» рядом с ним) */
async function onGlitch(info: GlitchInfo): Promise<void> {
  const { image, ...rest } = info;
  const file = image ? await window.duo.saveLogImage(image).catch(() => null) : null;
  const v = state.stats?.video;
  const context = v ? ` | видео ${v.codec} ${v.impl} ${v.width}×${v.height}, потери ${state.stats?.lossPct?.toFixed(2) ?? '—'}%` : '';
  console.warn(`[glitch] кадр-выброс ${JSON.stringify(rest)}${file ? `, картинка ${file}` : ''}${context}`);
}

function glitchSummary(): string {
  const g = state.glitches!;
  return `${g.count} за сеанс (проверено кадров ${g.checked}; картинки — рядом с журналом)`;
}

async function applySink(playback: Playback): Promise<void> {
  try {
    await playback.setSink(state.cfg.audio.outputDeviceId);
  } catch (err) {
    toast(`Устройство вывода недоступно: ${(err as Error).message}`, 'warn');
  }
}

// ======================= смена ролей =======================

/** Сколько ждём ответа. Обычно он приходит сразу, но одна из версий спрашивала собеседника */
const SWAP_REQUEST_MS = 60_000;
/** За сколько новое направление видео должно согласоваться; иначе WebRTC-сессия пересоздаётся */
const TAKE_OVER_MS = 6000;

/** declined — от версии, которая спрашивала согласие */
type SwapDecline = 'declined' | 'renderer' | 'stale';

const sendSwap = (op: 'request' | 'cancel' | 'decline', id: string, extra: object = {}) =>
  state.signaling?.sendSignal({ kind: 'role-swap', op, id, ...extra }) ?? Promise.resolve(false);

/**
 * Кнопка «Показать свой экран» / «Передать показ». Подтверждения у собеседника не спрашиваем: программой пользуются
 * двое своих. Экран при этом без действия его хозяина не показывается: зритель сначала сам выбирает источник, и только
 * потом роли меняются (трансляция собеседника до этого идёт), а при передаче источник выбирает новый стример.
 * Повторное нажатие, пока ответа нет, отменяет просьбу.
 */
async function onSwapButton(): Promise<void> {
  if (state.swapOut) {
    void sendSwap('cancel', state.swapOut.id);
    clearSwapOut();
    render();
    return;
  }
  const ready = () => Boolean(state.peer) && state.signaling?.state === 'open' && state.peerCanSwap !== null;
  if (!ready()) return;
  if (!state.peerCanSwap) {
    toast(
      `У собеседника прежняя версия DuoStream — она не умеет меняться ролями во время сеанса. Попросите обновить программу; ` +
        'пока поменяться можно, только переподключившись.',
      'warn',
      10000,
    );
    return;
  }
  let pick: SourcePick | null = null;
  if (state.role === 'viewer') {
    if (warnTakeOverRenderer()) return;
    pick = await chooseSource();
    // Пока выбирали, собеседник мог отключиться или сам передать показ (тогда окно выбора закрылось без выбора)
    if (!pick || !ready() || !state.peerCanSwap || state.role !== 'viewer' || state.swapOut) return;
  }
  const id = crypto.randomUUID();
  const timer = window.setTimeout(() => {
    void sendSwap('cancel', id);
    clearSwapOut();
    toast(`${peerDisplayName()} не ответил — роли не поменялись`, 'warn');
    render();
  }, SWAP_REQUEST_MS);
  state.swapOut = { id, timer, pick };
  console.log(`[roles] прошу поменяться ролями (смен: ${state.swaps})`);
  void sendSwap('request', id, { swaps: state.swaps }).then((sent) => {
    if (sent || state.swapOut?.id !== id) return;
    clearSwapOut();
    toast('Просьба не отправлена: нет связи с сервером', 'warn');
    render();
  });
  render();
}

function clearSwapOut(): void {
  clearTimeout(state.swapOut?.timer);
  state.swapOut = null;
}

/** Собеседник пропал или связь оборвалась: просьба больше не действует */
function dropSwapRequest(notice = ''): void {
  if (!state.swapOut) return;
  clearSwapOut();
  if (notice) toast(notice, 'warn');
}

function onSwapSignal(msg: Signal): void {
  const id = String(msg.id ?? '');
  if (msg.op === 'decline') {
    if (state.swapOut?.id !== id) return;
    clearSwapOut();
    const reasons: Record<SwapDecline, string> = {
      declined: `${peerDisplayName()} отказался меняться ролями`,
      renderer: `${peerDisplayName()} сейчас не может показывать экран: программа запущена с отрисовкой для просмотра и ждёт перезапуска`,
      stale: 'Роли не поменялись. Попробуйте ещё раз.',
    };
    toast(reasons[msg.reason as SwapDecline] ?? reasons.declined, 'warn', 7000);
    render();
  } else if (msg.op === 'request') {
    if (msg.swaps !== state.swaps) {
      void sendSwap('decline', id, { reason: 'stale' });
    } else if (!state.swapOut && state.role === 'viewer' && warnTakeOverRenderer()) {
      void sendSwap('decline', id, { reason: 'renderer' });
    } else {
      // Оба нажали одновременно — тоже сюда: каждый примет просьбу другого, и смена получится одна
      if (!state.swapOut && state.role === 'viewer') {
        // В игре окна не видно — что пора выбрать экран, скажут звук и оверлей
        uiCue('ask');
        state.lastChat = { id: SWAP_OVERLAY_ID, from: peerDisplayName(), text: 'передал вам показ — выберите экран', at: Date.now() };
      }
      commitSwap(state.swaps + 1, { agreed: true });
    }
  }
}

/** id подсказки в оверлее: у сообщений чата они неотрицательные */
const SWAP_OVERLAY_ID = -1;

/** Счётчик смен из presence собеседника: его согласие на нашу просьбу, а после обрыва — сверка ролей */
function reconcileSwaps(value: unknown): void {
  const peer = parseRoles(value);
  state.peerCanSwap = Boolean(peer);
  if (!peer) {
    // Прежняя версия (или другой собеседник с ней) знает только роли, выбранные при подключении
    state.rolePair = null;
    commitSwap(0);
    return;
  }
  const { pair, swaps } = reconcileRoles(state.seat, { id: state.selfId, pair: state.rolePair, swaps: state.swaps }, peer);
  state.rolePair = pair;
  commitSwap(swaps, { agreed: Boolean(state.swapOut) && swaps === state.swaps + 1 });
}

/**
 * Смены считаются состоявшимися: запоминаем счётчик, сообщаем его собеседнику и меняем роль.
 * @param agreed договорились только что (а не сверили роли после обрыва) — новому стримеру сразу выбор источника
 */
function commitSwap(swaps: number, { agreed = false } = {}): void {
  const pick = state.swapOut?.pick ?? null; // источник, который новый стример выбрал заранее
  if (swaps !== state.swaps) {
    clearSwapOut();
  }
  state.swaps = swaps;
  sendPresence(); // раньше offer: собеседник должен узнать о своей роли до него
  const role = roleAfter(state.seat, swaps);
  if (role !== state.role) changeRole(role, agreed, pick);
}

function changeRole(role: Role, agreed: boolean, pick: SourcePick | null): void {
  console.log(`[roles] ${state.role} → ${role} (смен: ${state.swaps}${agreed ? '' : ', сверка после подключения'})`);
  closePopovers();
  closeSourcePicker();
  // Прежний стример: захват останавливается сразу, до любых согласований
  const { screen, capture } = state;
  Object.assign(state, { role, screen: null, capture: null, sourceName: '', nativeStats: null, lastPick: null });
  if (screen) stopCapture(screen, capture);
  clearTimeout(state.growthTimer);
  rampTimers.forEach(clearTimeout);
  rampTimers = [];
  pictureStatic = false;
  staticProbe = null;
  floorStrikes = 0;
  cpuLimitStrikes = 0;
  state.swStrikes = 0;
  // Прежний зритель: видео и звук трансляции больше не приходят; голос остаётся
  state.remote = { live: false, info: null };
  state.remoteVideo = null;
  state.playback.system.detach();
  state.glitches?.stop();
  state.glitches = null;
  state.recorder.attach(null);
  drawLayer?.erase(null);
  window.duo.draw.setTarget(null);
  setStreamQuiet(false);

  const session = state.session;
  if (session) {
    session.setRole(role);
    state.monitor = new StatsMonitor(session);
    state.stats = null;
  }
  if (screen) uiCue('streamEnd');
  if (role === 'viewer') {
    toast(agreed ? `Теперь показывает ${peerDisplayName()}, вы смотрите` : 'Вы снова зритель', 'ok');
    void sendDecodeCaps();
  } else {
    toast(agreed ? (pick ? 'Теперь показываете вы' : `${peerDisplayName()} передал вам показ — выберите экран или окно`) : 'Показываете вы — нажмите «Начать стрим»', 'ok');
    takeOverStream(agreed).catch((err: Error) => toast(`Ошибка WebRTC: ${err.message}`, 'error'));
    if (agreed) void (pick ? beginCapture(pick) : startStream());
  }
  render();
}

/**
 * Новый стример разворачивает видео на себя в том же соединении. Если роли сверены после обрыва (agreed = false:
 * у собеседника прежней сессии уже нет, даже если у нас она числится живой), P2P сейчас не установлен или новое
 * направление не согласовалось, соединение пересоздаётся: голос прервётся на секунду, чат и файлы продолжатся.
 */
async function takeOverStream(agreed: boolean): Promise<void> {
  await ensureCodecProbe().catch((err: Error) => console.warn('[codecs]', err.message));
  const session = state.session;
  if (state.role !== 'streamer' || !state.peer) return;
  if (!agreed || session?.pc.connectionState !== 'connected') return startStreamerSession();
  try {
    await session.takeOver(sessionCodecOrder());
    await sleep(TAKE_OVER_MS);
  } catch (err) {
    console.warn('[roles] смена направления видео:', (err as Error).message);
  }
  // Связь с сервером пропала — ответ и не мог прийти; после переподключения сессия начнётся сама (onPeerPresent)
  if (state.session !== session || session.role !== 'streamer' || session.sendsVideo || state.signaling?.state !== 'open') return;
  console.warn('[roles] новое направление видео не согласовалось — пересоздаю сессию');
  await startStreamerSession();
}

// ======================= трансляция (стример) =======================

function captureConstraints(video: Config['video']): MediaTrackConstraints {
  const constraints: MediaTrackConstraints = { frameRate: { ideal: video.frameRate, max: video.frameRate } };
  if (video.width && video.height) Object.assign(constraints, { width: { max: video.width }, height: { max: video.height } });
  return constraints;
}

/** Окно выбора источника с текущими параметрами трансляции */
function chooseSource(): Promise<SourcePick | null> {
  const v = state.cfg.video;
  const resolution = v.width && v.height ? `${v.width}×${v.height}` : 'разрешение источника';
  return openSourcePicker({
    captureAudio: state.cfg.audio.captureSystemAudio,
    info: `${resolution} · ${v.frameRate} FPS · до ${formatKbps(v.bitrateKbps)} · ${state.codecOrder[0] ?? v.codecs[0]}`,
  });
}

const RENDERER_NAME: Record<Renderer, string> = {
  d3d11: 'D3D11',
  opengl: 'OpenGL',
  vulkan: 'Vulkan',
  software: 'без видеокарты',
};

/**
 * Способ отрисовки выбирается при запуске, а другой, кроме D3D11, — только для просмотра (настройка зрителя).
 * Стал стримером без перезапуска — захват и кодирование работают плохо: аппаратного кодировщика нет
 * (Media Foundation работает через D3D11), видео кодирует процессор, а кадры захвата (текстуры D3D11)
 * в предпросмотре мигают белым. Перезапуск с ролью стримера сам включит D3D11.
 */
function streamerRendererProblem(): string | null {
  if (state.activeRenderer === 'd3d11') return null;
  return (
    `Сейчас отрисовка «${RENDERER_NAME[state.activeRenderer]}» — она для просмотра. Для трансляции нужен D3D11: ` +
    'иначе видео кодирует процессор, а картинка мигает. Перезапустите DuoStream — стример получит D3D11 сам.'
  );
}

/**
 * Зритель с отрисовкой не через D3D11 собрался показывать. Простой перезапуск не поможет: роль в настройках —
 * «зритель», и отрисовка вернётся. Поэтому кнопка сначала меняет саму настройку.
 */
function warnTakeOverRenderer(): boolean {
  if (state.activeRenderer === 'd3d11') return false;
  toast(
    `Чтобы показывать экран, нужна отрисовка D3D11, а сейчас «${RENDERER_NAME[state.activeRenderer]}» (настройка «Вывод видео»). ` +
      'Включить D3D11 и перезапустить DuoStream? После перезапуска подключитесь и поменяйтесь ролями снова.',
    'warn',
    0,
    {
      label: 'Включить и перезапустить',
      onClick: () =>
        void window.duo
          .saveConfig({ ...state.cfg, video: { ...state.cfg.video, renderer: 'd3d11' } })
          .then(() => window.duo.relaunch())
          .catch((err: Error) => toast(`Не удалось: ${err.message}`, 'error')),
    },
  );
  return true;
}

function warnStreamerRenderer(level: 'warn' | 'error' = 'warn'): boolean {
  const problem = streamerRendererProblem();
  if (!problem) return false;
  toast(problem, level, 0, { label: 'Перезапустить', onClick: () => void window.duo.relaunch() });
  return true;
}

async function startStream(): Promise<void> {
  if (warnStreamerRenderer('error')) return;
  const pick = await chooseSource();
  if (pick && state.role === 'streamer') await beginCapture(pick);
}

/**
 * Другой источник во время трансляции: новый трек подменяет старый в том же соединении (replaceTrack),
 * зритель не переподключается. Если новый источник не открылся, остаётся прежний.
 */
async function switchSource(): Promise<void> {
  if (!state.screen) return;
  const pick = await chooseSource();
  if (pick && state.screen) await beginCapture(pick);
}

// ---------- быстрые настройки трансляции (кнопка «Качество») ----------

function streamQualityLabel(v: Config['video']): string {
  return `${v.height ? `${v.height}p` : 'Источник'} · ${v.frameRate} FPS`;
}

function fillStreamQuality(): void {
  const v = state.cfg.video;
  setSelect($<HTMLSelectElement>('#qResolution'), `${v.width}x${v.height}`, `${v.width} × ${v.height}`);
  setSelect($<HTMLSelectElement>('#qFps'), String(v.frameRate), `${v.frameRate} FPS`);
  setSelect($<HTMLSelectElement>('#qBitrate'), String(v.bitrateKbps), formatKbps(v.bitrateKbps));
}

/** Всплывающие панели нижней строки: кнопка → панель. Открыта не больше одной. */
const POPOVERS: Record<string, { button: string; onOpen?: () => void }> = {
  '#morePanel': { button: '#btnMore' },
  '#soundPanel': { button: '#btnSounds', onOpen: () => soundPanel?.render() },
  '#streamQualityPanel': { button: '#btnStreamQuality', onOpen: () => fillStreamQuality() },
  '#volumePanel': { button: '#btnVolume' },
  '#reactionPanel': { button: '#btnReact', onOpen: () => streamReactionPicker?.render() },
};

function togglePopover(panel: string, show = $(panel).hidden): void {
  for (const [id, { button, onOpen }] of Object.entries(POPOVERS)) {
    const open = id === panel && show;
    if (open && $(id).hidden) onOpen?.();
    $(id).hidden = !open;
    $(button).setAttribute('aria-expanded', String(open));
  }
}

function closePopovers(): void {
  togglePopover('', false);
}

/** Применяет выбранное в панели «Качество» тем же путём, что и диалог настроек: без остановки трансляции */
async function applyStreamQuality(): Promise<void> {
  const selects = [...document.querySelectorAll<HTMLSelectElement>('#streamQualityPanel select')];
  const [width = 0, height = 0] = $<HTMLSelectElement>('#qResolution').value.split('x').map(Number);
  const video: Config['video'] = {
    ...state.cfg.video,
    width,
    height,
    frameRate: Number($<HTMLSelectElement>('#qFps').value),
    bitrateKbps: Number($<HTMLSelectElement>('#qBitrate').value),
  };
  video.minBitrateKbps = Math.min(video.minBitrateKbps, video.bitrateKbps);
  selects.forEach((s) => (s.disabled = true));
  try {
    await saveSettings({ ...state.cfg, video }, { notice: `Трансляция: ${streamQualityLabel(video)} · до ${formatKbps(video.bitrateKbps)}` });
  } catch (err) {
    toast(`Не удалось применить: ${(err as Error).message}`, 'error');
  } finally {
    selects.forEach((s) => (s.disabled = false));
    fillStreamQuality(); // настройки могли поправиться при сохранении (пределы битрейта)
    render();
  }
}

/**
 * Открывает захват источника. Сначала — собственный (WGC + sharedTexture, до 120 FPS), при любой
 * ошибке — встроенный захват Chromium (getDisplayMedia, на Windows 11 24H2+ до ~60 FPS).
 */
async function openCapture(pick: SourcePick, { forceChromium = false } = {}): Promise<Capture> {
  const v = state.cfg.video;
  if (!forceChromium && v.captureEngine === 'auto' && state.nativeStatus?.available) {
    const native = new NativeCaptureTrack();
    try {
      const stream = await native.start(pick.source.id, { fps: v.frameRate, contentHint: v.contentHint });
      const capture: Capture = { stream, engine: 'native', native, width: native.width, height: native.height, scale: 1, lastArea: 0 };
      if (pick.audio) await addStreamAudio(capture, pick.source);
      return capture;
    } catch (err) {
      native.stop();
      // Свёрнутое окно не отдаст кадров и захвату Chromium — сразу понятная причина вместо его ошибки
      if (/свёрнуто/.test((err as Error).message)) throw err;
      toast(`Собственный захват не запустился (${(err as Error).message}). Использую захват Chromium — до ~60 FPS.`, 'warn', 9000);
    }
  }
  // Звук окна берём отдельно (только его приложение), системный — вместе с видео
  const windowAudio = pick.audio && pick.source.type === 'window';
  await window.duo.selectSource(pick.source, pick.audio && !windowAudio);
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: captureConstraints(v),
    audio: pick.audio && !windowAudio ? systemAudioConstraints() : false,
  });
  const s = stream.getVideoTracks()[0].getSettings();
  const capture: Capture = {
    stream,
    engine: 'chromium',
    width: s.width ?? 0,
    height: s.height ?? 0,
    scale: 1,
    lastArea: 0,
    audioSource: pick.audio && !windowAudio ? 'system' : null,
  };
  if (windowAudio) await addStreamAudio(capture, pick.source);
  return capture;
}

/**
 * Звук трансляции. Окно — звук только его приложения (с дочерними процессами), иначе зритель слышал бы
 * всё подряд: музыку, другие окна, уведомления. Экран — весь системный звук без звуков DuoStream.
 * Если звук приложения захватить не вышло (Windows старше 10 2004, нет процесса захвата) — системный.
 */
async function addStreamAudio(capture: Capture, source: DesktopSource): Promise<void> {
  if (source.type === 'window') {
    const app = new AppAudioTrack();
    try {
      capture.stream.addTrack(await app.start(source.id));
      Object.assign(capture, { appAudio: app, audioSource: 'app' });
      return;
    } catch (err) {
      app.stop();
      toast(`Звук окна отдельно не захватить (${(err as Error).message}) — передаю весь системный звук`, 'warn', 9000);
    }
  }
  await addSystemAudio(capture.stream, source);
  if (capture.stream.getAudioTracks().length) capture.audioSource = 'system';
}

/**
 * Системный звук (loopback). restrictOwnAudio — без звука самого DuoStream (Chromium берёт устройство
 * loopbackWithoutChrome): иначе в трансляцию попадает голос зрителя, который играет у стримера, и зритель
 * слышит сам себя. Обработка голоса (эхо-, шумоподавление, АРУ) звук игры только портит и сводит в моно.
 * Если исключать свой звук Chromium не умеет — оставляем эхоподавление: оно хотя бы вычитает голос
 * собеседника, пусть и не сразу (первые секунды трансляции голос пробивается).
 */
function systemAudioConstraints(): boolean | MediaTrackConstraints {
  // restrictOwnAudio — новое ограничение Chromium, в lib.dom.d.ts его ещё нет
  const supported = navigator.mediaDevices.getSupportedConstraints() as MediaTrackSupportedConstraints & { restrictOwnAudio?: boolean };
  if (!supported.restrictOwnAudio) return true;
  return { restrictOwnAudio: true, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 } as MediaTrackConstraints;
}

/** Системный звук при собственном захвате: getDisplayMedia ради loopback-аудио, видео сразу останавливаем. */
async function addSystemAudio(stream: MediaStream, source: DesktopSource): Promise<void> {
  try {
    await window.duo.selectSource(source, true);
    const loopback = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 1, width: { max: 320 }, height: { max: 180 } },
      audio: systemAudioConstraints(),
    });
    loopback.getVideoTracks().forEach((t) => t.stop());
    const track = loopback.getAudioTracks()[0];
    if (track) stream.addTrack(track);
    else toast('Системный звук недоступен', 'warn');
  } catch (err) {
    toast(`Системный звук недоступен: ${(err as Error).message}`, 'warn');
  }
}

/** Во сколько раз уменьшить кадр собственного захвата до выбранного разрешения (Chromium уменьшает сам). */
function captureScale(capture: Capture): number {
  const v = state.cfg.video;
  if (capture.engine !== 'native' || !v.width || !v.height || !capture.width) return 1;
  return Math.max(1, capture.width / v.width, capture.height / v.height);
}

function stopCapture(stream: MediaStream | null, capture: Capture | null): void {
  stream?.getTracks().forEach((t) => t.stop());
  capture?.native?.stop();
  capture?.appAudio?.stop();
  capture?.sendGain?.stop();
}

/** Запускает (или переключает) трансляцию выбранного источника. */
async function beginCapture(pick: SourcePick, options?: { forceChromium?: boolean }): Promise<boolean> {
  let capture: Capture;
  try {
    capture = await openCapture(pick, options);
  } catch (err) {
    toast(`Не удалось захватить «${pick.source.name}»: ${(err as Error).message}`, 'error');
    return false;
  }
  if (state.role !== 'streamer' || !state.signaling) {
    // Пока источник открывался, роли поменялись или связь закрыли — показывать его уже нельзя
    stopCapture(capture.stream, capture);
    return false;
  }
  const v = state.cfg.video;
  const stream = capture.stream;
  const audioTrack = stream.getAudioTracks()[0];
  const withAudio = !audioTrack
    ? ''
    : capture.audioSource === 'app'
      ? ' · со звуком только этого окна'
      : (audioTrack.getSettings() as MediaTrackSettings & { restrictOwnAudio?: boolean }).restrictOwnAudio
        ? ' · со звуком системы (без звука DuoStream)'
        : ' · со звуком системы';
  if (audioTrack) {
    // Звук трансляции — через регулятор громкости (ползунок «Стрим» у стримера)
    capture.sendGain = new SendGain(audioTrack);
    capture.sendGain.setVolume(sliderGain(Number($<HTMLInputElement>('#streamSendVolume').value) / 100));
    stream.removeTrack(audioTrack);
    stream.addTrack(capture.sendGain.track);
  }
  const track = stream.getVideoTracks()[0];
  // 'motion' — WebRTC кодирует как видео (держит FPS), а не как «презентацию» с низкой частотой кадров
  track.contentHint = v.contentHint;
  track.addEventListener('ended', () => {
    if (state.screen === stream) void stopStream('Источник захвата закрыт — трансляция остановлена');
  });
  capture.scale = captureScale(capture);
  capture.lastArea = (capture.width / capture.scale) * (capture.height / capture.scale);

  const previous = { stream: state.screen, capture: state.capture };
  Object.assign(state, { screen: stream, capture, sourceName: pick.source.name, lastPick: pick, lastEncoderRestart: 0, nativeStats: null });
  syncDebugFrames();
  if (previous.stream) eraseDrawing(null); // рисунок относился к прежней картинке
  // Где показывать рисунок зрителя. Положение окна знает только собственный захват
  window.duo.draw.setTarget(capture.engine === 'native' || pick.source.type === 'screen' ? pick.source.id : null);
  stopCapture(previous.stream, previous.capture);

  const width = Math.round(capture.width / capture.scale);
  const height = Math.round(capture.height / capture.scale);
  if (state.session?.wouldGrowFrame(width * height)) {
    // Кадр стал больше прежнего — новый энкодер, иначе Chromium уйдёт с NVENC на CPU
    await state.session.setScreen(stream, { scaleDownBy: capture.scale });
    await restartVideoEncoder('новый источник больше прежнего');
    sendStreamState();
  } else if (state.session) {
    await state.session.setScreen(stream, { scaleDownBy: capture.scale });
    sendStreamState();
  }
  if (state.screen !== stream) return false; // пока подставляли трек, трансляцию остановили или роли поменялись
  // Энкодер создаётся под первый кадр — запоминаем его размер сразу, не дожидаясь статистики
  state.session?.noteEncodedFrame(width, height);
  // Потолок «картинка замерла» относился к прежнему источнику
  rampTimers.forEach(clearTimeout);
  rampTimers = [];
  pictureStatic = false;
  void state.session?.setBitrateCap(null);

  const engine = capture.engine === 'native' ? 'собственный захват' : 'захват Chromium';
  toast(`Трансляция: ${pick.source.name} · ${width}×${height} · до ${v.frameRate} FPS · ${engine}${withAudio}`, 'ok');
  if (!previous.stream) uiCue('streamStart'); // смена источника во время трансляции — без сигнала
  if (capture.engine === 'native') watchNativeFrames(capture);
  render();
  return true;
}

/**
 * Пауза в плеере. Пока картинка стоит, кодировщик опускает квантизатор до минимума (доводит статичный кадр
 * до максимальной чёткости), а после паузы ещё 2–3 с кодирует движение с ним же: кадры огромные, битрейт выше
 * цели, WebRTC выбрасывает кадры — у зрителя пролаг. Поэтому на время паузы битрейт ограничивается, а после
 * неё поднимается ступенями: кодировщик сразу стартует с нормальным квантизатором (замерено: восстановление
 * за ~1 с вместо 3,5–4 с).
 */
const STATIC_CAP_KBPS = 6000;
const RESUME_RAMP: [number, number][] = [
  [300, 0.3],
  [800, 0.45],
  [1300, 0.7],
  [1800, 1],
];
let rampTimers: number[] = [];
let pictureStatic = false; // сейчас действует ограничение «картинка замерла»
let pictureResumedAt = 0; // когда картинка последний раз «ожила» (performance.now())

/**
 * @param active картинка меняется (true) или замерла (false)
 * @param by кто заметил: процесс захвата (нет новых кадров от Windows) или кодировщик (почти не отдаёт данных)
 */
function onCaptureActivity(active: boolean, by: 'capture' | 'encoder' = 'capture'): void {
  const session = state.session;
  if (!session || state.role !== 'streamer') return;
  if (active !== pictureStatic) return; // уже в этом состоянии (оба признака срабатывают по очереди)
  rampTimers.forEach(clearTimeout);
  rampTimers = [];
  // Отсчёт «кодировщик молчит» начинается заново: иначе после движения, замеченного процессом захвата,
  // кодировщик сразу же объявлял паузу по старому отсчёту — ограничение включалось и выключалось каждую секунду
  if (staticProbe) staticProbe.lowSince = null;
  const max = state.cfg.video.bitrateKbps;
  // При небольшом максимуме (8 Мбит/с) 6 Мбит/с почти не ограничивают — тогда половина максимума
  const cap = Math.min(STATIC_CAP_KBPS, Math.round(max / 2));
  const source = by === 'encoder' ? ' (по кодировщику)' : '';
  if (!active) {
    pictureStatic = true;
    console.log(`[encoder] картинка замерла${source} — битрейт до ${formatKbps(cap)}`);
    void session.setBitrateCap(cap);
    return;
  }
  pictureStatic = false;
  pictureResumedAt = performance.now();
  if (session.bitrateCapKbps === null) return;
  console.log(`[encoder] картинка снова меняется${source} — битрейт поднимается за 1,8 с`);
  for (const [ms, share] of RESUME_RAMP) {
    rampTimers.push(
      window.setTimeout(() => {
        if (state.session !== session) return;
        void session.setBitrateCap(share >= 1 ? null : Math.max(cap, Math.round(max * share)));
      }, ms),
    );
  }
}

/**
 * Пауза по кодировщику. Процесс захвата замечает паузу, только когда окно совсем перестало перерисовываться,
 * а плеер на паузе ещё секунды рисует панель, её исчезновение, курсор — ограничение запаздывало (замерено:
 * 6 с), и кодировщик успевал опустить квантизатор. Кодировщик же на неподвижной картинке почти сразу
 * перестаёт отдавать данные: меньше 4 % максимума дольше секунды — пауза; больше половины ограничения — движение.
 * Работает и для захвата Chromium, где событий от процесса захвата нет.
 */
const STATIC_CHECK_MS = 500;
const STATIC_AFTER_MS = 1000;
const RESUME_GRACE_MS = 3000; // после «ожила» битрейт поднимается ступенями — пока не судим, замерла ли снова
let staticProbe: { sender: RTCRtpSender; bytes: number; at: number; lowSince: number | null } | null = null;

async function checkEncoderActivity(): Promise<void> {
  const session = state.session;
  const sender = session?.videoT?.sender;
  if (!session || state.role !== 'streamer' || !state.screen || !sender?.track) {
    staticProbe = null;
    return;
  }
  let bytes = 0;
  (await sender.getStats()).forEach((s: { type: string; kind?: string; bytesSent?: number }) => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') bytes += s.bytesSent ?? 0;
  });
  const now = performance.now();
  const prev = staticProbe;
  staticProbe = { sender, bytes, at: now, lowSince: prev?.sender === sender ? prev.lowSince : null };
  if (!prev || prev.sender !== sender || now <= prev.at) return;
  const kbps = ((bytes - prev.bytes) * 8) / (now - prev.at);
  const max = state.cfg.video.bitrateKbps;
  if (!pictureStatic) {
    if (kbps >= Math.max(300, max * 0.04) || now - pictureResumedAt < RESUME_GRACE_MS) staticProbe.lowSince = null;
    else if (staticProbe.lowSince === null) staticProbe.lowSince = now;
    else if (now - staticProbe.lowSince >= STATIC_AFTER_MS) onCaptureActivity(false, 'encoder');
  } else if (kbps > Math.max(1000, (session.bitrateCapKbps ?? max) * 0.5)) {
    staticProbe.lowSince = null;
    onCaptureActivity(true, 'encoder');
  }
}

/** Если кадры собственного захвата не дошли до трека за 3 с — переходим на захват Chromium. */
function watchNativeFrames(capture: Capture): void {
  setTimeout(() => {
    if (state.capture === capture && capture.native?.frames === 0) void fallbackToChromium('кадры не поступают');
  }, 3000);
}

async function fallbackToChromium(reason: string): Promise<void> {
  const capture = state.capture;
  if (!state.lastPick || capture?.engine !== 'native') return;
  toast(`Собственный захват остановился (${reason}). Переключаюсь на захват Chromium…`, 'warn', 9000);
  if (!(await beginCapture(state.lastPick, { forceChromium: true }))) await stopStream();
}

/** События процесса собственного захвата (src/main/native-capture.ts). */
function onNativeEvent(e: NativeCaptureEvent): void {
  const capture = state.capture;
  const native = capture?.native;
  if (!capture || capture.engine !== 'native' || !native || native.session !== e.session) return;
  if (e.type === 'stats') {
    state.nativeStats = { ...e, write: native.takeWriteStats() };
  } else if (e.type === 'size') {
    // Окно изменило размер
    console.log(`[capture] размер кадра ${capture.width}×${capture.height} → ${e.width}×${e.height}`);
    Object.assign(capture, { width: e.width, height: e.height });
    capture.scale = captureScale(capture);
    void state.session?.setScale(capture.scale);
    // Chromium перенастраивает аппаратный энкодер под каждый новый размер, а при росте относительно
    // предыдущего (даже после уменьшения и до прежнего размера) уходит на CPU — замерено. Поэтому любой
    // рост — повод пересоздать энкодер (без переподключения, см. restartVideoEncoder)
    const area = (capture.width / capture.scale) * (capture.height / capture.scale);
    if (capture.lastArea && area > capture.lastArea) capture.grewSinceEncoderStart = true;
    capture.lastArea = area;
    scheduleGrowthCheck(capture);
  } else if (e.type === 'activity') {
    onCaptureActivity(e.active);
  } else if (e.type === 'closed') {
    void stopStream('Источник захвата закрыт — трансляция остановлена');
  } else if (e.type === 'error') {
    void fallbackToChromium(e.message);
  }
}

/**
 * Окно выросло больше, чем кадр, под который создан аппаратный энкодер, — Chromium в таком случае
 * уходит на CPU. Когда размер перестанет меняться, пересоздаём сессию (новый энкодер под новый размер).
 */
function scheduleGrowthCheck(capture: Capture): void {
  clearTimeout(state.growthTimer);
  state.growthTimer = setTimeout(() => {
    if (state.capture !== capture || !capture.grewSinceEncoderStart || !state.session) return;
    capture.grewSinceEncoderStart = false;
    restartVideoEncoder('окно выросло').catch((err: Error) => toast(`Ошибка WebRTC: ${err.message}`, 'error'));
  }, 800);
}

/**
 * Новый аппаратный энкодер под больший кадр. Сначала — без переподключения: видеопоток выключается
 * и включается, WebRTC создаёт энкодер заново, а соединение, звук и чат не трогаются. Если через 3 с
 * кодирование всё равно на CPU — пересоздаём всю WebRTC-сессию (зритель на секунду увидит переподключение).
 */
async function restartVideoEncoder(reason: string): Promise<void> {
  const session = state.session;
  const capture = state.capture;
  if (!session || !capture) return;
  state.lastEncoderRestart = Date.now();
  console.log(`[encoder] пересоздаю видеоэнкодер (${reason}) без переподключения`);
  await session.resetVideoEncoder();
  // Пока энкодер пересоздавался, трансляцию могли остановить или сменить источник
  if (state.session !== session || state.capture !== capture) return;
  const area = Math.round(capture.width / capture.scale) * Math.round(capture.height / capture.scale);
  session.maxFrameArea = area; // новый энкодер создан под текущий кадр
  capture.lastArea = area;
  await sleep(3000);
  if (state.session !== session || state.capture !== capture) return;
  const stats = await state.monitor?.sample().catch(() => null);
  const v = stats?.video;
  console.log(`[encoder] после пересоздания: ${v ? `${v.codec} ${v.impl} ${v.width}×${v.height}` : 'нет статистики'}`);
  if (v && v.hw === false) {
    console.log('[encoder] без переподключения не вышло — пересоздаю сессию');
    await startStreamerSession();
  }
}

async function stopStream(reason?: string): Promise<void> {
  const stream = state.screen;
  if (!stream) return;
  const capture = state.capture;
  Object.assign(state, { screen: null, capture: null, sourceName: '', nativeStats: null });
  state.recorder.attach(null);
  drawLayer?.erase(null);
  window.duo.draw.setTarget(null);
  stopCapture(stream, capture);
  uiCue('streamEnd');
  if (state.session) await state.session.setScreen(null);
  sendStreamState();
  if (reason) toast(reason, 'warn');
  render();
}

function sendStreamState(): void {
  if (!state.session || state.role !== 'streamer') return;
  const c = state.capture;
  void state.session.send({
    kind: 'stream-state',
    live: Boolean(state.screen),
    source: state.sourceName,
    width: c ? Math.round(c.width / c.scale) : undefined,
    height: c ? Math.round(c.height / c.scale) : undefined,
    frameRate: state.cfg.video.frameRate,
    engine: c?.engine,
    audio: Boolean(state.screen?.getAudioTracks().length),
  });
}

function captureSummary(): string {
  const c = state.capture;
  if (!c) return '—';
  // Звук окна: провалы — дыры в звуке (треск у зрителя), срезано — выброшено из-за завала доставки
  const a = c.appAudio?.stats;
  const appAudio = a ? ` · звук окна: провалов ${a.underruns}, срезано ${a.trimmedMs} мс, запас ${a.bufferedMs} мс` : '';
  // Звук трансляции: потери на захвате и после регулятора громкости — где растёт, там и треск
  const lost = c.sendGain?.lostMs();
  const sendAudio = lost ? ` · звук трансляции потерян: на захвате ${lost.capture} мс, на регуляторе ${lost.mixer} мс` : '';
  if (c.engine === 'chromium') return `Chromium (getDisplayMedia)${appAudio}${sendAudio}`;
  const s = state.nativeStats;
  // Где стоят кадры, если текстуры кончаются: доставка в окно (занят интерфейс) или запись в трек (энкодер)
  const ms = (avg: number, max: number) => `${avg.toFixed(1)} мс (макс ${max.toFixed(0)})`;
  const perf = s
    ? ` · ${s.fps.toFixed(0)} к/с, копирование ${s.copyMs.toFixed(2)} мс, пропущено ${s.dropped}, текстур в работе ${s.inFlight}` +
      `, доставка в окно ${ms(s.deliverMs ?? 0, s.deliverMaxMs ?? 0)}, запись в трек ${ms(s.write.avgMs, s.write.maxMs)}`
    : '';
  return `собственный (WGC)${perf}${appAudio}${sendAudio}`;
}

// ======================= кодеки =======================

async function ensureCodecProbe(force = false): Promise<void> {
  if (state.probe && !force) return;
  const v = state.cfg.video;
  state.probe = await probeVideoCodecs(v.codecs, v);
  state.codecOrder = orderCodecs(state.probe, v.preferHardware);
  if (!state.codecOrder.length) state.codecOrder = [...v.codecs];
  console.log('[codecs]', state.probe, '→', state.codecOrder.join(' → '));

  const first = state.probe.find((p) => p.name === state.codecOrder[0]);
  if (!v.codecs.length) return;
  if (v.preferHardware && state.codecOrder[0] !== v.codecs[0]) {
    toast(`${v.codecs[0]} не кодируется аппаратно на этом ПК — основной кодек ${state.codecOrder[0]}`, 'warn', 8000);
  } else if (first?.hardware === false) {
    toast(`Аппаратный энкодер для ${first.name} не найден — кодирование будет на CPU`, 'warn', 8000);
  }
}

/**
 * Страховка поверх MediaCapabilities: если по статистике кадры кодируются программно
 * (libaom/libvpx/OpenH264), переключаемся на следующий кодек из списка.
 */
function checkEncoder(stats: StatsSample): void {
  const v = stats.video;
  const session = state.session;
  if (!session || session.hwSearchDone || !v || v.direction !== 'out' || !v.fps || !state.cfg.video.preferHardware) return;
  if (v.hw !== false) {
    state.swStrikes = 0;
    return;
  }
  if (++state.swStrikes < SW_ENCODER_STRIKES) return;
  state.swStrikes = 0;

  // Кодек умеет аппаратно, но энкодер «отвалился» (рост кадра, сбой драйвера) — пересоздаём энкодер
  // (сначала без переподключения). Если это уже делали недавно и не помогло — переходим к следующему кодеку.
  const probe = state.probe?.find((p) => p.name === v.codec);
  if (probe?.hardware === true && Date.now() - state.lastEncoderRestart > ENCODER_RESTART_COOLDOWN_MS) {
    console.warn(`[encoder] ${v.codec}: кодирование ушло на CPU (${v.impl || 'программный энкодер'})`);
    restartVideoEncoder('энкодер ушёл на CPU').catch((err: Error) => toast(`Ошибка WebRTC: ${err.message}`, 'error'));
    return;
  }
  if (v.codec) session.triedCodecs.add(v.codec as CodecName);

  const next = session.codecOrder.find((c) => !session.triedCodecs.has(c));
  if (!next) {
    session.hwSearchDone = true;
    toast('Аппаратное кодирование недоступно ни для одного кодека — видео кодируется на CPU', 'warn', 10000);
    const original = state.cfg.video.codecs[0];
    if (v.codec !== original) void session.switchCodecs([original, ...session.codecOrder.filter((c) => c !== original)]);
    return;
  }
  toast(`${v.codec}: кодирование идёт на CPU (${v.impl || 'программный энкодер'}). Переключаюсь на ${next}…`, 'warn', 7000);
  session.switchCodecs([next, ...session.codecOrder.filter((c) => c !== next)]).catch((err: Error) => toast(err.message, 'error'));
}

// ======================= микрофон =======================

async function ensureMic(): Promise<void> {
  if (state.mic) return;
  const mic = new MicPipeline();
  mic.addEventListener('change', () => {
    if (mic.denoiseEngine === 'error' && !state.denoiseErrorShown) {
      state.denoiseErrorShown = true;
      toast(`Шумодав не загрузился: ${mic.denoiseError}. Голос идёт без шумоподавления.`, 'error', 10000);
    }
    if (mic.denoiseWarning && mic.denoiseWarning !== state.denoiseWarningShown) {
      state.denoiseWarningShown = mic.denoiseWarning;
      toast(mic.denoiseWarning, 'warn', 10000);
    }
    render();
  });
  try {
    await mic.start(state.cfg.audio);
    state.mic = mic;
    applyVoiceState(); // выключенный микрофон и режим рации переживают переподключение
    void refreshOutputs(); // после разрешения на микрофон у устройств появляются названия
  } catch (err) {
    mic.stop();
    toast(`Микрофон недоступен (${(err as Error).message}). Подключаюсь без голоса.`, 'warn', 8000);
  }
}

// ======================= микрофон, звук, рация =======================

/** Режим рации включён и клавиша назначена */
const pushToTalk = () => state.cfg.audio.pushToTalk && Boolean(state.cfg.hotkeys.pushToTalk);

/** Микрофон передаётся: не выключен, звук не выключен, а в режиме рации ещё и зажата клавиша */
function applyVoiceState(): void {
  const transmit = !state.micMuted && !state.deafened && (!pushToTalk() || state.pttHeld);
  state.mic?.setMuted(!transmit);
  state.playback.voice.setMuted(state.deafened);
  state.playback.system.setMuted(state.deafened);
  reactionSound?.setDeafened(state.deafened);
  sendPresence();
  render();
}

/** Звук события (подключение собеседника, начало и конец трансляции), если не выключен в настройках */
function uiCue(kind: Cue): void {
  if (state.cfg.audio.uiSounds) void playCue(kind, state.cfg.audio.outputDeviceId);
}

/** Пауза во входящих, после которой следующее снова звучит: поток сообщений или скриншотов — один сигнал */
const CHAT_CUE_QUIET_MS = 1500;
/** Пока поток не стихает — напоминание не чаще */
const CHAT_CUE_REPEAT_MS = 10_000;
let lastIncomingAt = -Infinity;
let lastChatCueAt = -Infinity;

/** Входящее в чате (сообщение, файл, картинка): короткий сигнал, если он включён в настройках */
function chatCue(): void {
  const now = performance.now();
  const quiet = now - lastIncomingAt >= CHAT_CUE_QUIET_MS;
  lastIncomingAt = now;
  const { chatSound, chatSoundVolume, outputDeviceId } = state.cfg.audio;
  if (!chatSound || chatSoundVolume <= 0) return;
  if (!quiet && now - lastChatCueAt < CHAT_CUE_REPEAT_MS) return;
  lastChatCueAt = now;
  void playCue('message', outputDeviceId, sliderGain(chatSoundVolume / 100));
}

/** Своё состояние для собеседника: 'on' | 'off' | 'ptt' | 'none' (нет микрофона) */
function micPresence(): MicPresence {
  if (!state.mic) return 'none';
  if (state.micMuted || state.deafened) return 'off';
  return pushToTalk() ? 'ptt' : 'on';
}

/** Зритель: какие кодеки декодируем аппаратно — стример выберет кодек, аппаратный с обеих сторон */
let hwDecodeProbe: Promise<CodecName[]> | null = null;

async function sendDecodeCaps(): Promise<void> {
  hwDecodeProbe ??= probeHardwareDecode();
  const hw = await hwDecodeProbe;
  if (state.signaling?.state !== 'open' || !state.peer || state.role === 'streamer') return;
  console.log(`[codecs] аппаратно декодирую: ${hw.length ? hw.join(', ') : 'ничего'}`);
  void state.signaling.sendSignal({ kind: 'decode-caps', hw });
}

/** Стример: порядок кодеков для сессии — свой (аппаратные для кодирования), с учётом декодирования у зрителя */
function sessionCodecOrder(): CodecName[] {
  return preferPeerDecodable(state.codecOrder, state.probe, state.peerHwDecode);
}

/** Стример: зритель сообщил, что декодирует аппаратно, — сменить кодек, если общий аппаратный другой */
function applyPeerCodecOrder(): void {
  const session = state.session;
  if (state.role !== 'streamer' || !session) return;
  const order = sessionCodecOrder();
  if (!order.length || order[0] === session.codecOrder[0]) return;
  console.log(`[codecs] ${session.codecOrder[0] ?? '?'} у зрителя декодируется не аппаратно — перехожу на ${order[0]} (${order.join(' → ')})`);
  session.triedCodecs.clear();
  session.hwSearchDone = false;
  session.switchCodecs(order).catch((err: Error) => toast(`Не удалось сменить кодек: ${err.message}`, 'error'));
}

/** Сообщаем собеседнику, выключен ли у нас микрофон и звук (сигнальным сообщением — сессия не нужна) */
function sendPresence(): void {
  if (state.signaling?.state !== 'open' || !state.peer) return;
  // roles — для смены ролей во время сеанса; прежние версии это поле не замечают
  const roles = { id: state.selfId, pair: state.rolePair, swaps: state.swaps };
  const presence = { mic: micPresence(), deafened: state.deafened, roles, draw: true, sounds: true };
  const key = JSON.stringify(presence);
  if (key === state.presenceSent) return;
  state.presenceSent = key;
  void state.signaling.sendSignal({ kind: 'presence', ...presence }).then((sent) => {
    if (!sent) state.presenceSent = null; // не ушло — повторим при следующем изменении или подключении
  });
}

/** Как в Discord: включение микрофона при выключенном звуке включает и звук */
function toggleMic(): void {
  if (state.deafened) Object.assign(state, { deafened: false, micMuted: false });
  else state.micMuted = !state.micMuted;
  applyVoiceState();
}

function toggleDeafen(): void {
  state.deafened = !state.deafened;
  applyVoiceState();
}

// ======================= оверлей поверх игры =======================

const OVERLAY_MESSAGE_MS = 8000;
const OVERLAY_REACTION_MS = 4000;

/** Микрофон и звук собеседника — строкой для оверлея */
function peerStateText(): string {
  const p = state.peerPresence;
  if (!p) return '';
  const parts: string[] = [];
  if (p.mic === 'off') parts.push('микрофон выключен');
  if (p.mic === 'none') parts.push('нет микрофона');
  if (p.mic === 'ptt') parts.push('рация');
  if (p.deafened) parts.push('не слышит');
  return parts.join(', ');
}

/** Говорит ли пользователь: микрофон передаёт (с учётом рации) и уровень выше порога */
function isMeSpeaking(level: number): boolean {
  const micOn = Boolean(state.mic) && !state.micMuted && !state.deafened;
  return micOn && (!pushToTalk() || state.pttHeld) && level > 0.35;
}

/** Слышен ли собеседник: при выключенном у нас звуке — нет */
const isPeerSpeaking = (voiceLevel: number) => !state.deafened && voiceLevel > 0 && 20 * Math.log10(voiceLevel) > -45;

/** Состояние для оверлея (src/main/overlay.ts) — 10 раз в секунду, пока подключены */
function publishOverlay(): void {
  const o = state.cfg.app.overlay;
  const active = o.enabled && Boolean(state.signaling);
  if (!active) {
    if (state.overlayActive) window.duo.overlay.update({ active: false });
    state.overlayActive = false;
    return;
  }
  state.overlayActive = true;
  const micOn = Boolean(state.mic) && !state.micMuted && !state.deafened;
  const ptt = micOn && pushToTalk();
  const mic = !state.mic
    ? 'нет микрофона'
    : state.deafened
      ? 'звук выключен'
      : state.micMuted
        ? 'микрофон выключен'
        : ptt
          ? state.pttHeld
            ? 'рация: в эфире'
            : 'рация'
          : 'микрофон включён';
  const voice = state.session?.remoteVoiceLevel() ?? 0;
  const v = state.stats?.video;
  const ping = state.stats?.rttMs != null ? ` · ${Math.round(state.stats.rttMs)} мс` : '';
  let stream = '';
  if (v) stream = `${v.direction === 'out' ? 'Стрим' : 'Смотрите'}: ${v.width}×${v.height} · ${Math.round(v.fps)} к/с · ${formatKbps(v.kbps)}${ping}`;
  else if (state.role === 'streamer' && state.screen) stream = 'Стрим запускается…';
  else if (state.peer) stream = `Голосовой чат${ping}`;
  else stream = state.seat === 'streamer' ? 'Ожидание зрителя' : 'Ожидание стримера';
  if (state.streamQuiet) stream += ' · звук приглушён';
  const last = state.lastChat;
  window.duo.overlay.update({
    active,
    corner: o.corner,
    mic,
    micOff: !micOn,
    meSpeaking: isMeSpeaking(state.mic?.level() ?? 0),
    peerName: state.peer ? peerDisplayName() : null,
    peerSpeaking: isPeerSpeaking(voice),
    peerState: peerStateText(),
    deafened: state.deafened,
    stream,
    message: last && Date.now() - last.at < OVERLAY_MESSAGE_MS ? `${last.from}: ${last.text}` : null,
    reaction: state.lastReaction && Date.now() - state.lastReaction.at < OVERLAY_REACTION_MS ? state.lastReaction.text : null,
  });
}

// ======================= рисование, стоп-кадр, окно в окне =======================

let drawLayer: DrawLayer | null = null;

/** Где на холсте лежит сам кадр: вокруг него могут быть чёрные поля */
function stageFrame() {
  const canvas = $<HTMLCanvasElement>('#drawLayer');
  const video = $<HTMLVideoElement>('#video');
  return containRect(canvas.clientWidth, canvas.clientHeight, video.videoWidth, video.videoHeight);
}



/** Стирает у обоих: линию или весь рисунок */
function eraseDrawing(id: number | null): void {
  drawLayer?.erase(id);
  window.duo.draw.erase(id);
  state.chat.sendDrawErase(id);
  render();
}

function undoDrawing(): void {
  const id = drawLayer?.lastOwn() ?? null;
  if (id !== null) eraseDrawing(id);
}

function setupDrawing(): void {
  const canvas = $<HTMLCanvasElement>('#drawLayer');
  const layer = (drawLayer = new DrawLayer(canvas, stageFrame));
  const toolbar = new DrawToolbar({ onUndo: undoDrawing, onClear: () => eraseDrawing(null), onClose: toggleDrawing });
  bindPen(canvas, stageFrame, () => toolbar.style, (segment) => {
    if (!state.drawing) return;
    layer.add(segment, 'me');
    state.chat.sendDraw(segment);
  });
  state.chat.on('draw', (segment) => {
    if (state.role !== 'streamer' || !state.screen) return;
    layer.add(segment, 'peer');
    if (state.cfg.app.drawing) window.duo.draw.show(segment);
    if (segment.style?.keep) render(); // в меню появится «Стереть рисунок»
  });
  state.chat.on('draw-erase', ({ id }) => {
    layer.erase(id);
    window.duo.draw.erase(id);
    render();
  });
}

/** Звуковая панель: играет у обоих, у каждого — со своей громкостью реакций */
function playPanelSound(key: string): void {
  if (!state.peerCanHear) {
    toast('У собеседника прежняя версия DuoStream — звук услышите только вы. Попросите обновить программу.', 'warn', 6000);
  }
  state.chat.sendSound(key);
}

function onPanelSound({ key, who }: { key: string; who: 'me' | 'peer' }): void {
  const sync = state.chat.reactions;
  const builtin = builtinSound(key);
  if (builtin) void reactionSound?.playReady(renderSound(builtin), who === 'peer');
  else sync.playSound(key, who === 'peer');
  const label = builtin ? `${builtin.emoji} ${builtin.name}` : `🎵 ${sync.label(key)}`;
  if (who === 'peer') state.lastReaction = { text: `${peerDisplayName()}: ${label}`, at: Date.now() };
  reactionLayer?.spawn(key, builtin?.emoji ?? '🎵');
}

function toggleDrawing(): void {
  if (!state.drawing && !state.peerCanDraw) {
    toast('У собеседника прежняя версия DuoStream — рисунок он не увидит. Попросите обновить программу.', 'warn', 8000);
    return;
  }
  state.drawing = !state.drawing;
  render();
}

/** Кадр потока: с видео на сцене, а если его там нет (предпросмотр выключен) — через временный элемент */
async function grabFrame(stream: MediaStream): Promise<OffscreenCanvas> {
  let video = $<HTMLVideoElement>('#video');
  const own = video.srcObject === stream && video.videoWidth > 0 && video.readyState >= 2;
  if (!own) {
    video = document.createElement('video');
    video.muted = true;
    video.srcObject = stream;
    video.play().catch(() => {});
    await Promise.race([new Promise((resolve) => video.requestVideoFrameCallback(resolve)), sleep(2000)]);
  }
  try {
    const { videoWidth: width, videoHeight: height } = video;
    if (!width) throw new Error('кадров сейчас нет');
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(video, 0, 0);
    drawLayer?.paint(ctx, { x: 0, y: 0, width, height }); // рисунок остаётся и на стоп-кадре
    return canvas;
  } finally {
    if (!own) video.srcObject = null;
  }
}

let snapshotBusy = false;

/** Текущий кадр трансляции — картинкой в чат. Возвращает, отправлен ли он */
async function sendSnapshot(): Promise<boolean> {
  const stream = state.role === 'streamer' ? state.screen : state.remote.live ? state.remoteVideo : null;
  if (!stream || !state.peer || snapshotBusy) return false;
  snapshotBusy = true;
  try {
    const canvas = await grabFrame(stream);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    const now = new Date();
    const stamp = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ').replaceAll(':', '-');
    state.chat.sendFiles([new File([blob], `Стоп-кадр ${stamp}.jpg`, { type: 'image/jpeg' })]);
    toast('Стоп-кадр отправлен в чат', 'ok', 2000);
    return true;
  } catch (err) {
    toast(`Стоп-кадр не получился: ${(err as Error).message}`, 'warn');
    return false;
  } finally {
    snapshotBusy = false;
  }
}

/** Зритель: трансляция в маленьком окошке поверх остальных окон */
async function togglePip(): Promise<void> {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await $<HTMLVideoElement>('#video').requestPictureInPicture();
  } catch (err) {
    toast(`Окно в окне не открылось: ${(err as Error).message}`, 'warn');
  }
}

/** Кнопки рисования, стоп-кадра и окна в окне — пока есть что показывать */
function renderStageTools(watching: boolean, streaming: boolean): void {
  if (!watching) state.drawing = false;
  $('#btnDraw').hidden = !watching;
  $('#btnDraw').setAttribute('aria-pressed', String(state.drawing));
  $('#drawLayer').classList.toggle('active', state.drawing);
  $('#drawToolbar').hidden = !state.drawing;
  $('#btnEraseDrawing').hidden = !(state.role === 'streamer' && drawLayer?.kept);
  const canPlay = Boolean(state.signaling && state.peer);
  $('#btnSounds').hidden = !canPlay;
  $<HTMLButtonElement>('#btnSounds').disabled = !state.chat.connected;
  if (!canPlay && !$('#soundPanel').hidden) togglePopover('#soundPanel', false);
  $('#btnSnapshot').hidden = !streaming;
  $<HTMLButtonElement>('#btnSnapshot').disabled = !state.chat.connected;
  $('#btnPip').hidden = !watching;
  $('#btnPip').setAttribute('aria-pressed', String(Boolean(document.pictureInPictureElement)));
  if (!watching && document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  $('#btnQuietStream').hidden = state.role === 'streamer';
  $('#btnQuietStream').setAttribute('aria-pressed', String(state.streamQuiet));
  $('#btnVolume').classList.toggle('quiet', state.streamQuiet);
}

// ======================= обновления =======================

function onUpdateState(update: UpdateState): void {
  if (state.updateShown === update.version) return;
  if (update.status === 'ready') {
    state.updateShown = update.version ?? null;
    toast(`Скачано обновление ${update.version}. Установится, когда вы закроете DuoStream.`, 'ok', 0, {
      label: 'Перезапустить сейчас',
      onClick: () => void window.duo.update.install(),
    });
  } else if (update.status === 'available') {
    state.updateShown = update.version ?? null;
    toast(`Вышла версия ${update.version} (у вас ${update.current}). Portable-версия сама не обновляется.`, 'info', 0, {
      label: 'Скачать',
      onClick: () => void window.duo.update.install(),
    });
  }
}

function describeUpdate(u: UpdateState): string {
  const labels: Record<UpdateStatus, string> = {
    dev: 'не проверяются при запуске из исходников',
    off: 'проверка выключена в настройках',
    idle: 'ещё не проверялись',
    checking: 'проверка…',
    latest: 'установлена последняя',
    downloading: `скачивается ${u.version}: ${u.percent ?? 0}%`,
    ready: `${u.version} скачана, установится при выходе`,
    available: `вышла ${u.version} — ${u.url}`,
    error: `ошибка проверки: ${u.error}`,
  };
  const status = labels[u.status];
  return `версия ${u.current}${u.portable ? ' (portable)' : ''} · ${status ?? u.status}`;
}

function onHotkey({ action, phase }: { action: HotkeyAction; phase: HotkeyPhase }): void {
  const cue = (kind: Cue) => void playCue(kind, state.cfg.audio.outputDeviceId);
  if (action === 'pushToTalk') {
    clearTimeout(state.pttTimer);
    if (phase === 'down') {
      state.pttHeld = true;
      applyVoiceState();
    } else {
      state.pttTimer = setTimeout(() => {
        state.pttHeld = false;
        applyVoiceState();
      }, state.cfg.audio.pushToTalkReleaseMs);
    }
    return;
  }
  if (phase !== 'down') return;
  if (action === 'toggleMute') {
    toggleMic();
    cue(state.micMuted ? 'off' : 'on');
  } else if (action === 'toggleDeafen') {
    toggleDeafen();
    cue(state.deafened ? 'deafen' : 'undeafen');
  } else if (action === 'toggleDenoise' && state.mic) {
    void toggleDenoise().then(() => cue(state.mic?.denoiseWanted ? 'on' : 'off'));
  } else if (action === 'snapshot') {
    void sendSnapshot().then((sent) => sent && cue('on'));
  } else if (action === 'quietStream') {
    if (state.role !== 'viewer' || !state.remote.live) return;
    setStreamQuiet(!state.streamQuiet);
    cue(state.streamQuiet ? 'off' : 'on');
  } else if (action === 'markGlitch') {
    void markGlitch(true);
  } else if (action === 'toggleStream' && state.role === 'streamer' && state.signaling) {
    if (state.screen) {
      void stopStream();
      cue('off');
    } else {
      // Источник выбирается в окне — показываем его поверх игры
      void window.duo.focusWindow().then(startStream);
    }
  }
}

async function toggleDenoise(): Promise<void> {
  if (!state.mic) return;
  const on = !state.mic.denoiseWanted;
  state.mic.setDenoise(on);
  state.cfg = await window.duo.saveConfig({ ...state.cfg, audio: { ...state.cfg.audio, noiseSuppression: on } });
}

function denoiseSummary(): string {
  const mic = state.mic;
  if (!mic) return '—';
  const s = mic.denoiseState;
  if (s === 'off') return 'выключен';
  if (s === 'loading') return 'загрузка модели…';
  if (s === 'error') return `ошибка: ${mic.denoiseError}`;
  const p = mic.perf;
  const frameMs = (mic.frame / 48000) * 1000;
  const gate =
    mic.model === 'dfn3' && state.cfg.audio.voiceGate
      ? `, порог (${mic.vad ? 'Silero VAD' : 'по SNR'}) открыт ${Math.round(p.gateOpen * 100)}% времени`
      : '';
  const laugh = p.laugh > 0 ? `, смех ${Math.round(p.laugh * 100)}%` : '';
  return (
    `${mic.model ? DENOISE_MODELS[mic.model] : '?'} · ${p.avgMs.toFixed(2)} мс на кадр ${frameMs} мс ` +
    `(макс ${p.maxMs.toFixed(1)}), пропусков ${p.underruns + p.dropped}${gate}${laugh}`
  );
}

/** Шкала индикатора: −60…0 дБ → 0…1, как у индикатора микрофона */
const meterScale = (db: number) => Math.min(1, Math.max(0, (db + 60) / 60));

function meterLoop(): void {
  const level = state.mic?.level() ?? 0;
  $('#micLevel').style.transform = `scaleX(${level.toFixed(3)})`;
  const voice = state.session?.remoteVoiceLevel() ?? 0;
  const voiceDb = voice > 0 ? 20 * Math.log10(voice) : -Infinity;
  state.voicePeakDb = Math.max(state.voicePeakDb, voiceDb);
  $('#voiceLevel').style.transform = `scaleX(${meterScale(voiceDb).toFixed(3)})`;
  const now = performance.now();
  speakingGates.me.update(isMeSpeaking(level), now);
  speakingGates.peer.update(isPeerSpeaking(voice), now);
  requestAnimationFrame(meterLoop);
}

/** Куда выводится голос собеседника — по названию устройства, а не по deviceId */
function outputLabel(): string {
  const id = state.cfg.audio.outputDeviceId;
  return state.outputs.get(id) ?? (id === 'default' ? 'устройство по умолчанию' : 'выбранное устройство (сейчас не найдено)');
}

async function refreshOutputs(): Promise<void> {
  const devices = await navigator.mediaDevices.enumerateDevices().catch((): MediaDeviceInfo[] => []);
  state.outputs = new Map(devices.filter((d) => d.kind === 'audiooutput' && d.label).map((d) => [d.deviceId, d.label]));
}

function voiceSummary(): string {
  const db = state.voiceDb;
  const level = db > -55 ? `есть звук (${Math.round(db)} дБ)` : 'тишина: собеседник молчит или выключил микрофон';
  return `${level} → ${outputLabel()}`;
}

// ======================= статистика =======================

async function tickStats(): Promise<void> {
  state.voiceDb = state.voicePeakDb;
  state.voicePeakDb = -Infinity;
  const monitor = state.monitor;
  if (!monitor || state.session?.pc.connectionState !== 'connected') {
    renderQuality(null);
    return;
  }
  const stats = await monitor.sample();
  if (monitor !== state.monitor) return;
  state.stats = stats;
  renderQuality(stats);
  logStatsIfNeeded(stats);
  if (state.role === 'streamer') {
    if (stats.video?.direction === 'out') state.session?.noteEncodedFrame(stats.video.width, stats.video.height);
    checkEncoder(stats);
    checkBitrateFloor(stats);
    checkFalseCpuLimit(stats);
  }
}

/**
 * «Ограничение качества: процессор/энкодер» при аппаратном кодировщике. WebRTC меряет время кодирования
 * кадра и при занятой видеокарте (фильм в плеере, захват 60 FPS) решает, что кодировщик не успевает, —
 * и с «держать FPS» урезает разрешение вплоть до 360p. Возврат размера сбрасывает NVENC на процессор,
 * и начинается круг. Для аппаратного кодировщика такая оценка почти всегда ложная: на этот сеанс —
 * «держать разрешение» (при нехватке снижается FPS, размер кадра не меняется).
 */
const FALSE_CPU_SAMPLES = 5;
let cpuLimitStrikes = 0;

function checkFalseCpuLimit(stats: StatsSample): void {
  const session = state.session;
  const v = stats.video;
  if (!session || session.degradationOverride || state.cfg.video.degradationPreference === 'maintain-resolution' || v?.direction !== 'out') return;
  cpuLimitStrikes = v.hw === true && v.limitation === 'cpu' ? cpuLimitStrikes + 1 : 0;
  if (cpuLimitStrikes < FALSE_CPU_SAMPLES) return;
  cpuLimitStrikes = 0;
  session.degradationOverride = 'maintain-resolution';
  console.warn(`[encoder] WebRTC урезает разрешение (${v.width}×${v.height}) из-за «процессор/энкодер» при аппаратном кодировщике — на этот сеанс «держать разрешение»`);
  void session.updateConfig(state.cfg);
}

/**
 * Канал не тянет минимальный битрейт из настроек: оценка полосы упёрлась в минимум, а потери держатся.
 * Ниже минимума WebRTC не опускается и продолжает забивать канал — вместе с видео тонут голос и звук
 * трансляции (у зрителя треск). Нижняя граница снимается до конца сеанса, стример получает подсказку.
 */
const FLOOR_RELIEF_KBPS = 1500;
let floorStrikes = 0;

function checkBitrateFloor(stats: StatsSample): void {
  const session = state.session;
  const min = state.cfg.video.minBitrateKbps;
  if (!session || session.minBitrateFloorKbps !== null || min <= FLOOR_RELIEF_KBPS || stats.video?.direction !== 'out') return;
  const atFloor = stats.availableOutKbps !== null && stats.availableOutKbps <= min * 1.1;
  floorStrikes = atFloor && (stats.lossPct ?? 0) >= 3 ? floorStrikes + 1 : Math.max(0, floorStrikes - 1);
  if (floorStrikes < 3) return;
  floorStrikes = 0;
  session.minBitrateFloorKbps = FLOOR_RELIEF_KBPS;
  console.warn(`[network] канал не тянет минимальный битрейт ${formatKbps(min)} (потери ${(stats.lossPct ?? 0).toFixed(1)} %) — нижняя граница снята до конца сеанса`);
  toast(
    `Канал не тянет минимальный битрейт ${formatKbps(min)}: пакеты теряются, у зрителя рвутся звук и видео. ` +
      'Нижняя граница снята до конца сеанса; поставьте минимальный битрейт ниже в настройках (например, 3000).',
    'warn',
    15000,
  );
  void session.negotiate(); // x-google-min-bitrate меняется только через SDP
}

/**
 * Сводка окна качества в журнал: раз в минуту, а сразу — когда изменилось то, что важно для разбора:
 * кодек или (де)кодер, разрешение, путь соединения, новые фризы, потери выше 2 %, просадка FPS на треть,
 * треск в звуке (приёмник досочиняет больше 2 % звука).
 */
function logStatsIfNeeded(stats: StatsSample): void {
  const v = stats.video;
  const mark: StatsMark = {
    video: v ? `${v.codec} ${v.impl} ${v.hw} ${v.width}x${v.height}` : '',
    path: formatPath(stats.path),
    freezes: v?.direction === 'in' ? v.freezes : 0,
    lossy: (v?.lossPct ?? 0) > 2,
    crackle: (stats.audio?.concealedPct ?? 0) > 2,
    fps: v?.fps ?? 0,
  };
  const last = state.statsLogged;
  const changed =
    !last ||
    last.video !== mark.video ||
    last.path !== mark.path ||
    mark.freezes > last.freezes ||
    (mark.lossy && !last.lossy) ||
    (mark.crackle && !last.crackle) ||
    mark.fps < last.fps * 0.67;
  if (!changed && Date.now() - state.statsLoggedAt < STATS_LOG_MS) return;
  state.statsLogged = mark;
  state.statsLoggedAt = Date.now();
  const counters = v ? ` | NACK ${v.direction === 'out' ? v.nack : '—'}, PLI ${v.direction === 'out' ? v.pli : '—'}` : '';
  console.log(`[stats] ${describeStats(stats, hudExtras()).map(([k, val]) => `${k}: ${val}`).join(' | ')}${counters}`);
}

/** Дополнительные строки окна качества (и сводки в журнале) */
function hudExtras(): Record<string, string> {
  const extra: Record<string, string> = { 'Голос собеседника': voiceSummary() };
  if (state.mic) extra['Шумодав'] = denoiseSummary();
  if (state.capture) extra['Захват'] = captureSummary();
  if (state.glitches) extra['Кадры-выбросы'] = glitchSummary();
  return extra;
}

function renderQuality(stats: StatsSample | null): void {
  const button = $('#btnQuality');
  if (!stats) {
    button.dataset.quality = 'unknown';
    $('#qualityText').textContent = state.session ? 'Соединение…' : 'Нет соединения';
  } else {
    button.dataset.quality = stats.quality;
    const out = state.role === 'streamer';
    const kbps = stats.video?.kbps ?? (out ? stats.audio.outKbps : stats.audio.inKbps);
    const ping = stats.rttMs != null ? `${Math.round(stats.rttMs)} мс` : '— мс';
    const loss = stats.lossPct != null ? `${stats.lossPct.toFixed(1)}%` : '0.0%';
    // В панели — только пинг и заметные потери; остальное — в подсказке и в подробной статистике
    const lossy = (stats.lossPct ?? 0) >= 1;
    $('#qualityText').textContent = lossy ? `${ping} · потери ${loss}` : ping;
    button.title = `${out ? 'Отдача' : 'Приём'} ${formatKbps(kbps)} · пинг ${ping} · потери ${loss}. Щелчок — подробная статистика`;
  }
  if (state.hudOpen) {
    const extra = hudExtras();
    if (stats) {
      renderList($('#hudList'), describeStats(stats, extra));
    } else if (state.session) {
      // P2P ещё не установлено — показываем, на каком шаге застряли
      const session = state.session;
      describeIce(session)
        .then((rows) => {
          if (state.hudOpen && state.session === session && !state.stats) {
            renderList($('#hudList'), [['P2P', 'ещё не установлено'], ...rows]);
          }
        })
        .catch(() => {});
    } else {
      renderList($('#hudList'), [['', state.peer ? 'P2P-сессия ещё не создана' : 'Нет активного P2P-соединения']]);
    }
  }
}

// ======================= настройки и диагностика =======================

/** Что поменялось при сохранении — в журнал (по нему видно, что человек менял и что сохранилось). Пароли — нет */
function logConfigChanges(prev: Config, next: Config): void {
  const SECRET = /password|credential/i;
  const changes: string[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        walk((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], path ? `${path}.${key}` : key);
      }
    } else if (JSON.stringify(a) !== JSON.stringify(b)) {
      changes.push(SECRET.test(path) ? `${path} изменён` : `${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
    }
  };
  walk(prev, next, '');
  console.log(`[settings] ${changes.length ? changes.join('; ') : 'без изменений'}`);
}

async function saveSettings(next: Config, { notice = 'Настройки сохранены' } = {}): Promise<void> {
  const prev = state.cfg;
  state.cfg = await window.duo.saveConfig(next);
  const cfg = state.cfg;
  logConfigChanges(prev, cfg);
  if (prev.app.debugFrames !== cfg.app.debugFrames) syncDebugFrames();

  if (state.mic) await state.mic.reconfigure(cfg.audio).catch((err: Error) => toast(`Микрофон: ${err.message}`, 'error'));
  // Список разрешённых IP встроенный сервер принимает на лету, без переподключения
  if (state.hostedServer?.own && prev.signaling.allowedIps.join() !== cfg.signaling.allowedIps.join()) {
    const result = await window.duo.server.start(state.hostedServer.port, cfg.signaling.password, cfg.signaling.allowedIps);
    if (!result.ok) toast(`Список IP не применён: ${result.error}`, 'error', 8000);
  }
  if (prev.audio.outputDeviceId !== cfg.audio.outputDeviceId) {
    await applySink(state.playback.voice);
    await applySink(state.playback.system); // звук реакций идёт через контекст голоса — устройство меняется вместе с ним
  }
  applyReactionAudio();

  const pv = prev.video;
  const cv = cfg.video;
  const captureChanged = pv.width !== cv.width || pv.height !== cv.height || pv.frameRate !== cv.frameRate;
  const track = state.screen?.getVideoTracks()[0];
  const capture = state.capture;
  if (track && state.lastPick && pv.captureEngine !== cv.captureEngine) {
    // Сменился способ захвата — открываем источник заново
    await beginCapture(state.lastPick);
  } else if (track && capture) {
    track.contentHint = cv.contentHint;
    if (captureChanged) {
      if (capture.engine === 'native') {
        // Собственный захват не перезапускаем: частота — командой процессу захвата, разрешение — масштабом
        // кодирования. Перезапуск ломал трансляцию, если окно в этот момент было свёрнуто (кадров нет)
        if (pv.frameRate !== cv.frameRate) await capture.native?.setFps(cv.frameRate);
      } else {
        await track.applyConstraints(captureConstraints(cv)).catch((err: Error) => toast(`Параметры захвата: ${err.message}`, 'warn'));
        const s = track.getSettings();
        Object.assign(capture, { width: s.width ?? 0, height: s.height ?? 0 });
      }
      capture.scale = captureScale(capture);
      await state.session?.setScale(capture.scale);
      const area = (capture.width / capture.scale) * (capture.height / capture.scale);
      capture.lastArea = area;
      if (state.session?.wouldGrowFrame(area)) await restartVideoEncoder('изменены параметры трансляции');
      sendStreamState();
    }
  }

  const codecsChanged = pv.codecs.join() !== cv.codecs.join() || pv.preferHardware !== cv.preferHardware;
  const bitrateChanged = pv.bitrateKbps !== cv.bitrateKbps || pv.minBitrateKbps !== cv.minBitrateKbps;
  if (codecsChanged || captureChanged) {
    if (state.role === 'streamer' && state.signaling) await ensureCodecProbe(true);
    else state.probe = null; // проверится заново, когда начнём показывать (смена ролей, подключение стримером)
  }

  const session = state.session;
  if (session) {
    await session.updateConfig(cfg); // maxBitrate / maxFramerate применяются сразу
    if (state.role === 'streamer' && codecsChanged) {
      session.triedCodecs.clear();
      session.hwSearchDone = false;
      await session.switchCodecs(sessionCodecOrder());
    } else if (state.role === 'streamer' && bitrateChanged) {
      await session.negotiate(); // x-google-min/start-bitrate меняются только через SDP
    }
    if (JSON.stringify(prev.network) !== JSON.stringify(cfg.network)) {
      toast('Сетевые настройки применятся при следующем подключении', 'info');
    }
  }
  toast(notice, 'ok', 2500);
  applyVoiceState(); // режим рации мог включиться или выключиться
}

async function collectDiagnostics(): Promise<Row[]> {
  const info = await window.duo.getAppInfo();
  const rows: Row[] = [['Версии', `DuoStream ${info.versions.app} · Electron ${info.versions.electron} · Chromium ${info.versions.chrome}`]];
  const devices = info.gpu.devices;
  for (const g of devices) rows.push([g.active ? 'GPU (используется)' : 'GPU', `${g.vendor} ${g.description || g.deviceId}`]);
  if (info.gpu.renderer) rows.push(['Рендерер', info.gpu.renderer]);
  if (info.elevated) rows.push(['Внимание', 'Запущено от имени администратора: перетаскивание файлов из Проводника не работает']);
  const active = devices.find((g) => g.active);
  if (active && active.vendor !== 'NVIDIA' && devices.some((g) => g.vendor === 'NVIDIA')) {
    rows.push([
      'Внимание',
      'Приложение работает не на видеокарте NVIDIA. Параметры Windows → Система → Дисплей → Графика → DuoStream (или electron.exe) → «Высокая производительность».',
    ]);
  }
  rows.push([
    'Аппаратное видео',
    `кодирование: ${info.gpuFeatures.video_encode ?? '?'}, декодирование: ${info.gpuFeatures.video_decode ?? '?'}`,
  ]);
  for (const p of await probeVideoCodecs(['AV1', 'H264', 'VP9'], state.cfg.video)) {
    const verdict = !p.supported
      ? 'не поддерживается'
      : p.hardware === true
        ? 'аппаратный энкодер'
        : p.hardware === false
          ? 'только программно (CPU)'
          : 'поддерживается';
    rows.push([`Кодек ${p.name}`, verdict]);
  }
  if (state.codecOrder.length) rows.push(['Порядок кодеков', state.codecOrder.join(' → ')]);
  const native = info.nativeCapture;
  rows.push(['Собственный захват (до 120 FPS)', native.available ? 'доступен' : `недоступен: ${native.reason}`]);
  rows.push([
    'Способ захвата',
    state.capture
      ? captureSummary()
      : state.cfg.video.captureEngine === 'auto' && native.available
        ? 'собственный, при сбое — Chromium'
        : 'Chromium',
  ]);
  const range = info.udpPortRange;
  rows.push(['UDP-порты WebRTC', range?.min ? `${range.min}–${range.max}` : 'без ограничений']);
  rows.push(['Глобальные клавиши', info.hotkeys.available ? 'работают' : `недоступны: ${info.hotkeys.error}`]);
  rows.push(['Обновления', describeUpdate(info.update)]);
  if (state.mic) rows.push(['Микрофон', state.mic.deviceLabel || '—'], ['Шумодав', denoiseSummary()]);
  await refreshOutputs();
  rows.push(['Вывод звука', outputLabel()]);
  if (state.session) rows.push(['Голос собеседника', voiceSummary()]);
  if (state.stats) rows.push(...describeStats(state.stats));
  if (info.profile) rows.push(['Профиль', info.profile]);
  return rows;
}

// ======================= отрисовка =======================

function render(): void {
  const signaling = state.signaling;
  const connected = Boolean(signaling);
  const streamer = state.role === 'streamer';
  const pcState = state.session?.pc.connectionState ?? null;

  let tone = 'idle';
  let text = 'Не подключено';
  if (signaling) {
    if (signaling.state === 'reconnecting') [tone, text] = ['busy', state.sigInfo || 'Переподключение…'];
    else if (signaling.state !== 'open') [tone, text] = ['busy', 'Подключение к серверу…'];
    else if (!state.peer) [tone, text] = ['busy', state.seat === 'streamer' ? 'Ожидание зрителя' : 'Ожидание стримера'];
    else if (pcState === 'connected') [tone, text] = ['ok', 'P2P-соединение установлено'];
    else if (pcState === 'failed') [tone, text] = ['error', 'P2P-соединение не удалось'];
    else [tone, text] = ['busy', 'Установка P2P-соединения…'];
  }
  $('#status').dataset.tone = tone;
  $('#statusText').textContent = text;
  $('#status').title = text;
  const presence = state.peer ? state.peerPresence : null;
  const ptt = presence?.mic === 'ptt' ? ' · рация' : '';
  $('#peerChip').hidden = !state.peer;
  $('#peerName').textContent = state.peer ? `${ROLE_NAME[OTHER_ROLE[state.role]]}: ${peerDisplayName()}${ptt}` : '';
  $('#peerMicOff').hidden = !presence || !['off', 'none'].includes(presence.mic);
  $('#peerMicOff').title = presence?.mic === 'none' ? 'У собеседника нет микрофона' : 'У собеседника выключен микрофон';
  $('#peerDeafened').hidden = !presence?.deafened;
  renderCallTimer();

  // Сцена
  let message: { title: string; sub: string; spinner?: boolean } | null = null;
  let videoStream: MediaStream | null = null;
  if (signaling && signaling.state !== 'open') {
    // Сначала — связь с сигнальным сервером: без неё про собеседника ничего не известно
    message =
      signaling.state === 'reconnecting'
        ? {
            title: 'Нет связи с сигнальным сервером',
            sub:
              `${signaling.url} не отвечает. Проверьте: сервер запущен; адрес верный (из другой сети — белый IP, ` +
              'а не 192.168.x.x); на роутере проброшен TCP-порт; брандмауэр Windows на ПК стримера пропускает порт.',
            spinner: true,
          }
        : { title: 'Подключение к серверу…', sub: signaling.url, spinner: true };
  } else if (connected && streamer) {
    if (state.screen && state.cfg.video.showPreview) videoStream = state.screen;
    else if (state.screen) message = { title: 'Идёт трансляция', sub: `${state.sourceName}. Предпросмотр выключен в настройках.` };
    else
      message = {
        title: 'Трансляция не запущена',
        sub: state.peer
          ? 'Нажмите «Начать стрим» и выберите экран или окно.'
          : 'Можно начать заранее — зритель увидит трансляцию сразу после подключения.',
      };
  } else if (connected) {
    if (!state.peer) message = { title: 'Ожидание собеседника', sub: 'Он ещё не подключился к серверу.', spinner: true };
    else if (pcState !== 'connected')
      message = {
        title: 'Установка P2P-соединения…',
        sub: 'Обмен ICE-кандидатами со стримером. Если затянулось — подробности по кнопке «Соединение…» справа внизу.',
        spinner: true,
      };
    else if (!state.remote.live) message = { title: `${peerDisplayName()} ещё не начал трансляцию`, sub: 'Голосовой чат уже работает.' };
    else if (state.remoteVideo) videoStream = state.remoteVideo;
  }
  const video = $<HTMLVideoElement>('#video');
  if (video.srcObject !== videoStream) video.srcObject = videoStream;
  video.hidden = !videoStream;
  $('#previewBadge').hidden = !(streamer && videoStream);

  $('#connectCard').hidden = connected;
  $('#stageMessage').hidden = !message;
  $('#overlay').classList.toggle('dim', Boolean(message) || !connected);
  $('#overlay').hidden = connected && !message;
  if (message) {
    $('#stageTitle').textContent = message.title;
    $('#stageSub').textContent = message.sub;
    $('#stageSpinner').hidden = !message.spinner;
  }
  // Пока зритель не подключился — показываем стримеру адрес, который нужно ему передать
  const share = Boolean(message) && state.seat === 'streamer' && Boolean(state.share) && !state.peer;
  $('#shareBox').hidden = !share;
  if (share) $('#shareAddress').textContent = state.share!.address;
  $('#shareNote').textContent = share ? upnpNote() : '';
  // Аватарки на сцене — собеседник на связи, а видео нет
  const stageAvatars = Boolean(message) && Boolean(state.peer) && pcState === 'connected';
  $('#stageAvatars').hidden = !stageAvatars;
  if (stageAvatars) $('#stagePeerName').textContent = peerDisplayName();
  renderAvatars();

  // Кнопки
  const streamBtn = $('#btnStream');
  streamBtn.hidden = !(connected && streamer);
  streamBtn.classList.toggle('primary', !state.screen);
  streamBtn.classList.toggle('danger', Boolean(state.screen));
  setIcon(streamBtn.querySelector<HTMLElement>('i')!, state.screen ? 'stop' : 'screen');
  streamBtn.querySelector('span')!.textContent = state.screen ? 'Остановить стрим' : 'Начать стрим';
  const streaming = streamer ? Boolean(state.screen) : state.remote.live;
  // Смена ролей: собеседник есть и уже сообщил, умеет ли он меняться
  const swapBtn = $<HTMLButtonElement>('#btnSwapRoles');
  swapBtn.hidden = !(connected && state.peer);
  swapBtn.disabled = signaling?.state !== 'open' || state.peerCanSwap === null;
  swapBtn.querySelector('span')!.textContent = state.swapOut ? 'Ждём ответа — отменить' : streamer ? 'Передать показ' : 'Показать свой экран';
  swapBtn.title = state.swapOut
    ? 'Собеседник ещё не ответил. Щелчок — отменить просьбу'
    : streamer
      ? 'Собеседник показывает, вы смотрите. Экран он выберет сам; разговор и чат не прерываются'
      : 'Вы показываете, собеседник смотрит. Сначала выберите экран или окно; разговор и чат не прерываются';
  // Во время трансляции кнопка нужна редко — уходит в меню «…»; без неё это главное действие зрителя
  const swapHome = streaming ? $('#morePanel') : $('.group.center');
  if (swapBtn.parentElement !== swapHome) swapHome.prepend(swapBtn);
  // Смена источника и качества — только во время трансляции
  const live = connected && streamer && Boolean(state.screen);
  $('#btnSwitchSource').hidden = !live;
  $('#btnStreamQuality').hidden = !live;
  $('#streamQualityText').textContent = `Качество: ${streamQualityLabel(state.cfg.video)}`;
  if (!live && !$('#streamQualityPanel').hidden) togglePopover('#streamQualityPanel', false);
  // Реакции на трансляцию — у стримера и у зрителя, пока она идёт и есть с кем обмениваться
  const canReact = connected && Boolean(state.peer) && streaming;
  $('#btnReact').hidden = !canReact;
  $<HTMLButtonElement>('#btnReact').disabled = !state.chat.connected;
  if (!canReact && !$('#reactionPanel').hidden) togglePopover('#reactionPanel', false);
  renderStageTools(connected && !streamer && Boolean(videoStream), canReact);
  $('#btnDisconnect').hidden = !connected;

  const mic = state.mic;
  const keys = state.cfg.hotkeys;
  const keyHint = (action: HotkeyAction, fallback = '') => (keys[action] ? ` (${keys[action]!.label})` : fallback);
  const micOn = Boolean(mic) && !state.micMuted && !state.deafened;
  const micBtn = $<HTMLButtonElement>('#btnMic');
  micBtn.disabled = !mic;
  micBtn.setAttribute('aria-pressed', String(micOn));
  // Рация: микрофон включён, но передаёт, только пока клавиша зажата
  micBtn.dataset.ptt = micOn && pushToTalk() ? (state.pttHeld ? 'talking' : 'idle') : '';
  micBtn.title = pushToTalk()
    ? `Рация: говорите, удерживая ${keys.pushToTalk?.label}. Кнопка — выключить микрофон совсем`
    : `Микрофон${keyHint('toggleMute', ' (Ctrl+M)')}`;
  setIcon(micBtn.querySelector<HTMLElement>('i')!, micOn ? 'mic' : 'micOff');

  const deafenBtn = $('#btnDeafen');
  deafenBtn.setAttribute('aria-pressed', String(!state.deafened));
  deafenBtn.title = `${state.deafened ? 'Звук выключен — включить' : 'Выключить звук собеседника'}${keyHint('toggleDeafen')}`;
  setIcon(deafenBtn.querySelector<HTMLElement>('i')!, state.deafened ? 'headphonesOff' : 'headphones');

  const denoiseBtn = $<HTMLButtonElement>('#btnDenoise');
  const ds: DenoiseState = mic?.denoiseState ?? 'off';
  denoiseBtn.disabled = !mic;
  denoiseBtn.dataset.state = ds;
  denoiseBtn.setAttribute('aria-pressed', String(ds !== 'off'));
  const denoiseText: Record<DenoiseState, string> = { on: 'Шумодав', off: 'Шумодав выкл', loading: 'Шумодав…', error: 'Шумодав: ошибка' };
  $('#denoiseText').textContent = denoiseText[ds];
  denoiseBtn.title = `${denoiseText[ds]} — шумоподавление микрофона (DeepFilterNet3 / DTLN)${keyHint('toggleDenoise')}`;

  $('#streamVolumeWrap').hidden = streamer;
  $('#streamSendWrap').hidden = !streamer;
  // Отметка глюка — когда есть собеседник и идёт видео (у кого-то из двоих)
  $('#btnMarkGlitch').hidden = !state.cfg.app.debugFrames || !state.peer || !(state.screen || state.remote?.live);
  $('#btnMore').hidden = ![...$('#morePanel').children].some((el) => !(el as HTMLElement).hidden);
  if ($('#btnMore').hidden && !$('#morePanel').hidden) togglePopover('#morePanel', false);
  chatPanel?.setAvailable(Boolean(state.peer));
}

const myDisplayName = () => state.cfg.signaling.displayName || ROLE_NAME[state.role];
/** Кто не указал имя, на сервере записан ролью, выбранной при подключении, — после смены ролей она неверна */
function peerDisplayName(): string {
  const { peer } = state;
  if (!peer) return 'Собеседник';
  return peer.name === ROLE_NAME[peer.role] ? ROLE_NAME[OTHER_ROLE[state.role]] : peer.name;
}

/** Текущие аватарки — в постоянные места и в чат; те же данные не перезапускают видео */
function renderAvatars(): void {
  const views = avatarViews;
  if (views) {
    const { me, peer } = state.chat.avatars;
    views.chip.set(peer, peerDisplayName());
    views.stagePeer.set(peer, peerDisplayName());
    views.stageSelf.set(me, myDisplayName());
  }
  chatPanel?.updateAvatars();
}

function chatAvatar(who: AvatarWho) {
  return who === 'me' ? { media: state.chat.avatars.me, name: myDisplayName() } : { media: state.chat.avatars.peer, name: peerDisplayName() };
}

function applyReactionAudio(): void {
  reactionSound?.configure(state.cfg.audio.reactionSounds, sliderGain(state.cfg.audio.reactionVolume / 100));
}

/** Настройки звука реакций действуют сразу, без «Сохранить» */
async function setReactionAudio(enabled: boolean, volume: number, persist: boolean): Promise<void> {
  reactionSound?.configure(enabled, sliderGain(volume / 100));
  if (persist) state.cfg = await window.duo.saveConfig({ ...state.cfg, audio: { ...state.cfg.audio, reactionSounds: enabled, reactionVolume: volume } });
}

/** Тема применяется и запоминается сразу, без «Сохранить» */
async function setTheme(id: string): Promise<void> {
  await applyTheme(id);
  state.cfg = await window.duo.saveConfig({ ...state.cfg, app: { ...state.cfg.app, theme: id } });
}

function openSettings(tab?: string): void {
  void settingsDialog.open(state.cfg, state.configPath, { viewerIp: state.seat === 'streamer' ? state.peer?.ip : null, tab });
}

/** Реакции у обоих: всплывающие поверх видео, звук и файлы своих реакций */
function bindReactions(): void {
  const sync = state.chat.reactions;
  state.chat.on('reaction', ({ key, who, on, silent }) => {
    if (!on) return;
    void sync.ensureMedia(key);
    if (!silent) sync.playSound(key, who === 'peer');
  });
  state.chat.on('stream-reaction', ({ key, who }) => {
    if (!(state.role === 'streamer' ? state.screen : state.remote.live)) return; // от собеседника могло прийти уже после конца трансляции
    sync.playSound(key, who === 'peer');
    if (who === 'peer') state.lastReaction = { text: `${peerDisplayName()}: ${sync.label(key)}`, at: Date.now() };
    // Своя реакция читается с диска за доли секунды; чужая показывается сразу — пока файла нет, заглушкой
    if (who === 'me' && isCustomReactionKey(key) && !sync.media(key)) void sync.ensureMedia(key).finally(() => reactionLayer?.spawn(key));
    else {
      if (who === 'peer') void sync.ensureMedia(key); // файл могли вытеснить из кэша: к следующей реакции он снова будет
      reactionLayer?.spawn(key);
    }
  });
  state.chat.on('change', ({ item }) => {
    if (!item) render(); // открылись или закрылись каналы: кнопка реакции зависит от них
  });
  window.duo.reactions
    .list()
    .then((own) => sync.setOwn(own))
    .catch((err: Error) => console.warn('[reactions] не удалось загрузить свои реакции:', err.message));
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}

const FULLSCREEN_IDLE_MS = 2500;

/**
 * Во весь экран — всё окно: верхняя панель прячется, нижняя висит поверх видео. Через 2,5 с без движения
 * мыши панель и курсор исчезают; движение мыши, клавиша или наведение на низ экрана возвращают их. Пока
 * курсор над панелью или открыт диалог — панель не прячется.
 */
function setupFullscreenIdle(): void {
  const controls = $('.controls');
  // Во весь экран панель лежит поверх сцены: чат заканчивается над ней (styles.css, body.fs .chat)
  new ResizeObserver(() => document.body.style.setProperty('--controls-h', `${controls.offsetHeight}px`)).observe(controls);
  let timer = 0;
  let hovering = false;
  const busy = () => hovering || document.querySelector('dialog[open]');
  const hideLater = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (!document.fullscreenElement) return;
      if (busy()) hideLater();
      else document.body.classList.add('idle');
    }, FULLSCREEN_IDLE_MS);
  };
  const wake = () => {
    document.body.classList.remove('idle');
    if (document.fullscreenElement) hideLater();
  };
  document.addEventListener('fullscreenchange', () => {
    document.body.classList.toggle('fs', Boolean(document.fullscreenElement));
    wake();
  });
  document.addEventListener('mousemove', (e) => {
    // Подрагивание на 1–2 пикселя (стол, касание мыши) панель не будит
    if (Math.abs(e.movementX) + Math.abs(e.movementY) > 2 || e.clientY > window.innerHeight - 80) wake();
  });
  document.addEventListener('mousedown', wake);
  document.addEventListener('keydown', wake);
  controls.addEventListener('mouseenter', () => (hovering = true));
  controls.addEventListener('mouseleave', () => {
    hovering = false;
    wake();
  });
}

/**
 * Ползунок → усиление по слуху. Громкость слышится логарифмически, а усиление было пропорционально ползунку:
 * половина ползунка давала лишь −6 дБ, и регулировка казалась слабой. Квадрат: 50 % — −12 дБ,
 * 25 % — −24 дБ, 200 % — +12 дБ (громкие места при усилении мягко прижимает лимитер).
 */
const sliderGain = (fraction: number) => fraction * fraction;

/** Приглушённая трансляция: примерно −16 дБ — слышно, но разговору не мешает */
const QUIET_GAIN = 0.16;
let streamGain = 1; // усиление по ползунку «Звук трансляции»

function applyStreamGain(): void {
  state.playback.system.setVolume(state.streamQuiet ? streamGain * QUIET_GAIN : streamGain);
}

function setStreamQuiet(on: boolean): void {
  if (state.streamQuiet === on) return;
  state.streamQuiet = on;
  applyStreamGain();
  render();
}

/** Ползунки громкости (в процентах, выше 100 — усиление) и их запомненные значения */
function restoreVolumes(): void {
  const sliders: [string, string, (v: number) => void][] = [
    ['voiceVolume', 'Голос собеседника', (v) => state.playback.voice.setVolume(v)],
    ['streamVolume', 'Звук трансляции', (v) => ((streamGain = v), applyStreamGain())],
    // Стример: насколько громко звук игры/окна уходит зрителю
    ['streamSendVolume', 'Звук трансляции для зрителя', (v) => state.capture?.sendGain?.setVolume(v)],
  ];
  for (const [inputId, title, apply] of sliders) {
    const input = $<HTMLInputElement>(`#${inputId}`);
    try {
      const saved = localStorage.getItem(inputId);
      if (saved !== null) input.value = saved;
    } catch {
      // хранилище недоступно — оставляем значение по умолчанию
    }
    const update = () => {
      apply(sliderGain(Number(input.value) / 100));
      input.closest('label')!.title = `${title}: ${input.value}%`;
    };
    update();
    input.addEventListener('input', () => {
      update();
      try {
        localStorage.setItem(inputId, input.value);
      } catch {
        // не критично
      }
    });
  }
}

function bindEvents(): void {
  $('#connectCard').addEventListener('submit', connect);
  for (const radio of document.querySelectorAll('input[name=role]')) radio.addEventListener('change', () => updateConnectFields());
  $<HTMLInputElement>('#fHostServer').addEventListener('change', () => updateConnectFields());
  $('#btnGenPassword').addEventListener('click', generatePassword);
  $('#btnCopyAddress').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.share?.address ?? '');
      toast('Адрес скопирован', 'ok', 2000);
    } catch (err) {
      toast(`Не удалось скопировать: ${(err as Error).message}`, 'warn');
    }
  });
  $('#btnStream').addEventListener('click', () => (state.screen ? stopStream() : startStream()));
  $('#btnSwitchSource').addEventListener('click', () => void switchSource());
  for (const [panel, { button }] of Object.entries(POPOVERS)) $(button).addEventListener('click', () => togglePopover(panel));
  for (const id of ['#qResolution', '#qFps', '#qBitrate']) $(id).addEventListener('change', () => void applyStreamQuality());
  // Панель закрывается щелчком мимо неё и клавишей Esc
  document.addEventListener('pointerdown', (e) => {
    if (!(e.target as Element).closest('.popover-anchor')) closePopovers();
  });
  document.addEventListener('keydown', (e) => {
    if (state.drawing && e.ctrlKey && e.code === 'KeyZ' && !(e.target as Element).closest('input, textarea')) {
      e.preventDefault();
      undoDrawing();
    }
    if (e.key !== 'Escape') return;
    closePopovers();
    if (state.drawing) toggleDrawing();
  });
  $('#btnSwapRoles').addEventListener('click', () => void onSwapButton());
  $('#btnDraw').addEventListener('click', toggleDrawing);
  $('#btnEraseDrawing').addEventListener('click', () => eraseDrawing(null));
  $('#btnSnapshot').addEventListener('click', () => void sendSnapshot());
  $('#btnPip').addEventListener('click', () => void togglePip());
  $('#btnQuietStream').addEventListener('click', () => setStreamQuiet(!state.streamQuiet));
  $('#video').addEventListener('leavepictureinpicture', () => {
    $<HTMLVideoElement>('#video').play().catch(() => {}); // крестик окошка ставит видео на паузу
    render();
  });
  $('#video').addEventListener('enterpictureinpicture', render);
  $('#btnDisconnect').addEventListener('click', disconnect);
  $<HTMLButtonElement>('#btnMic').addEventListener('click', toggleMic);
  $('#btnDeafen').addEventListener('click', toggleDeafen);
  window.duo.hotkeys.onAction(onHotkey);
  window.duo.update.onState(onUpdateState);
  window.duo.onMainError((message) => toast(`Ошибка в главном процессе: ${message}`, 'error', 10000));
  window.duo.appAudio.onEnded((session, message) => {
    if (state.capture?.appAudio?.session === session) toast(`Звук окна прервался: ${message}`, 'warn', 8000);
  });
  $<HTMLButtonElement>('#btnDenoise').addEventListener('click', toggleDenoise);
  $('#btnQuality').addEventListener('click', () => {
    state.hudOpen = !state.hudOpen;
    $('#hud').hidden = !state.hudOpen;
    renderQuality(state.stats);
  });
  $('#btnFullscreen').addEventListener('click', toggleFullscreen);
  $('#btnMarkGlitch').addEventListener('click', () => void markGlitch(true));
  setupFullscreenIdle();
  $<HTMLVideoElement>('#video').addEventListener('dblclick', toggleFullscreen);
  $('#btnSettings').addEventListener('click', () => openSettings());
  // Пункт меню «…» выбран — меню закрывается («Качество» открывает на его месте свою панель)
  $('#morePanel').addEventListener('click', () => {
    if (!$('#morePanel').hidden) closePopovers();
  });
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.code === 'KeyM') {
      e.preventDefault();
      toggleMic();
    }
  });
  window.addEventListener('beforeunload', () => state.session?.send({ kind: 'bye' }));
  navigator.mediaDevices.addEventListener('devicechange', () => void refreshOutputs());
}

async function init(): Promise<void> {
  renderIcons();
  const { config, path, error } = await window.duo.getConfig();
  state.cfg = config;
  state.configPath = path;
  state.role = config.signaling.role;
  await applyTheme(config.app.theme);
  if (error) toast(error, 'error', 12000);
  state.nativeStatus = await nativeCaptureStatus();
  setInterval(() => void checkEncoderActivity().catch(() => {}), STATIC_CHECK_MS);
  state.activeRenderer = (await window.duo.getAppInfo().catch(() => null))?.activeRenderer ?? 'd3d11';
  if (!state.nativeStatus.available) console.warn('[capture] собственный захват недоступен:', state.nativeStatus.reason);
  window.duo.nativeCapture.onEvent(onNativeEvent);

  state.playback = { voice: new Playback($<HTMLAudioElement>('#voiceAudio')), system: new Playback($<HTMLAudioElement>('#systemAudio'), 'playback') };
  // Устройство вывода выставляется и до первого голоса: звук реакций идёт через этот же контекст
  state.playback.voice.setSink(state.cfg.audio.outputDeviceId).catch(() => {});
  reactionSound = new ReactionSound(state.playback.voice.ctx);
  state.chat.reactions.attachSound(reactionSound);
  applyReactionAudio();
  settingsDialog = new SettingsDialog({
    onSave: saveSettings,
    getDiagnostics: collectDiagnostics,
    avatars: state.chat.avatars,
    myName: myDisplayName,
    reactions: state.chat.reactions,
    reactionSound: () => reactionSound,
    onReactionAudio: setReactionAudio,
    onTheme: (id) => void setTheme(id),
  });
  chatPanel = new ChatPanel(state.chat, {
    peerName: peerDisplayName,
    canSend: () => Boolean(state.peer),
    avatar: chatAvatar,
    openReactionSettings: () => openSettings('reactions'),
    onIncoming: () => chatCue(),
  });
  soundPanel = new SoundPanel(state.chat.reactions, { player: () => reactionSound, enabled: () => state.cfg.audio.reactionSounds, onPlay: playPanelSound });
  state.chat.on('sound', onPanelSound);
  reactionLayer = new ReactionLayer($('#reactionLayer'), state.chat.reactions);
  streamReactionPicker = new ReactionPicker($('#reactionPanel'), state.chat.reactions, {
    onPick: (key) => void state.chat.sendStreamReaction(key),
    onCreate: () => {
      closePopovers();
      openSettings('reactions');
    },
  });
  avatarViews = {
    chip: new AvatarView($('#peerAvatar')),
    stagePeer: new AvatarView($('#stagePeerAvatar')),
    stageSelf: new AvatarView($('#stageSelfAvatar')),
  };
  state.chat.avatars.on('change', renderAvatars);
  window.duo.avatar
    .get()
    .then((own) => state.chat.avatars.setOwn(own))
    .catch((err: Error) => console.warn('[avatar] не удалось загрузить свою аватарку:', err.message));
  fillConnectForm();
  bindEvents();
  bindReactions();
  setupDrawing();
  restoreVolumes();
  void refreshOutputs();
  render();
  setInterval(() => tickStats().catch((err) => console.warn('[stats]', err)), 1000);
  requestAnimationFrame(meterLoop);
  setInterval(publishOverlay, 100);
  // Запуск «от имени администратора» ломает перетаскивание файлов из Проводника — предупреждаем
  setTimeout(async () => {
    const info = await window.duo.getAppInfo().catch(() => null);
    if (info?.elevated) {
      toast(
        'DuoStream запущен от имени администратора — Windows не даёт перетаскивать в него файлы из Проводника. Запустите без прав администратора (или отправляйте файлы скрепкой в чате).',
        'warn',
        0,
      );
    }
  }, 3000);
  // Последнее входящее сообщение — в оверлей на несколько секунд
  state.chat.on('change', ({ item }) => {
    if (item && !item.mine && (item.kind === 'msg' || item.status === 'offered')) {
      const text = item.kind === 'msg' ? hideSpoilers(item.text) : `файл «${item.name}»`;
      state.lastChat = { id: item.id, from: peerDisplayName(), text: text.slice(0, 200), at: Date.now() };
    }
  });
  // Удалённое не должно оставаться в оверлее
  state.chat.on('remove', ({ item }) => {
    if (state.lastChat?.id === item.id) state.lastChat = null;
  });
}

init().catch((err) => {
  console.error(err);
  toast(`Ошибка запуска интерфейса: ${(err as Error).message}`, 'error', 20000);
});
