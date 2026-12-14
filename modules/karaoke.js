import { $, toast, registerAudio, unregisterAudio } from "./utils.js";
import { getLibraryItemsByIdFromSupabase, getLibraryItemsByTypeFromSupabase, saveToLibrary } from "./biblioteca.js?v=4";
// FIX #17: removido `destroyAudioController` del import. Se mantiene el
// singleton vivo durante toda la sesión (no se destruye en flujos normales)
// para evitar romper las promesas en vuelo de otros consumidores (afina-dor).
// El encode WAV ahora corre en el worker (encodeWavToBlob) para no bloquear
// el hilo principal con mezclas largas.
import { getAudioController } from "./audio-controller.js";
import { loadVocalGateProcessor, createVocalGateNode } from "./worklets.js?v=5";
import { getSelectedMicId, getMicCount, getPentagramTolerance } from "./config.js?v=9";
import { midiToNoteName } from "./afinador.js?v=1";

/** @typedef {{start:number, end:number, text:string, parte:string, midi:number, words:Word[]}} Segment */
/** @typedef {{word:string, text:string, start:number, end:number, midi:number|null, parte:string}} Word */
/** @typedef {{total:number, ok:number, text:string}} ScoreSlot */

// Estado del monitor y dibujo
let textSegments = [];
let karaokeLoadedLyrics = [];
let pitchHistory = [];
let pitchHistoryP1 = [];
let pitchHistoryP2 = [];
let karaokePitchP1 = -1;
let karaokePitchP2 = -1;
// Suavizado exponencial del punto de voz en el pentagrama (reduce el temblor
// visual cuando la frecuencia fluctúa levemente entre frames). Valor 0-1,
// mayor = más suave pero más lento al seguir la voz.
const PITCH_SMOOTH = 0.35;
// Retención corta: si el detector devuelve -1 en una consonante, el punto no
// debe parpadear; si el silencio dura más, se limpia para no dejar un punto
// congelado ni un rastro horizontal falso.
const PITCH_HOLD_MS = 120;
let smoothedPitchP1 = -1;
let smoothedPitchP2 = -1;
const lastValidPitchMs = { p1: 0, p2: 0 };

function hzToMidi(freq) {
  return 69 + 12 * Math.log2(freq / 440);
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function resetPitchSmoothing() {
  smoothedPitchP1 = -1;
  smoothedPitchP2 = -1;
  lastValidPitchMs.p1 = 0;
  lastValidPitchMs.p2 = 0;
}

let karaokeDuoSplitMode = false;

// Estado de grabación y audio
let karaokeAudioController = null;
let karaokeStream = null;
let karaokeStream2 = null;
let karaokeChunks = [];
let karaokeRecordedBlob = null;
// FIX #24: promesas diferidas para que "Mezclar" espere el blob en vez de
// hacer polling con setTimeout. Se resuelven en el onstop del recorder.
let karaokeBlobReadyResolve = null;
let karaokeBlobReadyPromise = null;
function resetBlobReadyPromise() {
  karaokeBlobReadyPromise = new Promise((resolve) => { karaokeBlobReadyResolve = resolve; });
}
resetBlobReadyPromise();
let karaokeMediaRecorder = null;
// Dúo: segundo micrófono con recorder propio (agnóstico al hardware:
// USB, 3.5mm o mixto; cada mic conserva su reloj y su encoding).
let karaokePitchBuf1 = null;
let karaokePitchBuf2 = null;
// Puntaje por frase: frames totales/afinados por índice de segmento y cantante.
let scoreData = { P1: [], P2: [] };
let karaokeChunks2 = [];
let karaokeRecordedBlob2 = null;
let karaokeMediaRecorder2 = null;
// Diagnóstico/endurecido dúo: P2 activo solo si su recorder arrancó de
// verdad; combinado listo para Mezclar; watchdog por si un onstop no llega.
let karaokeDuoP2Active = false;
let karaokeDuoCombined = false;
let karaokeFinalizeTimeout = null;
// Cierre diferido del AudioContext de análisis: en modo "2 mics no dúo" el
// MediaRecorder consume mixerDest.stream de ese contexto; cerrarlo antes del
// último dataavailable trunca la cola de la voz.
let karaokeAnalysisCloseTimer = null;
let karaokePitchDetectionAudioCtx = null;
let karaokePitchDetectionAnalyser = null;
let karaokeSplitAnalyser2 = null;
let karaokePitchLoopRafId = null;
let karaokeLoopBusy = false;
let karaokeRecordingActive = false;
// FIX #9: cada inicio/parada incrementa karaokeLoopSession; cualquier cadena
// de rAF de otra sesión muere en su siguiente frame. Sin esto, un segundo clic
// en "Iniciar" dejaba DOS cadenas de loop en paralelo (doble detectPitch por
// frame → voz entrecortada otra vez).
let karaokeLoopSession = 0;
// FIX #14: token del inicio de grabación. destroyKaraoke() lo invalida para
// que un start en vuelo (await de play/resume/getUserMedia) no abra el micrófono
// y quede grabando con la pestaña oculta.
let karaokeStartSession = 0;
// Inicio en vuelo (await de play/resume/getUserMedia). El toggle de dúo debe
// bloquearse también aquí: cambiar de modo a mitad del arranque deja la
// decisión de abrir el mic 2 desincronizada con los analysers/recorders.
let karaokeStarting = false;
// Timestamp anterior para detectar seeks en la pista
let lastSongTime = -1;
// Cache de midiToY por región (clave: `${pTop}|${pBottom}|${staffMin}|${staffMax}`)
const midiToYCache = new Map();

let karaokeSelectedTrackBlob = null;
let karaokeSelectedTrackName = "";
let karaokeLoadedItem = null;
let avatarCache = { P1: null, P2: null };
let avatarImageCache = { P1: null, P2: null };
// FIX #22: cachear el tema del escenario para no leer localStorage en cada
// frame de drawKaraokeMonitor (rAF + localStorage = jank). Se actualiza con
// el evento "karaokeThemeChanged" y en el arranque.
let karaokeStageThemeCache = "theme-clasico";
(function initStageThemeCache() {
  try {
    karaokeStageThemeCache = localStorage.getItem("karaokeTrain_stage") || "theme-clasico";
  } catch (e) {}
})();

window.karaokeMediaRecorder = null;

export function toggleKaraokeDuoSplitMode() {
  // Cambiar de modo a mitad de toma deja recorders/analysers desincronizados:
  // al apagarlo, el recorder P2 sigue vivo pero su blob se descarta; al
  // encenderlo, la UI divide el monitor sin analyser ni recorder P2.
  const recActiva = (karaokeMediaRecorder && karaokeMediaRecorder.state !== "inactive") ||
    (karaokeMediaRecorder2 && karaokeMediaRecorder2.state !== "inactive");
  if (karaokeRecordingActive || karaokeStarting || recActiva) {
    toast("Detén la grabación antes de cambiar el modo dúo.", "warn");
    return;
  }

  karaokeDuoSplitMode = !karaokeDuoSplitMode;
  const btn = $("karaokeDuoSplitToggleBtn");
  if (btn) {
    btn.textContent = karaokeDuoSplitMode
      ? "🎤🎤 Modo Dúo Split: ON (activo)"
      : "👩‍🎤🧔‍🎤 Modo Dúo Split: Inactivo. Haz click aquí para activarlo.";
    btn.style.background = karaokeDuoSplitMode ? "#22c55e" : "#3b82f6";
  }
  const hint = $("karaokeDuoSplitHint");
  if (hint) hint.textContent = karaokeDuoSplitMode ? "Monitor dividido + 2 micrófonos." : "Monitor dividido.";

  pitchHistory = [];
  pitchHistoryP1 = [];
  pitchHistoryP2 = [];
  karaokePitchP1 = -1;
  karaokePitchP2 = -1;
  resetPitchSmoothing();

  drawKaraokeMonitor(0, -1, -1);

  console.log("🎤 Modo Dúo Split:", karaokeDuoSplitMode ? "ON" : "OFF");
}

function obtenerPaleta(hue = 0) {
  // FIX #22: cachear el tema en memoria en vez de leer localStorage en CADA
  // frame (el canvas se repinta con rAF y localStorage es síncrono/lento).
  // Se invalida con el evento "karaokeThemeChanged" (disparado desde config.js).
  const temaActual = karaokeStageThemeCache;
  let config = { fondo: "#111827", lineas: "#333333", etiquetas: "#666666", barraFutura: "#1e40af", bordeFuturo: "#3b82f6", tamanoTexto: "15px" };

  switch (temaActual) {
    case "theme-clasico": config = { fondo: "#111827", lineas: "#333333", etiquetas: "#666666", barraFutura: "#1e40af", bordeFuturo: "#3b82f6", tamanoTexto: "15px" }; break;
    case "theme-moderno": config = { fondo: "#082f49", lineas: "rgba(6, 182, 212, 0.2)", etiquetas: "#06b6d4", barraFutura: "#1e3a8a", bordeFuturo: "#06b6d4", tamanoTexto: "16px" }; break;
    case "theme-disco": config = { fondo: "#2e1065", lineas: "rgba(219, 39, 119, 0.25)", etiquetas: "#facc15", barraFutura: "#701a75", bordeFuturo: "#db2777", tamanoTexto: "18px" }; break;
    case "theme-acustico": config = { fondo: "#451a03", lineas: "rgba(120, 53, 15, 0.4)", etiquetas: "#fcd34d", barraFutura: "#78350f", bordeFuturo: "#b45309", tamanoTexto: "14px" }; break;
    case "theme-fiesta": config = { fondo: `hsl(${hue}, 40%, 12%)`, lineas: "rgba(255, 255, 255, 0.15)", etiquetas: "#ff007f", barraFutura: `hsl(${(hue + 180) % 360}, 50%, 25%)`, bordeFuturo: `hsl(${(hue + 180) % 360}, 70%, 50%)`, tamanoTexto: "19px" }; break;
    case "theme-retrowave": config = { fondo: "#1a1155", lineas: "rgba(255, 45, 149, 0.35)", etiquetas: "#00e5ff", barraFutura: "#3b0764", bordeFuturo: "#00e5ff", tamanoTexto: "17px" }; break;
  }
  return config;
}

/**
 * Obtiene o crea la función midiToY cacheada para una región dada.
 * @param {number} pTop
 * @param {number} pBottom
 * @param {number} staffMin
 * @param {number} staffMax
 * @returns {(midi:number)=>number}
 */
function getMidiToY(pTop, pBottom, staffMin, staffMax) {
  const key = `${pTop}|${pBottom}|${staffMin}|${staffMax}`;
  let fn = midiToYCache.get(key);
  if (!fn) {
    const pHeight = pBottom - pTop;
    const range = staffMax - staffMin;
    fn = (midi) => pTop + ((staffMax - Math.min(staffMax, Math.max(staffMin, midi > 0 ? midi : staffMin))) / range * pHeight);
    midiToYCache.set(key, fn);
  }
  return fn;
}

export function drawKaraokeMonitor(currentTime, currentFreq, currentFreq2) {
  const canvas = $("karaokeCanvas");
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  if (typeof currentFreq === "number") karaokePitchP1 = currentFreq;
  if (typeof currentFreq2 === "number") karaokePitchP2 = currentFreq2;

  // Suavizado exponencial en MIDI (escala logarítmica): suavizar Hz hacía que
  // los graves se sintieran más lentos que los agudos. Si el detector devuelve
  // -1, se retiene el último valor ~120 ms para no parpadear en consonantes;
  // pasado ese tiempo se limpia para no dejar un punto congelado ni un rastro
  // horizontal falso.
  const smoothPitch = (storedHz, currentHz, key) => {
    const now = performance.now();
    if (typeof currentHz === "number" && currentHz > 0) {
      lastValidPitchMs[key] = now;
      if (!(storedHz > 0)) return currentHz;
      const smoothedMidi = hzToMidi(storedHz) * (1 - PITCH_SMOOTH) + hzToMidi(currentHz) * PITCH_SMOOTH;
      return midiToHz(smoothedMidi);
    }
    if (now - (lastValidPitchMs[key] || 0) > PITCH_HOLD_MS) return -1;
    return storedHz;
  };
  const p1Smoothed = smoothPitch(smoothedPitchP1, karaokePitchP1, "p1");
  const p2Smoothed = smoothPitch(smoothedPitchP2, karaokePitchP2, "p2");
  smoothedPitchP1 = p1Smoothed;
  smoothedPitchP2 = p2Smoothed;

  const paleta = obtenerPaleta(Math.floor((currentTime || 0) * 50) % 360);
  const AVATAR_BLOCK_W = karaokeDuoSplitMode ? 110 : 0;
  // K2: la tolerancia se lee en CADA palabra y en el cálculo del puntaje
  // (getPentagramTolerance parsea localStorage). Una sola lectura por frame.
  const pentagramTol = getPentagramTolerance();

  ctx.fillStyle = paleta.fondo;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Rastros sincronizados al tiempo de canción (currentTime), no al reloj de
  // pared (performance.now). Así el rastro se mueve al mismo ritmo que las
  // barras de letra incluso si la pestaña se congela, hace buffering o el
  // usuario busca en el tema. Se empuja el pitch suavizado para que el rastro
  // y el punto actual tracen exactamente la misma curva.
  const pushPitch = (hist, f, songTime) => {
    hist.push({ f: f > 0 ? f : null, t: songTime });
    while (hist.length && (songTime - hist[0].t) > 2.2) hist.shift();
    if (hist.length > 400) hist.splice(0, hist.length - 400);
  };

  if (karaokeDuoSplitMode) {
    const TELE_H = 100;
    const GAP = 20;
    const regionH = (canvas.height - TELE_H - 40 - GAP) / 2;

    pushPitch(pitchHistoryP1, p1Smoothed, currentTime);
    pushPitch(pitchHistoryP2, p2Smoothed, currentTime);

    drawRegion(20, 20 + regionH, p1Smoothed, pitchHistoryP1, "P1", "P1", paleta, currentTime, canvas, AVATAR_BLOCK_W, "#38bdf8", pentagramTol);
    drawRegion(20 + regionH + GAP, 20 + regionH * 2 + GAP, p2Smoothed, pitchHistoryP2, "P2", "P2", paleta, currentTime, canvas, AVATAR_BLOCK_W, "#fb923c", pentagramTol);
  } else {
    pushPitch(pitchHistory, p1Smoothed, currentTime);
    drawRegion(20, canvas.height - 122, p1Smoothed, pitchHistory, null, null, paleta, currentTime, canvas, 0, "#facc15", pentagramTol);
  }

  drawLyricsBar(canvas, ctx, currentTime);
}

function drawRegion(pTop, pBottom, pVal, pHist, filtro, etiqueta, paleta, currentTime, canvas, avatarBlockW, trailColor, tol) {
  const TRAIL = trailColor || "#facc15";
  const DOT_R = 9;
  const ctx = canvas.getContext("2d");
  const pHeight = pBottom - pTop;
  // Ventana visible dinámica: 7 segundos por defecto, pero ajustada a la duración
  // real de la pista si está disponible. Así las barras mantienen proporción temporal.
  const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
  const trackDur = (track && Number.isFinite(track.duration) && track.duration > 0) ? track.duration : 0;
  const visibleSeconds = trackDur > 7 ? Math.min(15, trackDur * 0.4) : 7;
  const pixelsPerSecond = Math.max(1, (canvas.width - 150 - avatarBlockW) / visibleSeconds);
  const dynLineX = 130 + avatarBlockW;
  const pentagramStartX = 35 + avatarBlockW;
  const noteLabelsX = 28 + avatarBlockW;

  // FIX: escala del pentagrama sin medios tonos: solo las notas naturales de
  // la escala de Do mayor, de C2 (36) a C6 (84). Los sostenidos/bemoles caen
  // entre líneas. Notas fuera del rango se pinzan a los extremos.
  const MIN_MIDI = 36; // C2
  const MAX_MIDI = 84; // C6
  const MAJOR_NATURALS = [0, 2, 4, 5, 7, 9, 11];
  // La escala completa se dibuja SIEMPRE sobre todo el rango amplio (C2–C6).
  const staffMin = MIN_MIDI;
  const staffMax = MAX_MIDI;
  const midiToY = getMidiToY(pTop, pBottom, staffMin, staffMax);

  if (etiqueta) drawAvatarBlock(pTop, pBottom, etiqueta, avatarBlockW, ctx);

  // Pentagrama: una línea (más gruesa/oscura) por cada nota natural C..B.
  // FIX (pentagrama): las líneas del staff usan un color SOLIDO y visible.
  // Antes usaban paleta.lineas, que en varios temas es rgba con alpha baja
  // (transparente), así que no se veían y solo quedaba la nota suelta.
  ctx.strokeStyle = "#4b5563";
  ctx.lineWidth = 2;
  for (let m = staffMin; m <= staffMax; m++) {
    if (!MAJOR_NATURALS.includes(m % 12)) continue;
    const y = midiToY(m);
    ctx.beginPath();
    ctx.moveTo(pentagramStartX, y);
    ctx.lineTo(canvas.width, y);
    ctx.stroke();
  }
  ctx.lineWidth = 1;

  // Etiquetas de todas las notas naturales de la escala completa (C2–C6).
  // Fuente pequeña para que quepan entre líneas sin solaparse.
  ctx.fillStyle = "#e5e7eb";
  ctx.font = "bold 8px Arial";
  ctx.textAlign = "right";
  ctx.textBaseline = "alphabetic";
  for (let m = staffMin; m <= staffMax; m++) {
    if (!MAJOR_NATURALS.includes(m % 12)) continue;
    const y = midiToY(m);
    ctx.fillText(midiToNoteName(m), noteLabelsX, y + 4);
  }

  // Símbolo de pentagrama (clave de sol) en modo solitario; en dúo ese
  // espacio izquierdo lo ocupan los avatares. Se sitúa entre las etiquetas
  // de nota y la línea de disparo, detrás de las barras.
  if (!etiqueta) {
    const clefY = (pTop + pBottom) / 2;
    ctx.fillStyle = paleta.lineas;
    ctx.font = `bold ${Math.round(pHeight * 0.42)}px "Segoe UI Symbol", "Noto Music", Arial`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("\uD834\uDD1E", 85, clefY);
  }

  if (Array.isArray(textSegments)) {
    textSegments.forEach(seg => {
      if (filtro && seg.parte !== filtro && seg.parte !== "DUO") return;
      if (seg.start > currentTime + 8 || seg.end < currentTime - 1) return;
      const words = seg.words || [];
      (seg.words || []).forEach(w => {
        if (w.end < currentTime - 1 || w.start > currentTime + 8) return;
        const x = dynLineX + (w.start - currentTime) * pixelsPerSecond;
        if (x < pentagramStartX) return;
        const y = midiToY(w.midi || seg.midi || 60);
        // Ancho proporcional REAL a la duración de la palabra.
        // Mínimo 3px para legibilidad en sílabas muy cortas (ej. "a", "de").
        const rawWidth = (w.end - w.start) * pixelsPerSecond;
        const width = Math.max(3, rawWidth);
        const h = Math.max(10, pHeight / 14);
        const isPast = currentTime > w.end;
        const isActive = !isPast && currentTime >= w.start;
        const targetMidi = w.midi || seg.midi || 60;

        // Banda de tolerancia sobre la palabra activa: su ANCHO visual es la
        // dificultad (Fácil ±3 ancha, Difícil ±1 angosta). Se pinta detrás de
        // la barra para que el usuario vea la zona que cuenta como afinada.
        if (isActive) {
          const yT = midiToY(targetMidi + tol);
          const yB = midiToY(targetMidi - tol);
          const bandH = Math.max(2, yB - yT);
          ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
          ctx.fillRect(x, yT, width, bandH);
        }

        let barColor = paleta.barraFutura;
        let strokeColor = paleta.bordeFuturo;
        if (isPast) {
          barColor = "#4b5563";
        } else if (isActive && pVal > 0) {
          // Sin redondear: la banda se dibuja desde targetMidi ± tol continuo;
          // redondear el MIDI del usuario hacía que el color cambiara antes
          // que el borde visible de la banda.
          const userMidi = 12 * Math.log2(pVal / 440) + 69;
          const isCorrect = Math.abs(userMidi - targetMidi) <= tol;
          barColor = isCorrect ? "#22c55e" : "#f59e0b";
          strokeColor = "white";
        }

        ctx.fillStyle = barColor;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y - h / 2, width, h, 5);
        else ctx.fillRect(x, y - h / 2, width, h);
        ctx.fill();

        if (isActive || !isPast) {
          ctx.strokeStyle = strokeColor;
          ctx.lineWidth = isActive ? 3 : 1;
          ctx.stroke();
        }

        ctx.fillStyle = "white";
        ctx.font = `bold ${paleta.tamanoTexto || "15px"} Arial`;
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.fillText(w.word || w.text || "", x + width / 2, y + 5);
      });
    });
  }

  // Rastro: se pinta siempre desde el historial (en silencio se desvanece
  // hacia la izquierda en vez de desaparecer de golpe). Se corta el trazo
  // en los huecos para no dibujar diagonales falsas entre frases.
  if (Array.isArray(pHist) && pHist.length) {
    ctx.beginPath();
    ctx.strokeStyle = TRAIL;
    ctx.lineWidth = 4;
    let started = false;
    for (let i = 0; i < pHist.length; i++) {
      const entry = pHist[i];
      const f = entry && typeof entry === "object" ? entry.f : entry;
      const entryTime = entry && typeof entry === "object" ? entry.t : null;
      if (!(f && f > 0) || entryTime === null) { started = false; continue; }
      // Ignorar muestras del futuro (ocurren si el usuario busca hacia atrás
      // en la canción) y muestras más viejas que la ventana de 2.2 s.
      const age = currentTime - entryTime;
      if (age < 0 || age > 2.2) continue;
      const x = dynLineX + (entryTime - currentTime) * pixelsPerSecond;
      if (x < pentagramStartX) continue;
      const yPos = midiToY(12 * Math.log2(f / 440) + 69);
      // Desvanecimiento: las muestras recientes son opacas, las viejas se difuminan.
      ctx.globalAlpha = 0.75 * (1 - age / 2.2);
      if (!started) { ctx.moveTo(x, yPos); started = true; }
      else { ctx.lineTo(x, yPos); }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Punto actual: solo con pitch válido y sujeto dentro de la región.
  if (pVal > 0) {
    const userY = Math.min(pBottom - DOT_R, Math.max(pTop + DOT_R, midiToY(12 * Math.log2(pVal / 440) + 69)));

    ctx.beginPath();
    ctx.fillStyle = TRAIL;
    ctx.arc(dynLineX, userY, DOT_R, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "white";
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(dynLineX, pTop - 2);
  ctx.lineTo(dynLineX, pBottom + 2);
  ctx.stroke();
}


function getAvatarForUser(user) {
  try {
    if (avatarCache[user]) return avatarCache[user];
    if (typeof window.getAvatarForUser === "function") {
      const info = window.getAvatarForUser(user);
      if (info && info.avatar) {
        avatarCache[user] = info;
        return info;
      }
    }
  } catch (e) {}
  return null;
}

function drawAvatarBlock(pTop, pBottom, parte, avatarBlockW, ctx) {
  if (!parte || parte === "DUO") return;

  const isP1 = parte === "P1";
  const user = isP1 ? "P1" : "P2";
  const info = getAvatarForUser(user);

  const nombre = info && info.userName
    ? info.userName
    : (info && info.avatar && info.avatar.name
        ? info.avatar.name
        : (isP1 ? "Usuario 1" : "Usuario 2"));
  const emoji1 = info && info.emoji1 ? info.emoji1 : (isP1 ? "⚛️" : "🐱");
  const emoji2 = info && info.emoji2 ? info.emoji2 : (isP1 ? "🤖" : "🤔");

  const cx = 5 + avatarBlockW / 2;
  const blockTop = pTop + 10;
  const avatarSize = 56;
  const halfSize = 28;
  const nameH = 22;
  const gap = 6;

  ctx.fillStyle = "white";
  ctx.font = "bold 16px Arial";
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(nombre, cx, blockTop + nameH - 4);

  const avTop = blockTop + nameH + gap;

  if (info && info.avatar && info.avatar.img) {
    let img = avatarImageCache[user];

    if (!img || img.datasetSrc !== info.avatar.img) {
      img = new Image();
      img.datasetSrc = info.avatar.img;
      img.onload = () => {
        const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
        const currentTime = track ? track.currentTime : 0;
        drawKaraokeMonitor(currentTime, karaokePitchP1, karaokePitchP2);
      };
      img.src = info.avatar.img;
      avatarImageCache[user] = img;
    }

    if (img.complete) {
      ctx.save();
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(cx - avatarSize / 2, avTop, avatarSize, avatarSize, 10);
      } else {
        ctx.rect(cx - avatarSize / 2, avTop, avatarSize, avatarSize);
      }
      ctx.clip();
      ctx.drawImage(img, cx - avatarSize / 2, avTop, avatarSize, avatarSize);
      ctx.restore();

      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 2;
      ctx.strokeRect(cx - avatarSize / 2, avTop, avatarSize, avatarSize);
    }
  } else {
    const avatarEmoji = isP1 ? "👩" : "🧔🏾";
    ctx.font = `${avatarSize}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",Arial`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(avatarEmoji, cx, avTop + avatarSize / 2);
  }

  const rowTop = avTop + avatarSize + gap;
  const iconHalfFont = `${halfSize}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",Arial`;

  ctx.font = iconHalfFont;
  ctx.fillStyle = "white";
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  if (isP1) {
    const sqX = cx - halfSize - gap / 2;
    ctx.fillStyle = "#7c3aed";
    ctx.fillRect(sqX, rowTop, halfSize, halfSize);
    ctx.strokeStyle = "#a855f7";
    ctx.lineWidth = 1;
    ctx.strokeRect(sqX, rowTop, halfSize, halfSize);
    ctx.fillText(emoji1, sqX + halfSize / 2, rowTop + halfSize / 2);
    ctx.fillText(emoji2, cx + halfSize / 2 + gap / 2, rowTop + halfSize / 2);
  } else {
    ctx.fillText(emoji1, cx - halfSize / 2 - gap / 2, rowTop + halfSize / 2);
    ctx.fillText(emoji2, cx + halfSize / 2 + gap / 2, rowTop + halfSize / 2);
  }

  ctx.textBaseline = "alphabetic";
}

// Índice del segmento de letra que debe mostrarse como "actual",
// sincronizado exactamente con las barras de notas (sin margen extra).
function getActiveSegmentIndex(segments, currentTime) {
  if (!Array.isArray(segments) || !segments.length) return -1;

  // 1. Segmento activo dentro de su ventana [start, end]
  let idx = segments.findIndex(s => {
    const st = Number.isFinite(s.start) ? s.start : 0;
    const en = Number.isFinite(s.end) ? s.end : st;
    return currentTime >= st && currentTime <= en;
  });

  // 2. Si ninguno está activo, mostrar el próximo que empiece después
  if (idx === -1) {
    idx = segments.findIndex(s => (s.start || 0) > currentTime);
  }

  // 3. Si ya pasó el último, quedarse en el último para no dejar en blanco
  if (idx === -1) idx = segments.length - 1;

  return idx;
}

function drawLyricsBar(canvas, ctx, currentTime) {
  // K3: ya no se exige el flag de grabación. El monitor de letras debe pintar
  // también en modo preview/monitor (antes quedaba en blanco hasta empezar a
  // grabar, lo que engañaba al usuario: "no hay letra").
  if (!Array.isArray(textSegments) || !textSegments.length) return;

  const currentIdx = getActiveSegmentIndex(textSegments, currentTime);
  if (currentIdx === -1) return;

  const seg = textSegments[currentIdx];

  ctx.fillStyle = "rgba(0, 0, 0, 0.8)";
  ctx.fillRect(0, canvas.height - 100, canvas.width, 100);

  // Texto de la línea actual: más grande y en amarillo
  ctx.textAlign = "center";
  ctx.fillStyle = "#facc15";
  ctx.font = "bold 30px Arial";
  ctx.textBaseline = "alphabetic";
  // maxWidth evita que una línea larga se salga del canvas.
  ctx.fillText(seg.text || "", canvas.width / 2, canvas.height - 65, canvas.width - 40);

  // Siguiente línea (opcional: un poco de contexto)
  const next = textSegments[currentIdx + 1];
  if (next) {
    ctx.fillStyle = "#94a3b8";
    ctx.font = "italic 20px Arial";
    ctx.fillText(next.text || "", canvas.width / 2, canvas.height - 25, canvas.width - 40);
  }
}

let meterBuf = null;
// Estado persistente del suavizado por micrófono. Antes se pasaba un array
// nuevo en cada frame ([smoothedMic1]), así que el valor anterior se perdía y
// la barra solo mostraba el 15 % del RMS del frame actual.
const micLevels = { mic1: 0, mic2: 0 };

// Umbral mínimo: si el RMS está por debajo, tratamos como silencio absoluto
// Ajusta este valor: 0.001 = mic muy silencioso, 0.01 = habitación ruidosa
const MIC_SILENCE_THRESHOLD = 0.005;

// Suavizado exponencial: 15% nuevo + 85% anterior = sube/ baja suave, sin parpadeo
function setBarWidth(barId, analyser, levelKey, isDuo = false) {
  const bar = document.getElementById(barId);
  if (!bar || !analyser) return;
  if (!meterBuf || meterBuf.length !== analyser.fftSize) meterBuf = new Uint8Array(analyser.fftSize);
  const data = meterBuf;
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  const newRms = Math.sqrt(sum / data.length);
  // Suavizado exponencial persistente (time constant ~4 frames a 60fps)
  micLevels[levelKey] = micLevels[levelKey] * 0.85 + newRms * 0.15;
  // Si el nivel suavizado está por debajo del umbral, apagar barra (mínimo en dúo)
  const floor = isDuo ? 5 : 0;
  const effectiveRms = micLevels[levelKey] < MIC_SILENCE_THRESHOLD ? 0 : micLevels[levelKey];
  bar.style.width = Math.min(100, effectiveRms * 220 + floor) + "%";
}

function updateDuoLevels() {
  setBarWidth("karaokeDuoMic1Level", karaokePitchDetectionAnalyser, "mic1", true);
  setBarWidth("karaokeDuoMic2Level", karaokeSplitAnalyser2, "mic2", true);
}

// Al detener, el bucle deja de refrescar las barras y quedaban encendidas en
// el último valor. Se reinician explícitamente (0 % en solitario, piso 5 % en dúo).
function resetMicLevelBars() {
  micLevels.mic1 = 0;
  micLevels.mic2 = 0;
  const bars = [
    ["karaokeMic1Level", 0],
    ["karaokeDuoMic1Level", 5],
    ["karaokeDuoMic2Level", 5]
  ];
  for (const [id, width] of bars) {
    const el = document.getElementById(id);
    if (el) el.style.width = width + "%";
  }
}

// Ganancia adaptativa SOLO para la copia de análisis. La grabación y el
// AnalyserNode (medidores) siguen recibiendo la señal cruda. El worker
// descarta RMS < 0.006; un micrófono flojo puede quedar por debajo aunque la
// voz exista. Se lleva el bloque a un RMS objetivo sin amplificar el silencio.
const PITCH_MIN_RMS = 0.0015;
const PITCH_TARGET_RMS = 0.01;
const PITCH_MAX_BOOST = 8;

function boostQuietPitchBuffer(buffer) {
  if (!buffer || !buffer.length) return;
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    const v = buffer[i];
    if (Number.isFinite(v)) sum += v * v;
  }
  const rms = Math.sqrt(sum / buffer.length);
  if (!(rms > PITCH_MIN_RMS) || rms >= 0.006) return;
  const gain = Math.min(PITCH_MAX_BOOST, PITCH_TARGET_RMS / rms);
  if (!(gain > 1)) return;
  for (let i = 0; i < buffer.length; i++) {
    if (Number.isFinite(buffer[i])) buffer[i] *= gain;
  }
}

// --- PUNTAJE DE AFINACIÓN POR FRASE (usa la tolerancia del pentagrama) ---
function escHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function targetMidiAt(time, parte) {
  if (!Array.isArray(textSegments)) return null;
  // FIX K4: el cantante objetivo es LA PARTE que corresponde (P1/P2) y el
  // pseudo-"DUO" es solo fallback. Entre segmentos candidatos que empiezan
  // dentro del rango, se prefiere el que arranca más tarde (es el que suena
  // ahora), evitando que el score caiga en una frase anterior.
  const candidates = [];
  for (let i = 0; i < textSegments.length; i++) {
    const seg = textSegments[i];
    if (!(parte === seg.parte || seg.parte === "DUO")) continue;
    if (time < (seg.start || 0) || time > (seg.end || 0)) continue;
    candidates.push({ i, seg });
  }
  const exact = candidates.filter(c => c.seg.parte === parte);
  const list = exact.length ? exact : candidates;
  let best = null;
  for (const c of list) {
    const st = c.seg.start || 0;
    const bst = best ? (best.seg.start || 0) : -1;
    if (!best || st > bst) best = c;
  }
  if (!best) return null;
  const seg = best.seg;
  let target = Number.isFinite(seg.midi) ? seg.midi : 60;
  if (Array.isArray(seg.words)) {
    for (const w of seg.words) {
      const ws = Number.isFinite(w.start) ? w.start : -1;
      const we = Number.isFinite(w.end) ? w.end : -1;
      if (time >= ws && time <= we) {
        if (Number.isFinite(w.midi)) target = w.midi;
        break;
      }
    }
  }
  return { idx: best.i, target };
}

function accumulateScore(quien, time, freq) {
  if (!(freq > 0)) return;
  const hit = targetMidiAt(time, quien);
  if (!hit) return;
  const tol = getPentagramTolerance();
  const userMidi = Math.round(12 * Math.log2(freq / 440) + 69);
  let slot = scoreData[quien][hit.idx];
  if (!slot) slot = scoreData[quien][hit.idx] = { total: 0, ok: 0, text: textSegments[hit.idx]?.text || `Línea ${hit.idx + 1}` };
  slot.total++;
  if (Math.abs(userMidi - hit.target) <= tol) slot.ok++;
  slot.text = textSegments[hit.idx]?.text || slot.text;
}

function starStr(pct) {
  const n = pct >= 90 ? 5 : pct >= 75 ? 4 : pct >= 60 ? 3 : pct >= 40 ? 2 : 1;
  return "★".repeat(n) + "☆".repeat(5 - n);
}

function summarizeScore(quien) {
  const slots = scoreData[quien];
  let t = 0, ok = 0, n = 0, best = null, worst = null;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (!s || s.total < 5) continue;
    n++;
    t += s.total;
    ok += s.ok;
    const p = Math.round(100 * s.ok / s.total);
    const txt = s.text || (textSegments[i] && textSegments[i].text) || `Línea ${i + 1}`;
    if (!best || p > best.p) best = { p, txt };
    if (!worst || p < worst.p) worst = { p, txt };
  }
  if (!n) return null;
  return { pct: Math.round(100 * ok / t), n, best, worst };
}

function renderScoreboard() {
  const box = $("karaokeScore");
  const s1 = summarizeScore("P1");
  const s2 = karaokeDuoSplitMode ? summarizeScore("P2") : null;
  const line = (tag, s) => s
    ? `<div style="margin-top:8px;"><b>${tag}: ${s.pct}/100 ${starStr(s.pct)}</b> <span style="color:var(--text-muted);">(${s.n} líneas)</span><br><small>✅ Mejor: ${escHtml(s.best.txt)} (${s.best.p}%) · ⚠️ A pulir: ${escHtml(s.worst.txt)} (${s.worst.p}%)</small></div>`
    : "";
  const html = line(karaokeDuoSplitMode ? "🟦 P1" : "🎤 Tu puntaje", s1) + (s2 ? line("🟧 P2", s2) : "");
  if (box) {
    box.innerHTML = html ? `<h4 style="margin:0 0 4px 0;">🏆 Puntaje de afinación</h4>${html}` : "";
    box.style.display = html ? "block" : "none";
  }
  if (s1 && !s2) return `Puntaje: ${s1.pct}/100 ${starStr(s1.pct)}`;
  if (s1 && s2) return `P1: ${s1.pct} · P2: ${s2.pct}`;
  return "";
}

// Constraints agnósticos al hardware (USB / 3.5mm / mixto): SIN cancelación
// de eco ni supresión de ruido (el AEC/NS toma al segundo cantante como
// "eco/ruido" y lo deja bajo y entrecortado).
// El AGC del navegador va APAGADO: es un lazo de ganancia lento que sube el
// nivel cuando callas y lo baja tras las notas fuertes, y ese vaivén queda
// grabado (se oye igual en la voz sola y en la mezcla). El nivel de entrada se
// compensa después con una ganancia ESTÁTICA calculada una vez por toma
// (computeVoiceNormGain), que no puede bombear.
function buildMicConstraints(micId) {
  const base = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (micId) return { audio: { ...base, deviceId: { exact: micId } } };
  return { audio: { ...base } };
}

async function requestMicStream(micId) {
  // C4: devuelve { stream, fallback, error }. `fallback` es el stream
  // reintentado sin deviceId (OverconstrainedError/NotFoundError); `error` solo
  // se llena si ambos intentos fallaron, para que el llamador decida el aviso.
  try {
    const stream = await navigator.mediaDevices.getUserMedia(buildMicConstraints(micId));
    return { stream, fallback: null, error: null };
  } catch (err) {
    // Fallback agnóstico: si el deviceId exacto falla (dispositivo ocupado,
    // mismo hardware elegido dos veces, jack 3.5 compartido), reintentar sin
    // deviceId pero manteniendo el procesamiento desactivado.
    if (micId && (err?.name === "OverconstrainedError" || err?.name === "NotFoundError")) {
      console.warn("Reintentando micrófono sin deviceId exacto:", err?.message || err);
      try {
        const fallbackStream = await navigator.mediaDevices.getUserMedia(buildMicConstraints(null));
        return { stream: fallbackStream, fallback: fallbackStream, error: null };
      } catch (err2) {
        return { stream: null, fallback: null, error: err2 };
      }
    }
    return { stream: null, fallback: null, error: err };
  }
}

export function rmsOfAudioBuffer(buffer) {
  if (!buffer || !buffer.length) return 0;
  const data = buffer.getChannelData(0);
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return Math.sqrt(sum / data.length);
}

// RMS robusto (percentil 90 por ventanas de 100 ms): las pausas entre frases
// no diluyen la medida, así el balance y la normalización usan el nivel REAL
// del canto y no el silencio. Agnóstico al hardware.
export function singingRmsOfBuffer(buffer) {
  if (!buffer || !buffer.length) return 0;
  const data = buffer.getChannelData(0);
  const win = Math.max(1, Math.floor(buffer.sampleRate / 10));
  const rmsList = [];
  for (let start = 0; start < data.length; start += win) {
    const end = Math.min(data.length, start + win);
    let sum = 0;
    for (let i = start; i < end; i++) sum += data[i] * data[i];
    rmsList.push(Math.sqrt(sum / (end - start)));
  }
  if (!rmsList.length) return 0;
  rmsList.sort((a, b) => a - b);
  return rmsList[Math.min(rmsList.length - 1, Math.floor(rmsList.length * 0.9))];
}

// Nivel de trabajo de la voz (RMS percentil 90) tras la normalización estática.
// -24 dBFS: por encima del umbral del vocal-gate (-38 dB), así la voz cantada
// no se atenúa nunca y el ambiente del cuarto (que vive más abajo) sí se
// recorta. Sin AGC, la normalización es lo único que fija el nivel.
const VOICE_WORK_RMS = 0.06;

// Ganancia ESTÁTICA para llevar la voz a VOICE_WORK_RMS. Se calcula del archivo
// completo (percentil 90 de ventanas de 100 ms), NO por bloques: es una
// constante por toma, así que no puede producir el vaivén de nivel que hacían
// el AGC del navegador y el escalón del gate. Tope ×16 (+24 dB) para no
// amplificar el hiss de mics muy flojos.
export function computeVoiceNormGain(buffer) {
  const rms = singingRmsOfBuffer(buffer);
  if (!(rms > 0.0008)) return 1; // silencio: no amplificar ruido de fondo
  return Math.max(0.25, Math.min(16, VOICE_WORK_RMS / rms));
}

export function peakOfBuffer(buffer) {
  if (!buffer || !buffer.numberOfChannels) return 0;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const a = data[i] >= 0 ? data[i] : -data[i];
      if (a > peak) peak = a;
    }
  }
  return peak;
}

// Multiplica el buffer EN SITIO por una ganancia fija: normalización estática
// del máster tras el render. Al no ser un seguidor de nivel, no bombea.
export function applyStaticGain(buffer, gain) {
  if (!buffer || !(gain > 0) || gain === 1) return;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) data[i] *= gain;
  }
}

// Mezcla las dos voces del dúo en un solo blob WAV con balance automático
// de niveles: el mic más bajito (p.ej. 3.5mm frente a USB) se sube hasta
// +12 dB para igualarlo al más fuerte. Así el fix no depende del hardware.
async function combineDuoVoiceBlobs(blob1, blob2) {
  // Offline: solo decodifica (luego remuestrea al mezclar), sin warnings.
  const decodeCtx = new OfflineAudioContext(1, 1, 44100);
  try {
    const [buf1, buf2] = await Promise.all([
      decodeCtx.decodeAudioData((await blob1.arrayBuffer()).slice(0)),
      decodeCtx.decodeAudioData((await blob2.arrayBuffer()).slice(0))
    ]);
    // Normalización de sample rate: si los mics tienen distinto sample rate
    // (p.ej. USB 48 kHz vs jack 44.1 kHz), resampleamos buf2 al sampleRate de buf1
    // para que los cálculos de RMS y gains sean consistentes.
    let buf2Resampled = buf2;
    if (buf1.sampleRate !== buf2.sampleRate) {
      const resampleCtx = new OfflineAudioContext(1, Math.ceil(buf2.length * buf1.sampleRate / buf2.sampleRate), buf1.sampleRate);
      const src = resampleCtx.createBufferSource();
      src.buffer = buf2;
      src.connect(resampleCtx.destination);
      src.start(0);
      buf2Resampled = await resampleCtx.startRendering();
    }
    const rms1 = singingRmsOfBuffer(buf1);
    const rms2 = singingRmsOfBuffer(buf2Resampled);
    // Piso de silencio realista: los mics loguearon RMS ~0.001 cantando flojo.
    // Objetivo 0.055 (no 0.07): al sumar DOS voces la energía total sube
    // (+3~6 dB si cantan lo mismo con sangrado); con 0.055 el dúo combinado
    // queda al mismo nivel total que un solo, y la mezcla final no deja la
    // pista enterrada bajo las voces.
    const SILENCE_FLOOR = 0.0008;
    const VOICE_TARGET = 0.055;
    let g1 = 1, g2 = 1;
    const audible1 = rms1 > SILENCE_FLOOR;
    const audible2 = rms2 > SILENCE_FLOOR;
    if (audible1 && audible2) {
      // Igualar el mic bajito al fuerte (hasta +18 dB) y luego llevar el
      // conjunto al nivel objetivo (hasta +21 dB extra).
      if (rms1 >= rms2) g2 = Math.min(8, rms1 / rms2);
      else g1 = Math.min(8, rms2 / rms1);
      const master = Math.min(12, VOICE_TARGET / Math.max(rms1 * g1, rms2 * g2));
      g1 *= master;
      g2 *= master;
    } else if (audible1 || audible2) {
      const loud = Math.max(rms1, rms2);
      const master = Math.min(12, VOICE_TARGET / loud);
      g1 *= master;
      g2 *= master;
    } else {
      console.warn("🎤🎤 Ambas voces bajo el piso de silencio: acerca los mics y sube el volumen de entrada en Windows.");
    }
    const HEADROOM = 0.8;
    // Duración (no muestras): las fuentes ya están en el sample rate final
    // (buf2 se remuestra al de buf1 si hicieron falta), pero el largo debe
    // calcularse en segundos (USB 48k vs 44.1k).
    const sampleRate = buf1.sampleRate;
    const length = Math.ceil(
      Math.max(buf1.length / buf1.sampleRate, buf2Resampled.length / buf2Resampled.sampleRate) * sampleRate
    );
    const offline = new OfflineAudioContext(1, length, sampleRate);
    // Limpieza POR MIC antes de sumar: con los dos mics en el mismo cuarto
    // cada uno capta al otro cantante con retardo; al sumarlos en mono ese
    // sangrado produce filtro peine y el mic más flojo suena "encerrado".
    // El gate por mic cierra el que no está cantando y el sangrado no se suma.
    // Si el worklet no carga en offline, se suma sin gate (como antes).
    let duoGate1 = null, duoGate2 = null;
    try {
      await loadVocalGateProcessor(offline);
      duoGate1 = createVocalGateNode(offline, 1);
      duoGate2 = createVocalGateNode(offline, 1);
    } catch (gateErr) {
      console.warn("Gate por mic no disponible, se combinan sin gate:", gateErr?.message || gateErr);
    }
    // El gate va DESPUÉS de la ganancia de balance: así ve la voz ya nivelada
    // y su umbral significa lo mismo para los dos micrófonos, canten fuerte o
    // flojo. El headroom se aplica una sola vez, a la suma.
    const sumGain = offline.createGain();
    sumGain.gain.value = HEADROOM;
    sumGain.connect(offline.destination);
    const src1 = offline.createBufferSource();
    src1.buffer = buf1;
    const hp1 = offline.createBiquadFilter();
    hp1.type = "highpass";
    hp1.frequency.value = 100;
    const gain1 = offline.createGain();
    gain1.gain.value = g1;
    src1.connect(hp1);
    hp1.connect(gain1);
    if (duoGate1) { gain1.connect(duoGate1); duoGate1.connect(sumGain); }
    else gain1.connect(sumGain);
    const src2 = offline.createBufferSource();
    src2.buffer = buf2Resampled;
    const hp2 = offline.createBiquadFilter();
    hp2.type = "highpass";
    hp2.frequency.value = 100;
    const gain2 = offline.createGain();
    gain2.gain.value = g2;
    src2.connect(hp2);
    hp2.connect(gain2);
    if (duoGate2) { gain2.connect(duoGate2); duoGate2.connect(sumGain); }
    else gain2.connect(sumGain);
    src1.start(0);
    src2.start(0);
    const rendered = await offline.startRendering();
    console.log(`🎤🎤 Dúo balanceado: rms1=${rms1.toFixed(4)} g1=${g1.toFixed(2)}, rms2=${rms2.toFixed(4)} g2=${g2.toFixed(2)} (gate por mic: ${duoGate1 && duoGate2 ? "sí" : "no"})`);
    return await getAudioController().encodeWavToBlob(rendered);
  } finally {
    if (typeof decodeCtx.close === "function") {
      try { await decodeCtx.close(); } catch (e) {}
    }
  }
}

let karaokePreviewUrl = null;
let karaokeMixUrl = null;
let karaokeMonitorOn = false;

function revokePreviewUrl() {
  if (karaokePreviewUrl) {
    // Pausar antes de revocar: si el <audio> seguía reproduciendo la vista
    // previa, revocar el blob a mitad de reproducción deja el elemento con un
    // src inválido y puede disparar un error espurio al publicar la siguiente.
    const voicePlayer = $("karaokeVoicePlayer");
    if (voicePlayer) {
      try { voicePlayer.pause(); } catch (e) {}
    }
    try { URL.revokeObjectURL(karaokePreviewUrl); } catch (e) {}
    karaokePreviewUrl = null;
  }
}

// Cadena de limpieza de voz compartida por la vista previa y mixKaraoke:
// paso-alto 90 Hz (retumbos) + anti-"tubo" (recorte de las reflexiones de
// cuarto a 300 Hz, que es lo que hace sonar hueca la voz, + presencia a
// 3.5 kHz). Devuelve el último nodo para que el llamador encadene lo que
// siga (gate/compresor).
function buildVoiceCleanupChain(ctx, sourceNode) {
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 90;
  hp.Q.value = 0.707; // Butterworth: sin resonancia en la esquina
  const deBox = ctx.createBiquadFilter();
  deBox.type = "peaking";
  deBox.frequency.value = 280;
  deBox.Q.value = 0.7; // ancho y suave: un corte angosto deja la voz delgada/hueca
  deBox.gain.value = -3.5;
  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = 3500;
  presence.Q.value = 1;
  presence.gain.value = 2;
  sourceNode.connect(hp);
  hp.connect(deBox);
  deBox.connect(presence);
  return presence;
}

// Construye el grafo de la vista previa (normalización + EQ + nivel) y lo
// renderiza. `withGate` exige que loadVocalGateProcessor ya haya resuelto
// sobre `ctx`.
function renderVoicePreview(ctx, decoded, withGate) {
  const src = ctx.createBufferSource();
  src.buffer = decoded;
  // Ganancia estática antes del EQ/gate (igual que en la mezcla): sin AGC el
  // nivel crudo depende del micrófono y el gate necesita un rango fijo.
  const norm = ctx.createGain();
  norm.gain.value = computeVoiceNormGain(decoded);
  src.connect(norm);
  const tail = buildVoiceCleanupChain(ctx, norm);
  const previewLevel = ctx.createGain();
  previewLevel.gain.value = 0.55; // mismo nivel que VOICE_LEVEL en mixKaraoke
  if (withGate) {
    const gate = createVocalGateNode(ctx, decoded.numberOfChannels);
    tail.connect(gate);
    gate.connect(previewLevel);
  } else {
    tail.connect(previewLevel);
  }
  previewLevel.connect(ctx.destination);
  src.start(0);
  return ctx.startRendering();
}

// Aplica la cadena anti-tubo + normalización estática + vocal-gate a un blob de
// voz para la vista previa. La normalización es la MISMA que usa mixKaraoke, y
// al final se aplica el mismo nivel de escucha (0.55): así "voz sola" suena al
// nivel que tendrá en la mezcla y el AGC puede quedar apagado.
// Si algo falla, el llamador usa el blob crudo.
async function applyVoiceCleanupToBlob(blob) {
  const arrBuf = await blob.arrayBuffer();
  const probeCtx = new OfflineAudioContext(1, 1, 44100);
  const decoded = await probeCtx.decodeAudioData(arrBuf);

  // El gate se intenta en SU PROPIO contexto. Si addModule no resuelve (CSP,
  // Safari, red), el timeout rechaza pero el addModule sigue pendiente y
  // startRendering() de ESE contexto puede no terminar nunca. Por eso el
  // fallback sin gate se renderiza en un contexto NUEVO, sin addModule.
  let rendered = null;
  const gateCtx = new OfflineAudioContext(
    decoded.numberOfChannels,
    decoded.length,
    decoded.sampleRate
  );
  try {
    // 4 s: la vista previa es interactiva. Si el worklet no está listo, es
    // mejor escucharla sin gate que dejar el player vacío 15 s.
    await loadVocalGateProcessor(gateCtx, 4000);
    rendered = await renderVoicePreview(gateCtx, decoded, true);
  } catch (gateErr) {
    console.warn("Vista previa sin vocal-gate (se limpia solo con EQ):", gateErr);
  }

  if (!rendered) {
    const fallbackCtx = new OfflineAudioContext(
      decoded.numberOfChannels,
      decoded.length,
      decoded.sampleRate
    );
    rendered = await renderVoicePreview(fallbackCtx, decoded, false);
  }

  // Seguro estático: si la toma venía muy picuda (un grito), el ×norm puede
  // dejar picos por encima de 0 dBFS. Se escala una vez, sin limitador.
  const peak = peakOfBuffer(rendered);
  if (peak > 0.89) applyStaticGain(rendered, 0.89 / peak);
  return await getAudioController().encodeWavToBlob(rendered);
}

// Secuencia para que una publicación vieja (que termine después de una más
// reciente) no pise la vista previa vigente.
let previewCleanupSeq = 0;

async function publishVoicePreview(blob, enableMix = true) {
  revokePreviewUrl();
  const mixBtn = $("karaokeMixBtn");
  if (mixBtn) mixBtn.disabled = !enableMix;
  const voicePlayer = $("karaokeVoicePlayer");
  if (!voicePlayer) return;
  const mySeq = ++previewCleanupSeq;
  // La vista previa (voz sola) antes salía en crudo y sonaba hueca/"tubo";
  // ahora pasa por la MISMA cadena anti-tubo que mixKaraoke.
  let previewBlob = blob;
  try {
    previewBlob = await applyVoiceCleanupToBlob(blob);
  } catch (e) {
    console.warn("Vista previa sin limpieza anti-tubo (se usa el blob crudo):", e);
  }
  if (mySeq !== previewCleanupSeq) return; // ya hay una publicación más reciente
  try {
    karaokePreviewUrl = URL.createObjectURL(previewBlob);
    voicePlayer.src = karaokePreviewUrl;
    voicePlayer.controls = true;
    // Registrar el reproductor para que cleanupTab lo pause aunque la vista
    // previa siga sonando al cambiar de pestaña.
    registerAudio(voicePlayer);
  } catch (e) {
    console.warn("No se pudo publicar la vista previa de voz:", e);
  }
}

// Descarta la toma anterior (blob, vista previa y mezcla) al cargar otro tema o
// iniciar una grabación nueva. Sin esto, una vista previa en vuelo podía
// publicarse DESPUÉS del nuevo arranque y pisar la toma nueva; y al cambiar de
// karaoke, "Mezclar" podía usar la voz vieja con la pista nueva.
function discardKaraokeVoicePreview() {
  previewCleanupSeq++; // invalida cualquier publishVoicePreview en vuelo
  revokePreviewUrl();
  const voicePlayer = $("karaokeVoicePlayer");
  if (voicePlayer) {
    try { voicePlayer.pause(); } catch (e) {}
    voicePlayer.removeAttribute("src");
    try { voicePlayer.load(); } catch (e) {}
  }
  karaokeChunks = [];
  karaokeChunks2 = [];
  karaokeRecordedBlob = null;
  karaokeRecordedBlob2 = null;
  karaokeDuoP2Active = false;
  karaokeDuoCombined = false;
  clearFinalizeWatchdog();
  const mixBtn = $("karaokeMixBtn");
  if (mixBtn) mixBtn.disabled = true;
  clearMixResult();
}

function duoStatus(text) {
  console.log(text);
  const statusEl = $("karaokeStatus");
  if (statusEl) statusEl.textContent = text;
}

function clearFinalizeWatchdog() {
  if (karaokeFinalizeTimeout) {
    clearTimeout(karaokeFinalizeTimeout);
    karaokeFinalizeTimeout = null;
  }
}

// En dúo, la vista previa final se publica cuando AMBOS recorders entregaron
// su blob; ahí se combinan con balance automático y ese combinado es lo que
// luego usa mixKaraoke. Si P2 nunca arrancó, se publica P1 para no perderlo.
async function tryFinalizeDuoVoice() {
  if (!karaokeDuoSplitMode) return;
  if (karaokeMediaRecorder || karaokeMediaRecorder2) return;
  if (karaokeDuoCombined) return;
  // Dúo parcial: si solo llegó P2, publicarla como fallback con aviso.
  if (!karaokeRecordedBlob && karaokeRecordedBlob2) {
    clearFinalizeWatchdog();
    karaokeRecordedBlob = karaokeRecordedBlob2;
    karaokeDuoCombined = true;
    duoStatus(`⚠️ Solo llegó la voz P2 (${karaokeRecordedBlob2.size} bytes). Revisa el mic 1 en Config. Escúchala abajo.`);
    publishVoicePreview(karaokeRecordedBlob2);
    releaseKaraokeCaptureStreams();
    return;
  }
  if (!karaokeRecordedBlob) return;
  if (!karaokeDuoP2Active || !karaokeRecordedBlob2) {
    // P2 no aportó audio: se publica P1 con aviso en vez de silencio total.
    clearFinalizeWatchdog();
    karaokeDuoCombined = true;
    duoStatus(`⚠️ Solo llegó la voz P1 (${karaokeRecordedBlob.size} bytes). Revisa el mic 2 en Config. Escúchala abajo.`);
    publishVoicePreview(karaokeRecordedBlob);
    releaseKaraokeCaptureStreams();
    return;
  }
  try {
    const combinado = await combineDuoVoiceBlobs(karaokeRecordedBlob, karaokeRecordedBlob2);
    karaokeRecordedBlob = combinado;
    karaokeDuoCombined = true;
    clearFinalizeWatchdog();
    duoStatus(`✅ Dúo listo: P1+P2 combinadas (${combinado.size} bytes). Escucha tu voz abajo.`);
    publishVoicePreview(combinado);
  } catch (err) {
    console.error("No se pudieron combinar las voces del dúo:", err);
    karaokeDuoCombined = true;
    clearFinalizeWatchdog();
    duoStatus(`⚠️ No se pudieron combinar; se publica la voz P1 (${karaokeRecordedBlob.size} bytes).`);
    publishVoicePreview(karaokeRecordedBlob);
  }
  releaseKaraokeCaptureStreams();
}

// Watchdog: si tras Detener un onstop no llega (navegador/timing), publicar
// lo que haya en vez de dejar al usuario sin voz y sin mensaje.
function scheduleFinalizeWatchdog() {
  clearFinalizeWatchdog();
  if (!karaokeDuoSplitMode) return;
  karaokeFinalizeTimeout = setTimeout(() => {
    karaokeFinalizeTimeout = null;
    if (karaokeDuoCombined) return;
    if (karaokeMediaRecorder || karaokeMediaRecorder2) return;
    if (karaokeRecordedBlob && !karaokeRecordedBlob2) {
      karaokeDuoCombined = true;
      duoStatus(`⚠️ Solo llegó la voz P1 (${karaokeRecordedBlob.size} bytes). Escúchala abajo; revisa el mic 2.`);
      publishVoicePreview(karaokeRecordedBlob);
      releaseKaraokeCaptureStreams();
    } else if (!karaokeRecordedBlob && karaokeRecordedBlob2) {
      karaokeDuoCombined = true;
      karaokeRecordedBlob = karaokeRecordedBlob2;
      duoStatus(`⚠️ Solo llegó la voz P2 (${karaokeRecordedBlob2.size} bytes). Escúchala abajo; revisa el mic 1.`);
      publishVoicePreview(karaokeRecordedBlob2);
      releaseKaraokeCaptureStreams();
    } else if (!karaokeRecordedBlob) {
      duoStatus("❌ No llegó ninguna voz (0 chunks). Abre F12 → Consola, filtra 🎤 y envíame lo que salga.");
      releaseKaraokeCaptureStreams();
    }
  }, 8000);
}

function logStreamInfo(tag, stream) {
  try {
    const tracks = (stream?.getAudioTracks() || []).map(t => ({
      label: t.label, readyState: t.readyState, muted: t.muted, enabled: t.enabled
    }));
    console.log(`🎤 ${tag}:`, JSON.stringify(tracks));
  } catch (e) {
    console.warn(`🎤 ${tag}: no se pudo inspeccionar el stream.`);
  }
}

function setKaraokeStartEnabled(habilitado) {
  const b = $("karaokeStartBtn");
  if (b) b.disabled = !habilitado;
}

function abortKaraokeStartError() {
  const e = new Error("Inicio de grabación abortado (cambiaste de pestaña).");
  e.karaokeAbort = true;
  return e;
}

export async function startKaraokeRecording() {
  // FIX: declarado FUERA del try para que el catch pueda usarlo sin
  // ReferenceError (rompía la limpieza cuando getUserMedia fallaba).
  let track = null;
  try {
    track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
    if (!track || !track.src) {
      toast("Primero selecciona un karaoke desde la Biblioteca.", "warn");
      return;
    }

    // FIX #9/#14: sesión de inicio + muerte de la cadena rAF anterior.
    ++karaokeStartSession;
    const sesionInicio = karaokeStartSession;
    karaokeLoopSession++;
    if (karaokePitchLoopRafId) {
      cancelAnimationFrame(karaokePitchLoopRafId);
      karaokePitchLoopRafId = null;
    }
    // FIX #9: mientras arranca/graba, "Iniciar" queda deshabilitado (evita el
    // doble clic que descartaba la toma en curso y duplicaba el bucle).
    setKaraokeStartEnabled(false);
    karaokeStarting = true;

    if (karaokeMediaRecorder && karaokeMediaRecorder.state !== "inactive") {
      // FIX #18: este recorder queda descartado (nueva sesión). Al no ser ya
      // la sesión actual, su onstop no debe publicar blob ni tocar streams.
      karaokeMediaRecorder.onstop = null;
      try { karaokeMediaRecorder.stop(); } catch (e) {}
    }
    if (karaokeMediaRecorder2 && karaokeMediaRecorder2.state !== "inactive") {
      karaokeMediaRecorder2.onstop = null;
      try { karaokeMediaRecorder2.stop(); } catch (e) {}
    }
    karaokeMediaRecorder2 = null;
    // Invalida la toma anterior completa: blob, preview en vuelo y mezcla.
    discardKaraokeVoicePreview();
    resetBlobReadyPromise();
    scoreData = { P1: [], P2: [] };
    pitchHistory = [];
    pitchHistoryP1 = [];
    pitchHistoryP2 = [];
    // Sin este reinicio, la primera toma después de otra arrancaba con el
    // último pitch válido y el punto aparecía en la nota anterior.
    karaokePitchP1 = -1;
    karaokePitchP2 = -1;
    resetPitchSmoothing();
    resetMicLevelBars();
    const scoreBoxAtStart = $("karaokeScore");
    if (scoreBoxAtStart) { scoreBoxAtStart.innerHTML = ""; scoreBoxAtStart.style.display = "none"; }

    // Durante una grabación nueva no hay voz lista; se habilita "Mezclar"
    // recién cuando el onstop construye el blob (FIX #18).
    const mixBtnAtStart = $("karaokeMixBtn");
    if (mixBtnAtStart) mixBtnAtStart.disabled = true;

    if (karaokePitchDetectionAudioCtx) {
      try { karaokePitchDetectionAudioCtx.close(); } catch (e) {}
      karaokePitchDetectionAudioCtx = null;
    }
    karaokePitchDetectionAnalyser = null;
    karaokeSplitAnalyser2 = null;
    if (karaokeStream) { karaokeStream.getTracks().forEach(t => t.stop()); karaokeStream = null; }
    if (karaokeStream2) { karaokeStream2.getTracks().forEach(t => t.stop()); karaokeStream2 = null; }

    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;

    // FIX (K1): reproducir la pista ANTES de pedir el micrófono, dentro del
    // gesto del usuario (click). Llamarlo después de `getUserMedia` solía
    // provocar NotAllowedError de autoplay y la pista quedaba muda. El priming
    // se hace MUTEADO y luego se pausa + reset a 0: los recorders arrancan ya
    // con el tiempo de la pista en 0 cuando el bucle del primer frame arranca.
    let trackPlaybackFailed = false;
    try {
      track.volume = 0;
      await track.play();
      track.pause();
      track.currentTime = 0;
      track.volume = 0.5;
    } catch (e) {
      trackPlaybackFailed = true;
      console.warn("No se pudo reproducir la pista:", e);
    }
    if (sesionInicio !== karaokeStartSession) throw abortKaraokeStartError();

    karaokePitchDetectionAudioCtx = new AudioContextCtor();
    if (karaokePitchDetectionAudioCtx.state === "suspended") {
      await karaokePitchDetectionAudioCtx.resume();
    }
    if (sesionInicio !== karaokeStartSession) throw abortKaraokeStartError();

    const micCount = getMicCount();
    const mic1 = getSelectedMicId(1);
    // El mic 2 solo se abre si Config está en 2 cantantes o si el Modo Dúo
    // Split está activo. Antes se abría siempre que hubiera un dispositivo
    // guardado, aunque Config dijera "1 Cantante".
    const mic2 = (karaokeDuoSplitMode || micCount === "2") ? getSelectedMicId(2) : null;
    const mic2SinSplit = micCount === "2" && !karaokeDuoSplitMode && !!mic2;

    // En dúo hay que elegir dos micrófonos distintos en Config. Con el mismo
    // hardware (típico con jacks 3.5 compartidos) el segundo getUserMedia
    // falla o devuelve el mismo dispositivo duplicado.
    if (karaokeDuoSplitMode && mic1 && mic2 && mic1 === mic2) {
      if (track) { try { track.pause(); } catch (e) {} }
      try { karaokePitchDetectionAudioCtx && await karaokePitchDetectionAudioCtx.close(); } catch (e) {}
      karaokePitchDetectionAudioCtx = null;
      const statusEl = $("karaokeStatus");
      if (statusEl) statusEl.textContent = "⚠️ Elige dos micrófonos distintos en Config (Mic 1 ≠ Mic 2) para el dúo.";
      alert("⚠️ Para el dúo elige dos micrófonos distintos en Config (Mic 1 ≠ Mic 2).");
      karaokeStarting = false;
      karaokeRecordingActive = false;
      setKaraokeStartEnabled(true);
      return;
    }

    const mic1Result = await requestMicStream(mic1);
    if (mic1Result.error) {
      // C4: sin mic se aborta el arranque; el catch de abajo hace la limpieza.
      throw mic1Result.error;
    }
    karaokeStream = mic1Result.stream;
    logStreamInfo("Mic 1 abierto", karaokeStream);
    if (sesionInicio !== karaokeStartSession) throw abortKaraokeStartError();

    // Con 2 cantantes, el mic 2 se mezcla en la grabación aunque el Modo Dúo
    // Split esté apagado. En ese caso se avisa abajo de que solo se dibuja el
    // Mic 1, para que el usuario no crea que el segundo cantante desapareció.
    if (mic2) {
      try {
        const mic2Result = await requestMicStream(mic2);
        if (mic2Result.error) throw mic2Result.error;
        karaokeStream2 = mic2Result.stream;
        logStreamInfo("Mic 2 abierto", karaokeStream2);
        if (sesionInicio !== karaokeStartSession) throw abortKaraokeStartError();

        // En dúo, verificar que no sean el mismo dispositivo (p.ej. jack 3.5
        // compartido devolvería el mismo mic dos veces).
        if (karaokeDuoSplitMode) {
          const label1 = karaokeStream.getAudioTracks()[0]?.label || "";
          const label2 = karaokeStream2.getAudioTracks()[0]?.label || "";
          if (label1 && label2 && label1 === label2) {
            console.error("🎤🎤 Mic 1 y Mic 2 son el mismo dispositivo:", label1);
            if (karaokeStream) { karaokeStream.getTracks().forEach(t => t.stop()); karaokeStream = null; }
            if (karaokeStream2) { karaokeStream2.getTracks().forEach(t => t.stop()); karaokeStream2 = null; }
            if (track) { try { track.pause(); } catch (e) {} }
            try { karaokePitchDetectionAudioCtx && await karaokePitchDetectionAudioCtx.close(); } catch (e) {}
            karaokePitchDetectionAudioCtx = null;
            karaokePitchDetectionAnalyser = null;
            karaokeSplitAnalyser2 = null;
            const statusEl = $("karaokeStatus");
            if (statusEl) statusEl.textContent = "⚠️ Ambos mics abrieron el mismo dispositivo. Usa dos micrófonos distintos en Config.";
            alert("⚠️ Mic 1 y Mic 2 abrieron el MISMO dispositivo (" + label1 + "). Para el dúo necesitas dos micrófonos distintos.");
            karaokeStarting = false;
            karaokeRecordingActive = false;
            setKaraokeStartEnabled(true);
            return;
          }
        }
      } catch (err2) {
        // Aborto por cambio de pestaña: no es un fallo del micrófono.
        if (err2 && err2.karaokeAbort) throw err2;
        console.error("No se pudo abrir el segundo micrófono:", err2);

        // En dúo el mic 2 es obligatorio: se aborta como antes.
        if (karaokeDuoSplitMode) {
          if (karaokeStream) { karaokeStream.getTracks().forEach(t => t.stop()); karaokeStream = null; }
          if (track) { try { track.pause(); } catch (e) {} }
          try { karaokePitchDetectionAudioCtx && await karaokePitchDetectionAudioCtx.close(); } catch (e) {}
          karaokePitchDetectionAudioCtx = null;
          const statusEl = $("karaokeStatus");
          if (statusEl) statusEl.textContent = "❌ No se pudo abrir el micrófono 2. Revisa Config y los permisos.";
          alert("❌ No se pudo abrir el micrófono 2. Revisa en Config que esté conectado y permitido.");
          karaokeStarting = false;
          karaokeRecordingActive = false;
          setKaraokeStartEnabled(true);
          return;
        }

        // Modo solista: el mic 2 es opcional. Si falla, se sigue grabando con
        // el mic 1 en vez de abortar toda la toma.
        if (karaokeStream2) {
          karaokeStream2.getTracks().forEach(t => t.stop());
          karaokeStream2 = null;
        }
        const statusEl = $("karaokeStatus");
        if (statusEl) statusEl.textContent = "⚠️ Mic 2 no disponible: se graba solo con el Mic 1.";
        toast("⚠️ Mic 2 no disponible. Se graba solo con el Mic 1.", "warn");
      }
    }

    const source1 = karaokePitchDetectionAudioCtx.createMediaStreamSource(karaokeStream);

    // Si no es dúo pero hay mic 2, mezclar ambos streams en uno para grabar
    // las dos voces en un solo archivo (cantar dos personas sobre una pista).
    let streamParaGrabar = karaokeStream;
    if (!karaokeDuoSplitMode && karaokeStream2) {
      const mixerDest = karaokePitchDetectionAudioCtx.createMediaStreamDestination();
      source1.connect(mixerDest);
      const src2 = karaokePitchDetectionAudioCtx.createMediaStreamSource(karaokeStream2);
      src2.connect(mixerDest);
      streamParaGrabar = mixerDest.stream;
      console.log("🎤🎤 Mic 1 + Mic 2 mezclados en una sola voz (modo no dúo).");
    }

    // El micrófono se usa SOLO para análisis (pitch) y grabación.
    // NUNCA se conecta al altavoz: así no se escucha la voz del usuario mientras canta.
    // La voz se graba en crudo y se reproduce después para que el usuario la evalúe.
    karaokePitchDetectionAnalyser = karaokePitchDetectionAudioCtx.createAnalyser();
    karaokePitchDetectionAnalyser.fftSize = 2048;
    // El pitch/dot solo reaccionaba gritando porque la señal cruda queda bajo
    // el umbral RMS de detectPitch. Ganancia x3 SOLO en análisis (la
    // grabación sigue en crudo); con AGC del mic suele bastar, esto ayuda a
    // mics flojos sin tocar lo grabado.
    const pitchInputGain = karaokePitchDetectionAudioCtx.createGain();
    pitchInputGain.gain.value = 3;
    source1.connect(pitchInputGain);
    pitchInputGain.connect(karaokePitchDetectionAnalyser);

    if (karaokeDuoSplitMode && karaokeStream2) {
      const source2 = karaokePitchDetectionAudioCtx.createMediaStreamSource(karaokeStream2);
      karaokeSplitAnalyser2 = karaokePitchDetectionAudioCtx.createAnalyser();
      karaokeSplitAnalyser2.fftSize = 2048;
      const pitchInputGain2 = karaokePitchDetectionAudioCtx.createGain();
      pitchInputGain2.gain.value = 3;
      source2.connect(pitchInputGain2);
      pitchInputGain2.connect(karaokeSplitAnalyser2);
    }

    // Monitoreo opcional (apagado por defecto): escucharse mientras se canta.
    // Voz con compresor para que vaya al frente sin picos que acoplen, y la
    // pista se atenúa un poco para dejarle espacio. Con altavoces puede haber
    // acople: se recomiendan audífonos. Los nodos mueren con el AudioContext.
    const monitorChk = $("karaokeMonitorChk");
    karaokeMonitorOn = !!(monitorChk && monitorChk.checked);
    if (karaokeMonitorOn) {
      // Volumen elegido por el usuario (0-100). El compresor doma los picos.
      const volEl = $("karaokeMonitorVol");
      const volParsed = volEl ? parseInt(volEl.value || "80", 10) : 80;
      const monitorVol = Math.max(0, Math.min(100, Number.isFinite(volParsed) ? volParsed : 80)) / 100;
      const wireMonitor = (src) => {
        const comp = karaokePitchDetectionAudioCtx.createDynamicsCompressor();
        comp.threshold.value = -16;
        comp.knee.value = 6;
        comp.ratio.value = 6;
        comp.attack.value = 0.003;
        comp.release.value = 0.2;
        const monitorGain = karaokePitchDetectionAudioCtx.createGain();
        monitorGain.gain.value = monitorVol;
        src.connect(comp);
        comp.connect(monitorGain);
        monitorGain.connect(karaokePitchDetectionAudioCtx.destination);
      };
      wireMonitor(source1);
      if (karaokeStream2) {
        try {
          wireMonitor(karaokePitchDetectionAudioCtx.createMediaStreamSource(karaokeStream2));
        } catch (e) {
          console.warn("No se pudo monitorear el mic 2:", e);
        }
      }
      if (track) track.volume = 0.35;
      console.log("🎧 Monitoreo activado: te escuchas mientras cantas (usa audífonos).");
    }

    karaokeAudioController = getAudioController();

    try {
      // FIX #18: chunks POR SESIÓN. Si un recorder viejo (p.ej. de un
      // "Volver a intentar") dispara su onstop DESPUÉS de iniciar una sesión
      // nueva, no debe leer ni mezclarse con los chunks de la sesión nueva.
      karaokeChunks = [];
      karaokeChunks2 = [];
      karaokeRecordedBlob2 = null;
      karaokeDuoP2Active = false;
      karaokeDuoCombined = false;
      const sessionChunks = karaokeChunks;
      karaokeMediaRecorder = new MediaRecorder(streamParaGrabar);
      window.karaokeMediaRecorder = karaokeMediaRecorder;
      const recorder = karaokeMediaRecorder;
      karaokeMediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) sessionChunks.push(e.data);
      };
      karaokeMediaRecorder.onerror = (e) => {
        console.error("🎤 Error en MediaRecorder P1:", e?.error || e);
      };
      karaokeMediaRecorder.onstop = () => {
        // FIX #18: el blob de la voz solo está completo AQUÍ (evento async
        // tras stop()). Por eso liberamos los tracks del micrófono en este
        // punto y NO en stopKaraokeRecording(): si se paran antes, Chrome
        // puede entregar un chunk final vacío y la voz "no se graba"
        // (karaokeRecordedBlob queda null → "primero canta").
        // Solo actúa si ESTE recorder sigue siendo el actual (un onstop
        // tardío de un "Volver a intentar" no debe pisar la sesión nueva).
        if (karaokeMediaRecorder !== recorder) return;
        if (sessionChunks.length) {
          karaokeRecordedBlob = new Blob(sessionChunks, { type: recorder.mimeType || "audio/webm" });
          console.log("🎤 Voz P1 finalizada:", sessionChunks.length, "chunks,", karaokeRecordedBlob.size, "bytes, mime:", recorder.mimeType || "audio/webm");
          if (karaokeBlobReadyResolve) { karaokeBlobReadyResolve(); karaokeBlobReadyResolve = null; }
          if (!karaokeDuoSplitMode) {
            publishVoicePreview(karaokeRecordedBlob);
            releaseKaraokeCaptureStreams();
          } else {
            // Vista previa temporal de P1 (sin habilitar Mezclar): si P2
            // falla, el usuario al menos escucha esta voz con su aviso.
            publishVoicePreview(karaokeRecordedBlob, false);
            const statusEl = $("karaokeStatus");
            if (statusEl) statusEl.textContent = "🎤 Voz P1 lista… esperando la voz P2 para combinar.";
            tryFinalizeDuoVoice();
          }
        } else {
          console.warn("🎤 No se capturaron chunks de voz P1 (grabación muy corta o chunk final vacío).");
        }
        karaokeMediaRecorder = null;
        window.karaokeMediaRecorder = null;
        if (!karaokeDuoSplitMode) releaseKaraokeCaptureStreams();
        else tryFinalizeDuoVoice();
      };
      // timeslice: entrega los chunks en intervalos; si el chunk final se
      // perdiera por cualquier razón, la grabación conserva los anteriores.
      karaokeMediaRecorder.start(500);

      // Dúo: recorder independiente para el mic 2. Cada mic se codifica con
      // su propio reloj (USB, 3.5mm o mixto) y se combinan al final con
      // balance automático; así ningún mic queda fuera de la mezcla.
      // Va en try/catch PROPIO: si P2 falla al construir, P1 sigue grabando
      // y al final se publica P1 con aviso (nunca silencio total).
      if (karaokeDuoSplitMode && karaokeStream2) {
        try {
          const liveTracks = karaokeStream2.getAudioTracks().filter(t => t.readyState === "live");
          if (!liveTracks.length) throw new Error("El stream del mic 2 no tiene pistas de audio activas.");
          karaokeMediaRecorder2 = new MediaRecorder(karaokeStream2);
          const recorderB = karaokeMediaRecorder2;
          const sessionChunksB = karaokeChunks2;
          karaokeMediaRecorder2.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) sessionChunksB.push(e.data);
          };
          karaokeMediaRecorder2.onerror = (e) => {
            console.error("🎤 Error en MediaRecorder P2:", e?.error || e);
          };
          karaokeMediaRecorder2.onstop = () => {
            if (karaokeMediaRecorder2 !== recorderB) return;
            if (sessionChunksB.length) {
              karaokeRecordedBlob2 = new Blob(sessionChunksB, { type: recorderB.mimeType || "audio/webm" });
              console.log("🎤 Voz P2 finalizada:", sessionChunksB.length, "chunks,", karaokeRecordedBlob2.size, "bytes, mime:", recorderB.mimeType || "audio/webm");
            } else {
              console.warn("🎤 No se capturaron chunks de voz P2.");
            }
            karaokeMediaRecorder2 = null;
            tryFinalizeDuoVoice();
          };
          karaokeMediaRecorder2.start(500);
          karaokeDuoP2Active = true;
        } catch (errRec2) {
          console.error("🎤 No se pudo grabar el mic 2, se continúa solo con P1:", errRec2);
          karaokeMediaRecorder2 = null;
          karaokeDuoP2Active = false;
          const statusEl = $("karaokeStatus");
          if (statusEl) statusEl.textContent = "⚠️ El mic 2 no pudo grabarse; se graba solo P1. Revisa Config.";
        }
      }
    } catch (e) {
      console.warn("MediaRecorder no disponible en este navegador:", e);
      karaokeMediaRecorder = null;
      karaokeMediaRecorder2 = null;
      karaokeDuoP2Active = false;
      window.karaokeMediaRecorder = null;
      // Sin recorder no hay toma: abortar el arranque. Antes seguía, mostraba
      // "¡Grabando!" y la pista sonaba, pero la voz no se guardaba.
      throw new Error("El navegador no pudo iniciar la grabación de voz (MediaRecorder).");
    }

    if (sesionInicio !== karaokeStartSession) throw abortKaraokeStartError();

    // FIX (K1): con los recorders ya arrancados, la pista arranca en 0 y se
    // reproduce desde el primer frame del bucle (el priming mudo la dejó
    // caliente; esto la lanza al punto de partida correcto).
    try {
      if (track) { track.pause(); track.currentTime = 0; }
      track.volume = 0.5;
      await track.play();
    } catch (e) {
      trackPlaybackFailed = true;
      console.warn("No se pudo reproducir la pista tras el inicio:", e);
    }

    if (trackPlaybackFailed) {
      const warnEl = $("karaokeStatus");
      if (warnEl) warnEl.textContent = "⚠️ La pista no pudo reproducirse (autoplay/CORS). Grabando la voz de todos modos.";
    }

    const duoIndicator = $("karaokeDuoIndicator");
    if (duoIndicator) {
      duoIndicator.style.display = karaokeDuoSplitMode ? "block" : "none";
    }
    const soloMicIndicator = $("karaokeSoloMicIndicator");
    if (soloMicIndicator) {
      soloMicIndicator.style.display = karaokeDuoSplitMode ? "none" : "block";
    }

    const statusEl = $("karaokeStatus");
    if (statusEl) {
      statusEl.textContent = karaokeDuoSplitMode
        ? "🎤🎤 ¡Grabando DÚO! Canta y sigue las notas."
        : "🎤 ¡Grabando! Canta y sigue las notas.";
    }
    if (mic2SinSplit && karaokeStream2) {
      toast("Mic 2 se graba, pero solo se dibuja el Mic 1. Activa Modo Dúo Split para ver ambas voces.", "info", 7000);
    }

    karaokeLoopBusy = false;
    karaokeStarting = false;
    karaokeRecordingActive = true;
    lastSongTime = -1; // reset seek detection
    // FIX #9: programar (no llamar en frío) para que la cadena respete el
    // token de sesión y un frame viejo en vuelo no duplique el loop.
    programarLoop(karaokeLoopSession);
  } catch (err) {
    const esAborto = !!(err && err.karaokeAbort);
    if (!esAborto) console.error("Error al iniciar karaoke:", err);
    const statusEl = $("karaokeStatus");
    if (!esAborto && statusEl) {
      statusEl.textContent = "❌ Error al iniciar: " + (err?.message || err);
    }
    if (karaokeStream) { karaokeStream.getTracks().forEach(t => t.stop()); karaokeStream = null; }
    if (karaokeStream2) { karaokeStream2.getTracks().forEach(t => t.stop()); karaokeStream2 = null; }
    if (track) { try { track.pause(); } catch (e) {} }
    // El AudioContext de análisis se creó antes de pedir el mic: cerrarlo
    // aquí para no dejarlo corriendo en segundo plano tras el fallo.
    if (karaokePitchDetectionAudioCtx) {
      try { await karaokePitchDetectionAudioCtx.close(); } catch (e) {}
      karaokePitchDetectionAudioCtx = null;
    }
    karaokePitchDetectionAnalyser = null;
    karaokeSplitAnalyser2 = null;
    karaokeStarting = false;
    karaokeRecordingActive = false;
    setKaraokeStartEnabled(true);
    if (esAborto) {
      // FIX #14: salir del tab a mitad del inicio NO es error de permisos:
      // limpieza en silencio (sin alert disparado desde otra pestaña).
      console.log("🧹 Inicio de grabación abortado: se salió de la pestaña Karaoke.");
      return;
    }
    alert("❌ No se pudo iniciar la grabación. Revisa que el micrófono esté permitido.");
  }
}

// FIX K6: se eliminó `startKaraokePitchDetection`. Era un punto de entrada
// muerto que arrancaba el bucle de detección SIN pasar por `startKaraokeRecording`
// (sin session token, sin recorder de voz, sin monitor), así que cualquier consumidor
// futuro arrancaba un rAF huérfano. El bucle solo debe arrancarse con la grabación.

// FIX #9: única puerta de encolado del bucle. El callback valida el token de
// sesión (las cadenas viejas mueren sin cancelAnimationFrame) y, si el frame
// anterior aún está en vuelo (await de detectPitch), reprograma en vez de
// soltar la cadena.
function programarLoop(sesion) {
  karaokePitchLoopRafId = requestAnimationFrame(() => {
    if (sesion !== karaokeLoopSession) return;
    if (karaokeLoopBusy) {
      programarLoop(sesion);
      return;
    }
    loop(sesion);
  });
}

async function loop(sesion = karaokeLoopSession) {
  if (sesion !== karaokeLoopSession) return;
  if (karaokeLoopBusy) return;
  karaokeLoopBusy = true;

  try {
    const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
    const currentTime = track ? track.currentTime : 0;
    const isRecording = !!((karaokeMediaRecorder && karaokeMediaRecorder.state === "recording") || (karaokeMediaRecorder2 && karaokeMediaRecorder2.state === "recording"));
    const trackEnded = !!(track && track.ended);
    // FIX #19: si el usuario "detiene la pista" (pausa o termina el audio),
    // hay que FINALIZAR la grabación aquí mismo. Antes solo se finalizaba en
    // `track.ended` o con el botón "Detener"; si la pista se pausaba de otra
    // forma, el MediaRecorder seguía en "recording" para siempre, nunca llegaba
    // el onstop y la voz jamás aparecía en el player (y "Mezclar" decía
    // "primero canta"). `currentTime > 0.15` evita detener por una pausa
    // momentánea del arranque (buffering) antes de que empiece a sonar.
    const trackPaused = !!(track && track.paused && !track.ended && track.currentTime > 0.15);
    // Solo se autofinaliza al TERMINAR la pista. Pausar para respirar ya no
    // mata la toma: se avisa una vez y la grabación sigue hasta Detener.
    const shouldFinalize = isRecording && trackEnded;
    if (isRecording && trackPaused && !track.dataset.pauseWarned) {
      track.dataset.pauseWarned = "1";
      toast("Pista en pausa: tu voz se sigue grabando. Pulsa Detener para terminar.", "warn", 5000);
    }
    if (!trackPaused && track) delete track.dataset.pauseWarned;

    // Detección de seek: si el tiempo salta más de 500ms, limpiar historial de pitch
    // para evitar diagonales falsas en el rastro.
    if (lastSongTime >= 0 && Math.abs(currentTime - lastSongTime) > 0.5) {
      pitchHistory = [];
      pitchHistoryP1 = [];
      pitchHistoryP2 = [];
      console.log(`🎤 Seek detectado (${lastSongTime.toFixed(2)}→${currentTime.toFixed(2)}): historial de pitch limpiado.`);
    }
    lastSongTime = currentTime;

    // Buffers reutilizados: antes se alocaba un Float32Array(2048) por frame
    // (~60/s) presionando al GC. Ahora corremos a 60fps fijos (sin loopTick)
    // porque detectPitch corre en worker y no satura el hilo principal.
    if (karaokePitchDetectionAnalyser && karaokePitchDetectionAudioCtx && karaokeAudioController) {
      try {
        const size = karaokePitchDetectionAnalyser.fftSize;
        if (!karaokePitchBuf1 || karaokePitchBuf1.length !== size) karaokePitchBuf1 = new Float32Array(size);
        karaokePitchDetectionAnalyser.getFloatTimeDomainData(karaokePitchBuf1);
        // Solo la copia de análisis: el AnalyserNode y la grabación siguen crudos.
        boostQuietPitchBuffer(karaokePitchBuf1);
        karaokePitchP1 = await karaokeAudioController.detectPitch(karaokePitchBuf1, karaokePitchDetectionAudioCtx.sampleRate);
      } catch (error) {
        console.error("Error detectando pitch P1 en karaoke:", error);
        karaokePitchP1 = -1;
      }
    }

    if (karaokeDuoSplitMode && karaokeSplitAnalyser2 && karaokePitchDetectionAudioCtx && karaokeAudioController) {
      try {
        const size2 = karaokeSplitAnalyser2.fftSize;
        if (!karaokePitchBuf2 || karaokePitchBuf2.length !== size2) karaokePitchBuf2 = new Float32Array(size2);
        karaokeSplitAnalyser2.getFloatTimeDomainData(karaokePitchBuf2);
        // Solo la copia de análisis: el AnalyserNode y la grabación siguen crudos.
        boostQuietPitchBuffer(karaokePitchBuf2);
        karaokePitchP2 = await karaokeAudioController.detectPitch(karaokePitchBuf2, karaokePitchDetectionAudioCtx.sampleRate);
      } catch (error) {
        karaokePitchP2 = -1;
      }
    }

    if (!karaokeDuoSplitMode) karaokePitchP2 = -1;

    if (karaokeDuoSplitMode) updateDuoLevels();
    else setBarWidth("karaokeMic1Level", karaokePitchDetectionAnalyser, "mic1", false);

    // Puntaje: solo mientras se graba (no en previsualización).
    if (karaokeRecordingActive) {
      accumulateScore("P1", currentTime, karaokePitchP1);
      if (karaokeDuoSplitMode) accumulateScore("P2", currentTime, karaokePitchP2);
    }

    drawKaraokeMonitor(currentTime, karaokePitchP1, karaokePitchP2);

    if (!isRecording || shouldFinalize) {
      karaokePitchLoopRafId = null;
      if (shouldFinalize) stopKaraokeRecording();
      return;
    }

    programarLoop(sesion);
  } finally {
    karaokeLoopBusy = false;
  }
}

// FIX #18: liberación idempotente de los streams del micrófono. Se invoca
// desde el onstop del MediaRecorder (una vez que el blob de la voz ya está
// finalizado) o inmediatamente cuando no hay recorder pendiente.
function releaseKaraokeCaptureStreams() {
  if (karaokeStream) {
    try { karaokeStream.getTracks().forEach(t => t.stop()); } catch (e) {}
    karaokeStream = null;
  }
  if (karaokeStream2) {
    try { karaokeStream2.getTracks().forEach(t => t.stop()); } catch (e) {}
    karaokeStream2 = null;
  }
  // El contexto se cierra aquí y no en stopKaraokeRecording(): el stream de
  // mezcla que alimenta al MediaRecorder le pertenece, así que solo es seguro
  // cerrarlo cuando el recorder ya entregó su chunk final (onstop).
  closeKaraokeAnalysisContext();
}

function closeKaraokeAnalysisContext() {
  if (karaokeAnalysisCloseTimer) {
    clearTimeout(karaokeAnalysisCloseTimer);
    karaokeAnalysisCloseTimer = null;
  }
  const ctx = karaokePitchDetectionAudioCtx;
  karaokePitchDetectionAudioCtx = null;
  karaokePitchDetectionAnalyser = null;
  karaokeSplitAnalyser2 = null;
  if (ctx && ctx.state !== "closed") {
    try {
      const cierre = ctx.close();
      if (cierre && typeof cierre.catch === "function") cierre.catch(() => {});
    } catch (e) {}
  }
}

// Respaldo: si ningún onstop llega (navegador colgado), liberar la captura y
// cerrar el contexto pasados 3 s. Captura las referencias de ESTA sesión para
// no tocar por error los recursos de una grabación nueva que haya empezado
// mientras el temporizador seguía pendiente.
function scheduleKaraokeAnalysisContextClose(ms = 3000) {
  if (karaokeAnalysisCloseTimer) clearTimeout(karaokeAnalysisCloseTimer);
  const ctx = karaokePitchDetectionAudioCtx;
  const streamA = karaokeStream;
  const streamB = karaokeStream2;
  karaokeAnalysisCloseTimer = setTimeout(() => {
    karaokeAnalysisCloseTimer = null;
    let liberado = false;

    if (ctx && karaokePitchDetectionAudioCtx === ctx) {
      karaokePitchDetectionAudioCtx = null;
      karaokePitchDetectionAnalyser = null;
      karaokeSplitAnalyser2 = null;
      if (ctx.state !== "closed") {
        try {
          const cierre = ctx.close();
          if (cierre && typeof cierre.catch === "function") cierre.catch(() => {});
        } catch (e) {}
      }
      liberado = true;
    }
    if (streamA && karaokeStream === streamA) {
      try { streamA.getTracks().forEach(t => t.stop()); } catch (e) {}
      karaokeStream = null;
      liberado = true;
    }
    if (streamB && karaokeStream2 === streamB) {
      try { streamB.getTracks().forEach(t => t.stop()); } catch (e) {}
      karaokeStream2 = null;
      liberado = true;
    }

    if (liberado) {
      console.warn("⚠️ onstop tardío: liberando captura de karaoke por timeout.");
    }
  }, ms);
}

export function stopKaraokeRecording() {
  // Sin grabación en curso ni voz lista no hay nada que detener: antes se
  // mostraba "Grabación detenida. Escucha tu voz abajo." en vacío.
  const recActiva = (karaokeMediaRecorder && karaokeMediaRecorder.state !== "inactive") ||
    (karaokeMediaRecorder2 && karaokeMediaRecorder2.state !== "inactive");
  if (!karaokeRecordingActive && !recActiva && !karaokeRecordedBlob) {
    toast("No hay grabación en curso.", "info");
    return;
  }
  // FIX #9: invalidar la sesión del bucle ANTES de cancelar: aunque el id
  // guardado apunte a un frame ya disparado (o a otra cadena), cualquier
  // callback pendiente muere en su próxima ejecución.
  karaokeLoopSession++;
  if (karaokePitchLoopRafId) {
    cancelAnimationFrame(karaokePitchLoopRafId);
    karaokePitchLoopRafId = null;
  }

  // Flags explícitos de stop pedido: leer `.state` DESPUÉS de stop() no es
  // fiable (varios navegadores ya reportan "inactive" en cuanto stop()
  // retorna) y liberaría los tracks del mic antes del onstop, truncando la
  // cola de la voz (el bug que el FIX #18 intentaba evitar).
  let pendingA = false;
  let pendingB = false;
  const recorder = karaokeMediaRecorder;
  if (recorder && recorder.state !== "inactive") {
    pendingA = true;
    try {
      recorder.stop();
    } catch (e) {
      pendingA = false;
      console.warn("No se pudo detener MediaRecorder:", e);
    }
  }
  const recorderB = karaokeMediaRecorder2;
  if (recorderB && recorderB.state !== "inactive") {
    pendingB = true;
    try {
      recorderB.stop();
    } catch (e) {
      pendingB = false;
      console.warn("No se pudo detener MediaRecorder P2:", e);
    }
  }
  window.karaokeMediaRecorder = null;

  // Si algún recorder está pending (stop() pedido), su onstop construirá el
  // blob Y liberará los tracks (FIX #18: no parar el mic antes de que el
  // blob finalice, o el chunk final llega vacío y la voz "no se graba").
  if (!pendingA && !pendingB) {
    releaseKaraokeCaptureStreams();
  } else {
    // En "2 mics no dúo" el MediaRecorder consume mixerDest.stream, que
    // pertenece a este AudioContext: cerrarlo ahora truncaría el chunk final.
    // Se cierra en releaseKaraokeCaptureStreams() al llegar el onstop; el
    // temporizador es el respaldo si ese onstop nunca llega.
    scheduleKaraokeAnalysisContextClose();
    if (karaokeDuoSplitMode) {
      // Watchdog por si algún onstop no llega: publica lo que haya.
      scheduleFinalizeWatchdog();
    }
  }

  karaokePitchDetectionAnalyser = null;
  karaokeSplitAnalyser2 = null;
  resetMicLevelBars();

  // NOTA: los streams del mic se liberan en releaseKaraokeCaptureStreams().
  // No parar los tracks aquí si el recorder está pending: ya lo comentamos
  // (FIX #18), parar antes del onstop pierde el blob final.

  // FIX #17: NO destruimos el singleton de audio controller aquí. El worker
  // se comparte con el afinador y otros módulos. Destruirlo rompería sus
  // promesas en vuelo y la próxima iteración de su bucle de detección.
  // El siguiente `getAudioController()` devolverá la misma instancia sana
  // (chequea `isTerminated` y solo recrea si es necesario).
  // Si en el futuro algún módulo realmente necesita un worker dedicado,
  // se debe refactorizar `audio-controller.js` a un pool, no a un singleton
  // global compartido.
  karaokeAudioController = null; // solo soltamos la referencia local

  karaokeLoopBusy = false;
  karaokeRecordingActive = false;
  lastSongTime = -1;

  const duoIndicator = $("karaokeDuoIndicator");
  if (duoIndicator) duoIndicator.style.display = "none";
  const soloMicIndicator = $("karaokeSoloMicIndicator");
  if (soloMicIndicator) soloMicIndicator.style.display = "none";

  const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
  if (track) {
    try { track.pause(); } catch (e) {}
    // Restaurar el volumen de la pista si el monitoreo lo había atenuado.
    if (karaokeMonitorOn) track.volume = 0.5;
  }
  karaokeMonitorOn = false;

  // Limpiar el punto/rastro: el timeupdate repinta con -1, pero el suavizado
  // conservaba el último pitch y dejaba el punto congelado tras detener.
  karaokePitchP1 = -1;
  karaokePitchP2 = -1;
  resetPitchSmoothing();
  drawKaraokeMonitor(track ? (track.currentTime || 0) : 0, -1, -1);

  const scoreTxt = renderScoreboard();
  const statusEl = $("karaokeStatus");
  if (statusEl) {
    statusEl.textContent = scoreTxt
      ? `⏹️ Grabación detenida. ${scoreTxt}. Escucha tu voz abajo.`
      : "⏹️ Grabación detenida. Escucha tu voz abajo.";
  }

  // El botón Mezclar se habilita en el onstop del recorder, cuando la voz ya
  // está construida (FIX #18). Aquí NO se habilita: si el blob aún no existe,
  // el usuario vería el aviso "primero canta" sin motivo.

  const startBtn = $("karaokeStartBtn");
  if (startBtn) startBtn.disabled = false;

  console.log("🛑 Grabación de karaoke detenida.");
}

// Limpieza al salir del tab: si hay grabación activa se finaliza (así el
// onstop publica la voz) y la pista se pausa. Sin esto, mic, pista, RAF y
// AudioContext seguían vivos en otras pestañas.
function clearMixResult() {
  const resultDiv = $("karaokeMixResult");
  // Pausar el audio de la mezcla antes de quitarlo del DOM: innerHTML = ""
  // no detiene por sí solo un <audio> que esté reproduciendo.
  if (resultDiv) {
    resultDiv.querySelectorAll("audio").forEach((audio) => {
      unregisterAudio(audio);
      try { audio.pause(); } catch (e) {}
      try { audio.currentTime = 0; } catch (e) {}
    });
  }
  if (karaokeMixUrl) {
    try { URL.revokeObjectURL(karaokeMixUrl); } catch (e) {}
    karaokeMixUrl = null;
  }
  if (resultDiv) resultDiv.innerHTML = "";
}

export function destroyKaraoke() {
  // FIX #14: invalidar cualquier start en vuelo (await de play/resume/mic):
  // si no, el inicio seguía adelante y quedaba grabando con la pestaña oculta
  // (LED de mic encendido sin UI para apagarlo).
  karaokeStartSession++;
  const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
  const recA = karaokeMediaRecorder && karaokeMediaRecorder.state !== "inactive";
  const recB = karaokeMediaRecorder2 && karaokeMediaRecorder2.state !== "inactive";
  if (karaokeRecordingActive || recA || recB) {
    console.log("🧹 Saliendo de karaoke a mitad de grabación: deteniendo.");
    stopKaraokeRecording();
  } else if (track && !track.paused) {
    try { track.pause(); } catch (e) {}
  }
  // Pausar la vista previa de voz sin borrar la toma: al volver a la pestaña
  // el reproductor y el botón "Mezclar" siguen disponibles.
  const voicePlayer = $("karaokeVoicePlayer");
  if (voicePlayer) {
    try { voicePlayer.pause(); } catch (e) {}
    try { voicePlayer.currentTime = 0; } catch (e) {}
  }
  clearMixResult();
}

export async function restartKaraokeRecording() {
  const track = $("karaokeTrack") || $("karaokeAudio") || $("trackPlayer");
  if (track) {
    try { track.pause(); } catch (e) {}
    track.currentTime = 0;
  }
  const voicePlayer = $("karaokeVoicePlayer");
  revokePreviewUrl();
  if (voicePlayer) voicePlayer.src = "";
  clearMixResult();
  karaokeChunks = [];
  karaokeChunks2 = [];
  karaokeRecordedBlob = null;
  karaokeRecordedBlob2 = null;
  karaokeDuoP2Active = false;
  karaokeDuoCombined = false;
  clearFinalizeWatchdog();

  const statusEl = $("karaokeStatus");
  if (statusEl) statusEl.textContent = "Estado: Reiniciando grabación...";

  await startKaraokeRecording();
}

let syncKaraokeLastLineIdx = -1;
let syncKaraokeLastWordIdx = -1;
let syncKaraokeLastWordEl = null;
let syncKaraokeLastLineEl = null;

export function syncKaraokeMonitor(currentTime) {
  // El teleprompter de letra se dibuja directamente en el canvas desde
  // drawKaraokeMonitor → drawLyricsBar(). Esta función se mantiene como
  // no-op para no tocar el DOM ni crear elementos innecesarios.
}


/**
 * Cuenta sílabas aproximadas en una palabra (español).
 * Usa grupos de vocales como proxy de sílabas.
 * @param {string} word
 * @returns {number}
 */
function countSyllables(word) {
  const cleaned = word.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  // Grupos de vocales (incluye diptongos/hiptongos como una sílaba)
  const matches = cleaned.match(/[aeiouáéíóúü]+/g);
  return matches ? matches.length : 1;
}

/**
 * Estima la duración de una palabra basada en sílabas, no en longitud de texto.
 * @param {Word} w
 * @param {number} totalSyllables
 * @param {number} lineDuration
 * @returns {number}
 */
function estimateWordDuration(w, totalSyllables, lineDuration) {
  const syl = countSyllables(w.word || w.text || "");
  // Mínimo 0.1s por sílaba, máximo proporcional
  const baseDur = Math.max(0.1, (syl / Math.max(1, totalSyllables)) * lineDuration);
  return baseDur;
}

function normalizeKaraokeSegments(rawSegments = []) {
  if (!Array.isArray(rawSegments)) return [];

  // Detectar si es una lista plana de palabras (con .word/.text y sin .words[])
  const isWordList = rawSegments.length > 0 &&
    rawSegments.every(item => item && typeof item === 'object' &&
      (item.word || item.text) &&
      !Array.isArray(item.words));

  if (isWordList) {
    const withTimes = rawSegments.every(item =>
      Number.isFinite(item.start) || Number.isFinite(item.startTime));
    if (withTimes) {
      return groupFlatWordsIntoSegments(rawSegments);
    }
    // Lista de palabras sin tiempos (p.ej. segmentarTextoPlano): agrupar por renglón
    return groupWordsByLineIntoSegments(rawSegments);
  }

  return rawSegments.map((seg) => {
    const rawWords = Array.isArray(seg.words) ? seg.words : [];

    const words = rawWords.map((w, wordIndex) => {
      const start = Number.isFinite(w.start)
        ? w.start
        : (Number.isFinite(w.startTime) ? w.startTime : 0);

      const nextWord = rawWords[wordIndex + 1];
      const end = Number.isFinite(w.end)
        ? w.end
        : (
            Number.isFinite(nextWord?.start)
              ? nextWord.start
              : Number.isFinite(nextWord?.startTime)
                ? nextWord.startTime
                : start + 0.35
          );

      return {
        word: w.word || w.text || "",
        text: w.text || w.word || "",
        start,
        end,
        midi: Number.isFinite(w.midi) ? w.midi : null,
        parte: w.parte || seg.parte || "P1"
      };
    });

    const segStart = Number.isFinite(seg.start)
      ? seg.start
      : (words[0]?.start ?? 0);

    const segEnd = Number.isFinite(seg.end)
      ? seg.end
      : (words[words.length - 1]?.end ?? segStart + 0.5);

    return {
      start: segStart,
      end: segEnd,
      text: seg.text || words.map(w => w.word).join(" "),
      parte: seg.parte || words[0]?.parte || "P1",
      midi: Number.isFinite(seg.midi)
        ? seg.midi
        : (Number.isFinite(words[0]?.midi) ? words[0].midi : 60),
      words
    };
  });
}

/**
 * Agrupa una lista plana de palabras SIN tiempos en segmentos por renglón.
 * Usa el campo `.renglon` (segmentarTextoPlano) para reconstruir las líneas;
 * si no existe, agrupa en bloques de MAX_LINE_WORDS palabras.
 */
function groupWordsByLineIntoSegments(flatWords) {
  if (!flatWords.length) return [];

  const MAX_LINE_WORDS = 10;
  const lines = [];
  let currentRenglon = null;
  let currentLine = null;

  const pushLine = () => {
    if (!currentLine || !currentLine.words.length) return;
    lines.push({
      renglon: currentLine.renglon,
      text: currentLine.words.map(w => w.word).join(" "),
      parte: currentLine.words[0].parte || "P1",
      midi: 60,
      words: currentLine.words.map(w => ({
        ...w,
        renglon: currentLine.renglon
      }))
    });
    currentLine = null;
  };

  flatWords.forEach((w) => {
    const text = (w.word || w.text || "").trim();
    if (!text) return;

    let renglon = null;
    if (w.renglon !== undefined && w.renglon !== null && String(w.renglon).trim() !== "") {
      renglon = Number(w.renglon);
      if (!Number.isFinite(renglon)) renglon = null;
    }

    if (!currentLine ||
        (renglon !== null && renglon !== currentRenglon) ||
        currentLine.words.length >= MAX_LINE_WORDS) {
      pushLine();
      currentRenglon = (renglon !== null) ? renglon : (currentRenglon ?? 0);
      currentLine = { renglon: currentRenglon, words: [] };
    }

    currentLine.words.push({
      word: text,
      text,
      start: null,
      end: null,
      midi: Number.isFinite(w.midi) ? w.midi : null,
      parte: w.parte || "P1"
    });
  });

  pushLine();

  return lines;
}

/**
 * Agrupa palabras en formato plano en segmentos de karaoke
 * Agrupa por proximidad temporal (gap > 1.5s = nuevo segmento) y por parte
 */
function groupFlatWordsIntoSegments(flatWords) {
  if (!flatWords.length) return [];
  
  // Normalizar palabras primero
  const normalizedWords = flatWords.map((w, idx) => ({
    word: w.word || w.text || "",
    text: w.text || w.word || "",
    start: Number.isFinite(w.start) ? w.start : (Number.isFinite(w.startTime) ? w.startTime : 0),
    end: Number.isFinite(w.end) ? w.end : null,
    midi: Number.isFinite(w.midi) ? w.midi : null,
    parte: w.parte || "P1",
    renglon: (w.renglon !== undefined && w.renglon !== null) ? w.renglon : null,
    originalIndex: idx
  })).sort((a, b) => a.start - b.start);
  
  // Calcular end para palabras que no lo tienen (basado en la siguiente palabra)
  for (let i = 0; i < normalizedWords.length; i++) {
    if (!Number.isFinite(normalizedWords[i].end)) {
      const nextWord = normalizedWords[i + 1];
      if (nextWord && Number.isFinite(nextWord.start)) {
        normalizedWords[i].end = nextWord.start;
      } else {
        normalizedWords[i].end = normalizedWords[i].start + 0.35;
      }
    }
  }
  
  // FIX: si ninguna palabra trae tiempo (start=0), repartirlas uniformemente
  // para que las barras no se amontonen en una línea continua.
  const hasRealStart = normalizedWords.some(w => (w.start || 0) !== 0);
  if (!hasRealStart && normalizedWords.length > 1) {
    const step = 0.5;
    normalizedWords.forEach((w, i) => {
      w.start = +(i * step).toFixed(3);
      w.end = +(w.start + 0.45).toFixed(3);
    });
  }
  
  // Agrupar en segmentos
  const segments = [];
  let currentSegment = {
    words: [normalizedWords[0]],
    parte: normalizedWords[0].parte,
    renglon: normalizedWords[0].renglon
  };
  
  for (let i = 1; i < normalizedWords.length; i++) {
    const word = normalizedWords[i];
    const prevWord = normalizedWords[i - 1];
    const gap = word.start - prevWord.end;
    const sameParte = word.parte === currentSegment.parte;
    const sameRenglon = (word.renglon === null || word.renglon === currentSegment.renglon);
    
    // Nuevo segmento si: gap grande (>1.5s), cambio de parte, cambio de renglón
    // o es la primera palabra.
    if (gap > 1.5 || !sameParte || !sameRenglon) {
      // Finalizar segmento actual
      segments.push(createSegmentFromWords(currentSegment.words));
      // Iniciar nuevo segmento
      currentSegment = {
        words: [word],
        parte: word.parte,
        renglon: word.renglon
      };
    } else {
      currentSegment.words.push(word);
    }
  }
  
  // Agregar el último segmento
  if (currentSegment.words.length > 0) {
    segments.push(createSegmentFromWords(currentSegment.words));
  }
  
  return segments;
}

function createSegmentFromWords(words) {
  if (!words.length) return null;
  
  const segStart = words[0].start;
  const segEnd = words[words.length - 1].end;
  const parte = words[0].parte;
  const renglon = words[0].renglon ?? null;
  const midi = words.find(w => Number.isFinite(w.midi))?.midi ?? 60;
  
  return {
    start: segStart,
    end: segEnd,
    text: words.map(w => w.word).join(" "),
    parte,
    renglon,
    midi,
    words: words.map(w => ({
      word: w.word,
      text: w.text,
      start: w.start,
      end: w.end,
      midi: w.midi,
      parte: w.parte,
      renglon: w.renglon ?? null
    }))
  };
}

/**
 * FIX: cuando los segmentos llegan SIN tiempos reales (letra plana), reparte
 * los RENGLONES a lo largo de la duración total (para que el monitor muestre
 * una línea a la vez, no toda la letra junta) y las palabras DENTRO de cada
 * renglón (para que el canvas pinte las barras y el teleprompter ilumine
 * palabra por palabra en su línea).
 * Ahora usa estimación por sílabas en lugar de longitud de caracteres.
 */
function ensureTextLineTimings(segments, totalDuration, { forceRetime = false } = {}) {
  if (!Array.isArray(segments) || !segments.length) return segments;

  const starts = segments.map((s, i) => Number.isFinite(s.start) ? s.start : 0);
  const ends = segments.map((s, i) => Number.isFinite(s.end) ? s.end : starts[i]);
  const span = Math.max(...ends) - Math.min(...starts);
  if (!forceRetime && span >= 0.8) return segments; // ya tienen tiempos reales

  const dur = (Number.isFinite(totalDuration) && totalDuration > 1)
    ? totalDuration
    : Math.max(3, segments.length * 2.4);

  if (forceRetime) {
    // Escalar el span del sync.txt para que coincida con la porción cantada del audio
    const syncMin = Math.min(...starts); // incluye GAP (ej: 13.4s)
    const syncMax = Math.max(...ends);   // fin de la última línea
    const syncSpan = syncMax - syncMin;  // duración real de la parte cantada en sync.txt

    // Porción cantada del audio = audio total - GAP inicial
    // Asumimos que el audio termina cuando termina el canto (outro negligible)
    const audioSingingStart = syncMin;
    const audioSingingEnd = dur;
    const audioSingingSpan = audioSingingEnd - audioSingingStart;

    // Factor de escala para mapear sync span → audio singing span
    const scale = syncSpan > 0 ? audioSingingSpan / syncSpan : 1;

    console.log(`🎵 [ensureTextLineTimings] forceRetime: syncSpan=${syncSpan.toFixed(1)}s, audioSingingSpan=${audioSingingSpan.toFixed(1)}s, scale=${scale.toFixed(3)}`);

    return segments.map((seg) => {
      const mapTime = (t) => audioSingingStart + (t - syncMin) * scale;
      const rawWords = (Array.isArray(seg.words) && seg.words.length) ? seg.words : null;

      let words = [];
      if (rawWords) {
        words = rawWords.map((w) => ({
          word: w.word || w.text || "",
          text: w.text || w.word || "",
          start: mapTime(w.start),
          end: mapTime(w.end),
          midi: Number.isFinite(w.midi) ? w.midi : null,
          parte: w.parte || seg.parte || "P1"
        }));
      }

      return {
        start: mapTime(seg.start),
        end: mapTime(seg.end),
        text: seg.text || words.map(w => w.word).join(" "),
        parte: seg.parte || words[0]?.parte || "P1",
        midi: Number.isFinite(seg.midi)
          ? seg.midi
          : (Number.isFinite(words[0]?.midi) ? words[0].midi : 60),
        words
      };
    });
  }

  // Fallback (no forceRetime pero span < 0.8): distribución uniforme original
  const usable = Math.max(2, dur - 1.0);
  const step = usable / segments.length;

  return segments.map((seg, i) => {
    const lineStart = 0.5 + i * step;
    const lineEnd = 0.5 + (i + 1) * step;
    const rawWords = (Array.isArray(seg.words) && seg.words.length)
      ? seg.words
      : null;

    let words = [];
    if (rawWords) {
      const totalSyllables = rawWords.reduce((sum, w) => {
        return sum + countSyllables(w.word || w.text || "");
      }, 0) || rawWords.length;
      let cursor = lineStart;
      words = rawWords.map((w, wi) => {
        const wDur = estimateWordDuration(w, totalSyllables, lineEnd - lineStart);
        const start = Math.round(cursor * 1000) / 1000;
        cursor += wDur;
        const end = Math.round(Math.min(lineEnd, cursor) * 1000) / 1000;
        return {
          word: w.word || w.text || "",
          text: w.text || w.word || "",
          start,
          end,
          midi: Number.isFinite(w.midi) ? w.midi : null,
          parte: w.parte || seg.parte || "P1"
        };
      });
    }

    return {
      start: Math.round(lineStart * 1000) / 1000,
      end: Math.round(lineEnd * 1000) / 1000,
      text: seg.text || words.map(w => w.word).join(" "),
      parte: seg.parte || words[0]?.parte || "P1",
      midi: Number.isFinite(seg.midi)
        ? seg.midi
        : (Number.isFinite(words[0]?.midi) ? words[0].midi : 60),
      words
    };
  });
}

// El teleprompter de letra se dibuja directamente en el canvas desde
// drawKaraokeMonitor → drawLyricsBar(). No se crea DOM para las letras.
export function cargarLetrasEnMonitor() {
  // No-op: el teleprompter se dibuja en el canvas desde drawKaraokeMonitor → drawLyricsBar().
}
window.cargarLetrasEnMonitor = cargarLetrasEnMonitor;

let karaokeLoadSeq = 0;
export async function loadKaraokeSong(id) {
  const mySeq = ++karaokeLoadSeq;
  try {
    limpiarVariablesMonitor();

    // Cambiar de tema invalida la toma anterior: si no, "Mezclar" usaría la
    // voz vieja con la pista nueva y una preview en vuelo podría aparecer
    // sobre el tema recién cargado. Recargar el MISMO tema conserva la toma.
    const esMismoTema = karaokeLoadedItem && String(karaokeLoadedItem.id) === String(id);
    if (!esMismoTema) discardKaraokeVoicePreview();

    const item = await getLibraryItemsByIdFromSupabase(id);
    if (mySeq !== karaokeLoadSeq) return;
    if (!item) {
      // El ID vino de dataset.karaokeId (última selección) pero el registro
      // ya fue borrado de Supabase: se limpia para no reintentar con un ID
      // muerto en cada entrada a la pestaña.
      const staleTrack = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
      if (staleTrack && staleTrack.dataset.karaokeId === String(id)) {
        delete staleTrack.dataset.karaokeId;
        delete staleTrack.dataset.loadedId;
        staleTrack.removeAttribute("src");
        try { staleTrack.load(); } catch (e) {}
      }
      alert("⚠️ Este karaoke ya no existe en la base de datos. Selecciona otro de la lista.");
      return;
    }

    const urlAudioCloud = item.file_url || item.karaoke || item.audioUrl || item.audioBlob;
    if (!urlAudioCloud) {
      alert("⚠️ Este karaoke no tiene audio en la nube.");
      return;
    }

    karaokeLoadedItem = item;
    karaokeSelectedTrackBlob = urlAudioCloud;
    karaokeSelectedTrackName = item.name || "Karaoke";
    // FIX #11: aquí ANTES se escribía window.currentTapSyncModeType y eso
    // corruptía una sesión de taps abierta en Estudio (finishTapSync usaba el
    // modo equivocado). El modo vive ahora en una variable local de estudio.js.

    const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
    if (track) {
      try { track.pause(); } catch (e) {}
      track.currentTime = 0;
      track.src = urlAudioCloud;
      track.dataset.objectUrl = "";
      track.dataset.karaokeId = String(item.id);
      track.dataset.karaokeLoaded = "1";
      // Marcar como ya cargado: entrar al tab no debe recargar el mismo tema
      // (antes el <select> no lo marcaba y se recargaba por red cada vez).
      track.dataset.loadedId = String(item.id);
      track.volume = 0.5;
      track.load();

      // addEventListener (no asignación): no pisa handlers de otros módulos.
      // El token descarta metadatos obsoletos si se cargó otro tema después.
      track.addEventListener("loadedmetadata", () => {
        if (mySeq !== karaokeLoadSeq) return;
        textSegments = ensureTextLineTimings(karaokeLoadedLyrics, track.duration, { forceRetime: !!(karaokeLoadedItem?.metadata?.folder || karaokeLoadedItem?.metadata?.id) });
        cargarLetrasEnMonitor();
        drawKaraokeMonitor(track.currentTime || 0, -1, -1);
      }, { once: true });
    }

    // El selector debe reflejar el tema cargado aunque la carga venga de
    // Biblioteca/Cambiar Tono (no solo del propio <select>). Si la opción aún
    // no existe (primera visita al tab), se agrega.
    const select = $("karaokeTrackSelect");
    if (select) {
      let opt = Array.from(select.options).find(o => o.value === String(item.id));
      if (!opt) {
        opt = document.createElement("option");
        opt.value = String(item.id);
        opt.textContent = item.name || "Karaoke";
        select.appendChild(opt);
      }
      select.value = String(item.id);
    }

    if (Array.isArray(item.lyrics) && item.lyrics.length) {
      textSegments = normalizeKaraokeSegments(item.lyrics);
      karaokeLoadedLyrics = textSegments;
    } else if (Array.isArray(item.transcription) && item.transcription.length) {
      textSegments = normalizeKaraokeSegments(item.transcription);
      karaokeLoadedLyrics = textSegments;
    } else {
      textSegments = [];
      karaokeLoadedLyrics = [];
    }

    textSegments = ensureTextLineTimings(karaokeLoadedLyrics, track?.duration, { forceRetime: !!(karaokeLoadedItem?.metadata?.folder || karaokeLoadedItem?.metadata?.id) });

    cargarLetrasEnMonitor();

    drawKaraokeMonitor(0, -1, -1);

    const status = $("karaokeStatus");
    if (status) {
      status.textContent = `Estado: "${item.name}" cargada. ¡A cantar! 🎤`;
    }

    console.log("✅ Karaoke cargado desde Supabase con éxito:", {
      id: item.id,
      name: item.name,
      trackSrc: track?.src
    });
  } catch (error) {
    console.error("Error cargando karaoke:", error);
    alert("❌ Error al cargar el karaoke.");
  }
}

export async function loadTrackOptionsInKaraoke() {
  try {
    const items = await getLibraryItemsByTypeFromSupabase("karaoke");
    // Orden alfabético: lo recién migrado se anexaba al fondo y parecía ausente.
    const sorted = (items || []).slice().sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "es"));
    const select = $("karaokeTrackSelect");
    if (select) {
      select.innerHTML = '<option value="">Selecciona un karaoke</option>';
      sorted.forEach(item => {
        const opt = document.createElement("option");
        opt.value = String(item.id);
        opt.textContent = item.name || "Karaoke";
        select.appendChild(opt);
      });
      // Conservar el tema ya cargado: al entrar al tab se repuebla la lista,
      // pero el <select> no debe volver a "Selecciona un karaoke...".
      const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
      const currentId = track?.dataset?.karaokeId;
      if (currentId && Array.from(select.options).some(o => o.value === String(currentId))) {
        select.value = String(currentId);
      }
    }
  } catch (error) {
    console.warn("No se pudieron cargar los karaokes:", error);
  }
}

export async function mixKaraoke() {
  // FIX #19/#24: si por lo que sea la pista se detuvo sin pasar por el onstop
  // (recorder aún en "recording"), finalizamos la grabación aquí y esperamos
  // el blob VÍA PROMESA (sin polling). Así "Mezclar" funciona aunque el
  // usuario haya "detenido la pista" de cualquier forma.
  if (!karaokeRecordedBlob && karaokeMediaRecorder && karaokeMediaRecorder.state !== "inactive") {
    console.log("🎤 Mezclar detectó recorder activo; finalizando grabación...");
    stopKaraokeRecording();
    // FIX #24: en vez de un loop de setTimeout, esperamos la promesa que se
    // resuelve en el onstop del recorder (con timeout de seguridad).
    await Promise.race([
      karaokeBlobReadyPromise,
      new Promise(r => setTimeout(r, 2000)) // máximo 2 s por si el onstop no llega
    ]);
  }

  // Dúo: esperar a que P1+P2 se combinen antes de mezclar. Sin esta espera,
  // "Mezclar" podía usar la vista previa temporal de P1 y dejar fuera a P2.
  if (karaokeDuoSplitMode && karaokeDuoP2Active && !karaokeDuoCombined) {
    for (let i = 0; i < 40 && !karaokeDuoCombined; i++) {
      await new Promise(r => setTimeout(r, 250));
    }
    if (!karaokeDuoCombined) {
      alert("⚠️ Aún se están combinando las voces del dúo. Espera unos segundos y vuelve a pulsar Mezclar.");
      return;
    }
  }

  if (!karaokeRecordedBlob) {
    toast("Tu voz no se grabó. Inicia grabación, canta y detén antes de mezclar.", "warn", 5000);
    return;
  }
  if (!karaokeSelectedTrackBlob) {
    toast("No hay pista seleccionada. Elige un karaoke desde la Biblioteca.", "warn");
    return;
  }

  // FIX #7: validar que los Blobs no estén vacíos antes de intentar decodificar.
  // Sin esta guarda, un Blob de 0 bytes produce un EncodingError genérico
  // dentro de decodeAudioData(), que el catch de abajo muestra como
  // "Hubo un error al mezclar" sin contexto útil para el usuario.
  const isBlob = (v) => v instanceof Blob;
  if (
    (isBlob(karaokeSelectedTrackBlob) && karaokeSelectedTrackBlob.size === 0) ||
    (isBlob(karaokeRecordedBlob) && karaokeRecordedBlob.size === 0)
  ) {
    alert("⚠️ La pista o la grabación están vacías. Vuelve a grabar tu voz y/o selecciona otra pista.");
    return;
  }

  const trackFile = karaokeSelectedTrackBlob;
  const btn = $("karaokeMixBtn");
  const resultDiv = $("karaokeMixResult");

  if (btn) {
    btn.textContent = "🎧 Mezclando audios... ⏳";
    btn.disabled = true;
  }

  // Detener y revocar la mezcla anterior antes de reemplazar el DOM: si el
  // usuario vuelve a mezclar mientras escucha, el audio viejo no debe seguir.
  clearMixResult();
  if (resultDiv) {
    resultDiv.innerHTML = "<p style='color: var(--text-muted);'>Uniendo la pista y tu voz. Esto puede tardar unos segundos...</p>";
  }

  let audioCtx = null;
  try {
    // Offline: solo se decodifica, sin sonar ni pedir gesto (un AudioContext
    // normal quedaría "suspended" con warning en consola).
    audioCtx = new OfflineAudioContext(1, 1, 44100);

    // FIX #5: distinguir entre URL remota y Blob/objeto local para evitar
    // TypeError "Failed to fetch" cuando trackFile es un Blob (no string).
    // Antes, trackFile.startsWith("http") crasheaba si trackFile era un Blob
    // local en vez de una URL remota.
    let trackArrayBuffer;
    if (trackFile instanceof Blob) {
      trackArrayBuffer = await trackFile.arrayBuffer();
    } else if (typeof trackFile === "string") {
      const fetchOptions = /^https?:\/\//i.test(trackFile) ? { mode: "cors" } : {};
      const response = await fetch(trackFile, fetchOptions);
      if (!response.ok) {
        throw new Error(`No se pudo descargar el archivo de audio base (Código: ${response.status})`);
      }
      const audioBlobFromCloud = await response.blob();
      trackArrayBuffer = await audioBlobFromCloud.arrayBuffer();
    } else {
      throw new Error("Tipo de track no soportado: se esperaba URL (string) o Blob.");
    }

    const voiceArrayBuffer = await karaokeRecordedBlob.arrayBuffer();

    const trackBuffer = await audioCtx.decodeAudioData(trackArrayBuffer.slice(0));
    const voiceBuffer = await audioCtx.decodeAudioData(voiceArrayBuffer.slice(0));

    // Si la voz es puro silencio/hiss, no entregar "mezcla de ruido".
    const preVoiceRms = singingRmsOfBuffer(voiceBuffer);
    if (!(preVoiceRms > 0.0008)) {
      toast("Tu voz quedó en silencio. Vuelve a grabar acercándote al mic.", "warn", 5000);
      return;
    }

    // Duración (no muestras): USB a 48k y jack a 44.1k no son comparables.
    const sampleRate = trackBuffer.sampleRate;
    const renderLength = Math.max(
      trackBuffer.length,
      Math.ceil((voiceBuffer.length / voiceBuffer.sampleRate) * sampleRate)
    );
    const renderChannels = Math.max(trackBuffer.numberOfChannels, voiceBuffer.numberOfChannels);

    // La pista ya viene masterizada: NO se comprime. Comprimirla (3:1 a -14 dB)
    // era otra fuente de bombeo: el volumen de la canción subía y bajaba con
    // cada acorde. Solo se aplica una ganancia estática de balance.

    // El bus maestro tampoco lleva limitador: un DynamicsCompressor (-3 dB,
    // ratio 20, release 100 ms) sobre voz+pista hundía la pista en cada pico de
    // voz y la dejaba volver 100 ms después (bombeo del conjunto). Tras el
    // render se mide el pico real y se aplica UNA ganancia fija (ver abajo).

    // Normalización ESTÁTICA de la voz (una sola vez, del archivo completo).
    // Con el AGC del micrófono apagado el nivel crudo depende del hardware, así
    // que la voz se lleva a un rango de trabajo fijo ANTES del gate. Al ser una
    // constante no puede bombear: el AGC era un seguidor de nivel y sí lo hacía.
    const voiceSingRms = singingRmsOfBuffer(voiceBuffer);
    const voiceNormGain = computeVoiceNormGain(voiceBuffer);
    if (voiceNormGain !== 1) console.log(`🎤 Normalización estática de voz: rms=${voiceSingRms.toFixed(4)} x${voiceNormGain.toFixed(2)}`);

    // Pista presente: ganancia adaptativa según el RMS real de pista y voz.
    // Apunta a pista ≈ voz −1 dB (factor 0.9), con límites 0.3–1.2 para no
    // destrozar pistas muy altas o muy bajas. El voiceFinalEst usa el objetivo
    // de la normalización, no un maquillaje dinámico.
    const VOICE_LEVEL = 0.55;
    const trackSingRms = singingRmsOfBuffer(trackBuffer);
    const voiceFinalEst = Math.min(VOICE_WORK_RMS, Math.max(voiceSingRms, 0.0008) * voiceNormGain) * VOICE_LEVEL;
    let trackGainValue = 0.6;
    if (trackSingRms > 0.0008) {
      trackGainValue = (voiceFinalEst * 0.9) / trackSingRms;
      trackGainValue = Math.max(0.3, Math.min(1.2, trackGainValue));
    }
    console.log(`🎧 Balance pista/voz: pista rms=${trackSingRms.toFixed(4)} voz rms=${voiceSingRms.toFixed(4)} norm x${voiceNormGain.toFixed(2)} → pista x${trackGainValue.toFixed(2)} voz x${(voiceNormGain * VOICE_LEVEL).toFixed(2)}`);

    // El grafo se construye en una función para poder renderizarlo en un
    // contexto NUEVO si el vocal-gate no está disponible. Un addModule
    // pendiente bloquea startRendering() del contexto donde se pidió (Chrome
    // no cancela addModule al vencer el timeout), así que no se reutiliza.
    const buildMixRender = (ctx, withGate) => {
      const trackGain = ctx.createGain();
      trackGain.gain.value = trackGainValue;
      const trackSource = ctx.createBufferSource();
      trackSource.buffer = trackBuffer;
      trackSource.connect(trackGain);
      trackGain.connect(ctx.destination);

      // Balance de la voz: compresor suave para equilibrar el volumen (reduce
      // picos y sube el nivel promedio). Ratio 2.5 (antes 4): comprimir más
      // fuerte dejaba la voz plana y la reverberación del cuarto más audible
      // (sonido "hueco").
      const voiceCompressor = ctx.createDynamicsCompressor();
      voiceCompressor.threshold.value = -16;
      voiceCompressor.knee.value = 12;
      voiceCompressor.ratio.value = 2.5;
      voiceCompressor.attack.value = 0.005;
      voiceCompressor.release.value = 0.3;

      const voiceLevel = ctx.createGain();
      // Voz al frente pero sin enterrar la pista (0.55 en vez de 0.65).
      voiceLevel.gain.value = VOICE_LEVEL;
      const voiceSource = ctx.createBufferSource();
      voiceSource.buffer = voiceBuffer;
      // Normalización estática → limpieza anti-tubo (paso-alto 90 Hz + recorte
      // de reflexiones de cuarto a 300 Hz + presencia) → vocal-gate (expansor
      // continuo: atenúa el ambiente, nunca corta la voz) → compresor suave →
      // nivel. Si el worklet no carga, se mezcla sin gate.
      const voiceNorm = ctx.createGain();
      voiceNorm.gain.value = voiceNormGain;
      voiceSource.connect(voiceNorm);
      const voiceCleanupTail = buildVoiceCleanupChain(ctx, voiceNorm);
      if (withGate) {
        const voiceGate = createVocalGateNode(ctx, renderChannels);
        voiceCleanupTail.connect(voiceGate);
        voiceGate.connect(voiceCompressor);
      } else {
        voiceCleanupTail.connect(voiceCompressor);
      }
      voiceCompressor.connect(voiceLevel);
      voiceLevel.connect(ctx.destination);

      trackSource.start(0);
      voiceSource.start(0);
      return ctx.startRendering();
    };

    const offlineCtx = new OfflineAudioContext(
      renderChannels,
      renderLength,
      sampleRate
    );
    let renderedBuffer = null;
    let gateReady = false;
    try {
      await loadVocalGateProcessor(offlineCtx);
      gateReady = true;
    } catch (gateErr) {
      console.warn("Vocal gate no disponible, se mezcla sin gate:", gateErr);
    }
    if (gateReady) {
      try {
        renderedBuffer = await buildMixRender(offlineCtx, true);
      } catch (renderErr) {
        // Si el render con gate falla (no si addModule falló), se reintenta
        // abajo en un contexto limpio.
        console.warn("Falló la mezcla con vocal-gate; se reintenta sin gate:", renderErr);
        renderedBuffer = null;
      }
    }
    if (!renderedBuffer) {
      const fallbackCtx = new OfflineAudioContext(
        renderChannels,
        renderLength,
        sampleRate
      );
      renderedBuffer = await buildMixRender(fallbackCtx, false);
    }
    // Normalización ESTÁTICA del máster: se mide el pico real y se aplica UN
    // solo factor a toda la toma (sube o baja) para dejarla a -1 dBFS (0.89).
    // Sustituye al limitador del bus (que bombeaba) y evita el recorte al
    // codificar el WAV. Tope ×0.25–4 para no amplificar una mezcla casi muda.
    const MASTER_CEIL = 0.89; // -1 dBFS
    const peak = peakOfBuffer(renderedBuffer);
    const masterTrim = peak > 0.0005 ? Math.max(0.25, Math.min(4, MASTER_CEIL / peak)) : 1;
    applyStaticGain(renderedBuffer, masterTrim);
    console.log(`🎧 Mezcla renderizada: pico ${peak.toFixed(3)} → normalización estática ${(20 * Math.log10(masterTrim)).toFixed(1)} dB (techo ${MASTER_CEIL}).`);
    const finalWavBlob = await getAudioController().encodeWavToBlob(renderedBuffer);
    if (karaokeMixUrl) {
      try { URL.revokeObjectURL(karaokeMixUrl); } catch (e) {}
    }
    karaokeMixUrl = URL.createObjectURL(finalWavBlob);
    const finalUrl = karaokeMixUrl;

    // Nombre seguro para el atributo download: comillas y caracteres raros
    // romperían el HTML e inyectarían atributos (el nombre viene de la BD).
    const safeMixName = String(karaokeSelectedTrackName || "Karaoke").replace(/["<>:;|?*\\/[\]]/g, "_").slice(0, 80);
    if (resultDiv) {
      resultDiv.innerHTML = `
        <h4 style="color: #22c55e;">✅ ¡Mezcla completada!</h4>
        <audio controls src="${finalUrl}" style="width: 100%; margin-bottom: 15px; border-radius: 8px;"></audio>
        <div style="display: flex; gap: 10px;">
          <a href="${finalUrl}" download="Mezcla_${safeMixName}.wav" style="flex: 1;">
            <button type="button" style="width: 100%; background: #22c55e; color: black;">💾 Descargar Archivo</button>
          </a>
          <button id="saveMixToLibBtn" type="button" style="flex: 1; background: #3b82f6; color: white;">📁 Guardar en Biblioteca</button>
        </div>
      `;

      // Registrar el audio de la mezcla para la limpieza centralizada.
      const mixAudio = resultDiv.querySelector("audio");
      if (mixAudio) registerAudio(mixAudio);

      const saveBtn = $("saveMixToLibBtn");
      if (saveBtn) {
        saveBtn.onclick = async () => {
          saveBtn.textContent = "Guardando...";
          saveBtn.disabled = true;
          // FIX #10: verificar el resultado. Antes se mostraba "✅ Guardado"
          // aunque saveToLibrary hubiera fallado, y el botón quedaba para
          // siempre deshabilitado sin posibilidad de reintentar.
          const r = await saveToLibrary(finalWavBlob, {
            name: `Mezcla - ${karaokeSelectedTrackName || "Canción"}`,
            type: "grabacion"
          });
          if (r && r.ok) {
            saveBtn.textContent = "✅ ¡Guardado en Biblioteca!";
            // Éxito: queda deshabilitado a propósito (evita duplicados).
            return;
          }
          saveBtn.textContent = "❌ Error al guardar — Reintentar";
          saveBtn.disabled = false;
        };
      }
    }

  } catch (err) {
    console.error("Error al mezclar:", err);
    if (resultDiv) {
      resultDiv.innerHTML = "<p style='color: #ef4444;'>❌ Hubo un error al mezclar los audios.</p>";
    }
  } finally {
    // El contexto de mezcla se cierra siempre, también en error: antes quedaba
    // corriendo en segundo plano por cada mezcla fallida. (OfflineAudioContext
    // no tiene close(): guarda por si vuelve a ser un contexto realtime.)
    if (audioCtx && typeof audioCtx.close === "function") {
      try { await audioCtx.close(); } catch (e) {}
    }
    if (btn) {
      btn.textContent = "🎧 Mezclar Pista + Voz";
      btn.disabled = false;
    }
  }
}

function limpiarVariablesMonitor() {
  textSegments = [];
  pitchHistory = [];
  pitchHistoryP1 = [];
  pitchHistoryP2 = [];
  karaokePitchP1 = -1;
  karaokePitchP2 = -1;
  resetPitchSmoothing();
  karaokeLoadedLyrics = [];
  midiToYCache.clear();
}

window.syncKaraokeMonitor = syncKaraokeMonitor;

/**
 * Renderiza los segmentos de letras en el monitor del karaoke.
 *
 * FIX #12: estudio.js lo importa ya de forma ESTÁTICA (./karaoke.js?v=18);
 * el ciclo de imports que este comentario afirmaba no existe (karaoke.js no
 * importa a estudio.js). Se conserva la exposición en window para script.js
 * (timeupdate del reproductor del estudio).
 *
 * Acepta tanto el formato normalizado de karaoke (con .words[]) como el formato
 * plano de segmento de letras (cada item con .text/.start/.end).
 *
 * @param {Array} segments
 */
export function renderKaraokeLyrics(segments) {
  if (!Array.isArray(segments)) {
    console.warn("renderKaraokeLyrics: se esperaba un array de segmentos.");
    return;
  }

  // Reutilizar el normalizador central para aceptar ambos formatos.
  const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
  textSegments = ensureTextLineTimings(normalizeKaraokeSegments(segments), track?.duration);

  cargarLetrasEnMonitor();

  // Repintar el canvas en t=0 con pitch neutro. Si el karaoke ya está abierto,
  // usamos el currentTime del reproductor para que el monitor se sincronice
  // visualmente con la posición actual.
  const t = track ? (track.currentTime || 0) : 0;
  drawKaraokeMonitor(t, -1, -1);

  console.log(`📝 [Karaoke] ${textSegments.length} segmentos renderizados en el monitor.`);
}
window.renderKaraokeLyrics = renderKaraokeLyrics;

/**
 * Alias compatible con el flujo de Estudio: mientras la canción suena en el
 * reproductor `studioPlayer`, se llama repetidamente desde script.js para
 * iluminar la línea/palabra activa en el monitor de letras del karaoke.
 *
 * @param {number} currentTime - tiempo de reproducción en segundos
 */
export function updateKaraokeHighlight(currentTime) {
  // `syncKaraokeMonitor` ya hace el trabajo de marcar la línea y palabras
  // activas; simplemente lo delegamos. Mantenemos la firma para que el
  // event-listener de `studioPlayer` en script.js funcione sin cambios.
  if (typeof currentTime !== "number" || !isFinite(currentTime)) return;
  syncKaraokeMonitor(currentTime);
}
window.updateKaraokeHighlight = updateKaraokeHighlight;

// El escenario elegido en Config se aplica en vivo: actualiza la clase del
// teleprompter y repinta el canvas (que lee la paleta por frame).
window.addEventListener("karaokeThemeChanged", () => {
  try {
    const tema = localStorage.getItem("karaokeTrain_stage") || "theme-clasico";
    // FIX #22: actualizar la caché para que el siguiente frame use el tema nuevo.
    karaokeStageThemeCache = tema;
    const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
    drawKaraokeMonitor(track ? track.currentTime || 0 : 0, karaokePitchP1, karaokePitchP2);
  } catch (e) {}
});

window.addEventListener("avatarChanged", () => {
  avatarCache.P1 = null;
  avatarCache.P2 = null;
  avatarImageCache.P1 = null;
  avatarImageCache.P2 = null;

  const track = $("karaokeTrack") || $("karaokeAudio") || $("audioKaraoke") || $("trackPlayer");
  const currentTime = track ? track.currentTime : 0;
  drawKaraokeMonitor(currentTime, karaokePitchP1, karaokePitchP2);
});