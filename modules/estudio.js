import { $, toast, confirmDialog } from "./utils.js";
import {
  getLibraryItemsByTypeFromSupabase,
  getLibraryItemsByIdFromSupabase,
  getAllLibraryItemsFromSupabase,
  getLibraryListItemsFromSupabase,
  updateLibraryItemsFromSupabase,
  insertLibraryItemInSupabase,
  renderLibrary,
  escapeHTML
} from './biblioteca.js?v=4';
import { noteToFrequency, frequencyToMidi, midiToNoteName, frequencyToNoteName } from "./afinador.js?v=1";
// FIX #17: removido `destroyAudioController` del import. Se mantiene el
// singleton vivo durante toda la sesión del navegador (no se destruye en
// flujos normales de karaoke/estudio) para evitar romper las promesas en
// vuelo del afinador y otros consumidores. Si en el futuro algún módulo
// necesita workers dedicados, refactorizar a un pool.
import { getAudioController } from "./audio-controller.js";
// FIX #12: import ESTÁTICO de karaoke.js (misma ruta ?v=18 que usan script.js,
// biblioteca y cambiar-tono → sin doble instancia). Antes se llamaba a
// window.renderKaraokeLyrics / window.cargarLetrasEnMonitor con guard
// "typeof === function": si la pestaña Karaoke nunca se había abierto,
// karaoke.js no existía y la letra "se cargaba" en silencio sin pintarse.
import { renderKaraokeLyrics, cargarLetrasEnMonitor } from "./karaoke.js?v=18";

/** 
 * MÓDULO ESTUDIO — Sincronizador de Letras (Tap-Sync), Segmentación de Renglones e Inyección a Supabase
 */

// Variables de Control de Estado
let textSegments = [];
let autoScrollEnabled = true;
let studioTrackFileName = null;
let studioTrackBlob = null;
let studioTrackId = null;
let trackLoadSeq = 0;
let selectedVoiceBlob = null;
let selectedVoiceId = null;
let selectedTextId = null; 
let voiceLoadSeq = 0;
let textLoadSeq = 0;

// Variables del Motor Tap-Sync en Tiempo Real
let tapSyncMode = false;
let tapSyncLines = [];
let tapSyncTimestamps = [];
let tapSyncCurrentIndex = 0;
let currentTapPart = "P1";
let tapSyncParts = [];
// Token de sesión: si el usuario cancela durante los await de arranque, el
// resolve tardío no debe hacer play() ni re-enganchar el teclado.
let tapSyncSession = 0;
// FIX #11: modo de la sesión de taps SOLO en memoria de este módulo. Antes
// vivía en tapSyncModeType, que loadKaraokeSong (karaoke.js)
// sobrescribía al cargar una canción: finishTapSync repartía los taps con el
// modo equivocado (línea→palabra) y guardaba un karaoke corrupto con
// startTime: 0 en cientos de palabras, marcado como "sincronizado".
let tapSyncModeType = "linea";
// E7: fuente explícita de audio para la sesión de taps ("auto" | "voz" | "pista").
let tapSyncSource = "auto";

// Clave para persistencia en localStorage (no se pierde al recargar la pestaña)
const TAP_STORAGE_KEY = "karaokeTrain_tapSync";

// ====================================================================
// 🗂️ TAPSYNCMANAGER — Gestión de estado y persistencia del tap-sync
// Encapsula el estado del tap-sync y su persistencia en localStorage.
// Se sincroniza con las variables legacy del módulo para compatibilidad.
// ====================================================================
class TapSyncManager {
  constructor() {
    this.tapSyncMode = false;
    this.tapSyncLines = [];
    this.tapSyncTimestamps = [];
    this.tapSyncCurrentIndex = 0;
    this.tapSyncParts = [];
    this.currentTapPart = "P1";
    this.tapSyncModeType = "linea";
    this.tapSyncSource = "auto";
    this.tapSyncSession = 0;
    this.storageKey = TAP_STORAGE_KEY;
  }

  syncFromLegacy() {
    this.tapSyncMode = tapSyncMode;
    this.tapSyncLines = tapSyncLines;
    this.tapSyncTimestamps = tapSyncTimestamps;
    this.tapSyncCurrentIndex = tapSyncCurrentIndex;
    this.tapSyncParts = tapSyncParts;
    this.currentTapPart = currentTapPart;
    this.tapSyncModeType = tapSyncModeType;
    this.tapSyncSource = tapSyncSource;
    this.tapSyncSession = tapSyncSession;
  }

  syncToLegacy() {
    tapSyncMode = this.tapSyncMode;
    tapSyncLines = this.tapSyncLines;
    tapSyncTimestamps = this.tapSyncTimestamps;
    tapSyncCurrentIndex = this.tapSyncCurrentIndex;
    tapSyncParts = this.tapSyncParts;
    currentTapPart = this.currentTapPart;
    tapSyncModeType = this.tapSyncModeType;
    tapSyncSource = this.tapSyncSource;
    tapSyncSession = this.tapSyncSession;
  }

  saveToStorage() {
    try {
      this.syncFromLegacy();
      const payload = {
        tapSyncMode: this.tapSyncMode,
        tapSyncLines: this.tapSyncLines,
        tapSyncTimestamps: this.tapSyncTimestamps,
        tapSyncCurrentIndex: this.tapSyncCurrentIndex,
        tapSyncParts: this.tapSyncParts,
        currentTapPart: this.currentTapPart,
        tapSyncModeType: this.tapSyncModeType,
        tapSyncSource: this.tapSyncSource,
        tapSyncSession: this.tapSyncSession,
      };
      localStorage.setItem(this.storageKey, JSON.stringify(payload));
      return true;
    } catch (e) {
      console.warn("⚠️ TapSyncManager: no se pudo guardar en localStorage:", e);
      return false;
    }
  }

  loadFromStorage() {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return null;
      const payload = JSON.parse(raw);
      if (!payload || typeof payload !== "object") return null;
      this.tapSyncMode = Boolean(payload.tapSyncMode);
      this.tapSyncLines = Array.isArray(payload.tapSyncLines) ? payload.tapSyncLines : [];
      this.tapSyncTimestamps = Array.isArray(payload.tapSyncTimestamps) ? payload.tapSyncTimestamps : [];
      this.tapSyncCurrentIndex = Number.isFinite(payload.tapSyncCurrentIndex) ? payload.tapSyncCurrentIndex : 0;
      this.tapSyncParts = Array.isArray(payload.tapSyncParts) ? payload.tapSyncParts : [];
      this.currentTapPart = payload.currentTapPart || "P1";
      this.tapSyncModeType = payload.tapSyncModeType || "linea";
      this.tapSyncSource = payload.tapSyncSource || "auto";
      this.tapSyncSession = Number.isFinite(payload.tapSyncSession) ? payload.tapSyncSession : 0;
      this.syncToLegacy();
      return this.tapSyncMode && this.tapSyncTimestamps.length > 0;
    } catch (e) {
      console.warn("⚠️ TapSyncManager: no se pudo cargar desde localStorage:", e);
      return null;
    }
  }

  clearStorage() {
    try { localStorage.removeItem(this.storageKey); } catch (e) {}
    this.tapSyncMode = false;
    this.tapSyncLines = [];
    this.tapSyncTimestamps = [];
    this.tapSyncCurrentIndex = 0;
    this.tapSyncParts = [];
    this.currentTapPart = "P1";
    this.tapSyncModeType = "linea";
    this.tapSyncSource = "auto";
    this.tapSyncSession = 0;
    this.syncToLegacy();
  }

  undo() {
    if (!this.tapSyncMode || this.tapSyncTimestamps.length === 0) return;
    this.tapSyncTimestamps.pop();
    this.tapSyncParts.pop();
    this.tapSyncCurrentIndex = Math.max(0, this.tapSyncCurrentIndex - 1);
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (player && player.src) {
      try { player.currentTime = this.tapSyncTimestamps[this.tapSyncCurrentIndex - 1] || 0; } catch (e) {}
    }
    this.syncToLegacy(); // mantener las variables legacy sincronizadas con el manager
    updateTapSyncDisplay();
    this.saveToStorage();
  }

  validateState() {
    return this.tapSyncMode && this.tapSyncTimestamps.length > 0;
  }

  cancel() {
    this.tapSyncMode = false;
    this.tapSyncSession++;
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (player) {
      try { player.pause(); player.currentTime = 0; } catch (e) {}
    }
    document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
    if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";
    if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
    if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
    this.clearStorage();
  }

  resume() {
    this.tapSyncMode = true;
    this.tapSyncSession++;
    updateTapSyncDisplay();
    if ($("tapSyncActive")) $("tapSyncActive").style.display = "block";
    if ($("tapSyncResult")) $("tapSyncResult").style.display = "none";
    if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "inline-block";
    if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "none";
    document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
    document.addEventListener("keydown", handleTapSyncKeypress, { capture: true });
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (player && player.src) {
      try { const p = player.play(); if (p && typeof p.catch === "function") p.catch(() => {}); } catch (e) {}
    }
  }

  reattach() {
    // Solo reanudar si hay una sesión de taps activa; de lo contrario no
    // tocar el audio (evita que la voz o pista empiecen a sonar solas al entrar al tab).
    if (!this.tapSyncMode) return;
    document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
    document.addEventListener("keydown", handleTapSyncKeypress, { capture: true });
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (player && player.src && player.paused) {
      try { const p = player.play(); if (p && typeof p.catch === "function") p.catch(() => {}); } catch (e) {}
    }
  }

  recordTap() {
    if (!this.tapSyncMode) return;
    // Si ya se completaron todas las líneas, detener la grabación
    if (this.tapSyncCurrentIndex >= this.tapSyncLines.length) {
      this.finish();
      return;
    }
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (!player) return;
    const now = player && player.src ? player.currentTime : 0;
    if (!Number.isFinite(now) || now < 0) return;

    // Taps monótonos con intervalo mínimo: los dobles taps accidentales
    // generaban palabras de duración 0 o solapadas.
    const last = this.tapSyncTimestamps.length ? this.tapSyncTimestamps[this.tapSyncTimestamps.length - 1] : -1;
    const dur = Number(player.duration);
    if (now < last + 0.05) return;
    if (Number.isFinite(dur) && dur > 0 && now > dur) return;

    this.tapSyncTimestamps.push(now);
    this.tapSyncParts.push(this.currentTapPart);
    this.tapSyncCurrentIndex = this.tapSyncTimestamps.length;

    console.log(
      "🎵 [estudio.js] TAP REGISTRADO -> Línea " + (this.tapSyncCurrentIndex) + ": \"" + (this.tapSyncLines[this.tapSyncCurrentIndex - 1] || "") + "\" a los " + now.toFixed(2) + "s [" + this.currentTapPart + "]"
    );

    // Si se completaron todas las líneas, detener automáticamente
    if (this.tapSyncCurrentIndex >= this.tapSyncLines.length) {
      this.finish();
      return;
    }

    updateTapSyncDisplay();
    this.saveToStorage();
  }

  updateTapSyncDisplay() {
    const currentLineEl = $("tapCurrentLine");
    const progressEl = $("tapProgress");
    if (currentLineEl && this.tapSyncCurrentIndex < this.tapSyncLines.length) {
      currentLineEl.textContent = this.tapSyncLines[this.tapSyncCurrentIndex];
    }
    if (progressEl) {
      const tipoUnidad = (this.tapSyncModeType === "palabra") ? "palabras" : "líneas";
      progressEl.textContent = this.tapSyncCurrentIndex + " / " + this.tapSyncLines.length + " " + tipoUnidad;
    }
    if (autoScrollEnabled) {
      const lyricsTextEl = $("lyricsText");
      if (lyricsTextEl && this.tapSyncLines.length > 1) {
        const ratio = this.tapSyncCurrentIndex / (this.tapSyncLines.length - 1);
        lyricsTextEl.scrollTop = (lyricsTextEl.scrollHeight - lyricsTextEl.clientHeight) * ratio;
      }
    }
  }

  setAutoScroll(enabled) {
    autoScrollEnabled = Boolean(enabled);
    return autoScrollEnabled;
  }

  finish() {
    this.tapSyncMode = false;
    this.saveToStorage();

    // Limpiar UI y detener audio cuando se terminan las líneas
    const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
    if (player) {
      try { player.pause(); } catch (e) {}
    }
    document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
    if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
    if ($("tapSyncResult")) $("tapSyncResult").style.display = "block";
    if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
    if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";
    updateTapSyncDisplay();
    return true;
  }

  get timestamps() {
    return this.tapSyncTimestamps;
  }

  getState() {
    return {
      index: this.tapSyncCurrentIndex,
      lineas: this.tapSyncLines,
      timestamps: this.tapSyncTimestamps,
      parts: this.tapSyncParts,
      modo: this.tapSyncModeType,
      activo: this.tapSyncMode,
    };
  }
}

const tapSyncManager = new TapSyncManager();


// Guarda el estado actual del tap-sync usando la clase TapSyncManager
// Persiste en localStorage (sobrevive al cambiar de tab) en lugar de sessionStorage
function persistirTapSync() {
  if (!tapSyncManager.tapSyncMode) return;
  try {
    // Actualizar el estado actual en el manager
    tapSyncManager.tapSyncLines = tapSyncLines; // sync from legacy if needed
    tapSyncManager.tapSyncTimestamps = tapSyncTimestamps;
    tapSyncManager.tapSyncCurrentIndex = tapSyncCurrentIndex;
    tapSyncManager.tapSyncParts = tapSyncParts;
    tapSyncManager.tapSyncModeType = tapSyncModeType;
    tapSyncManager.tapSyncSource = tapSyncSource;
    tapSyncManager.tapSyncSession++;

    // Guardar en localStorage para persistencia entre sesiones
    tapSyncManager.saveToStorage();
  } catch (e) {
    console.warn("⚠️ No se pudo persistir tap-sync:", e);
  }
}

// Intenta restaurar el tap-sync desde localStorage usando TapSyncManager
// Devuelve true si se restauró exitosamente, false si no hay datos
function restaurarTapSyncDesdeSession() {
  try {
    // Intentar cargar desde localStorage usando el manager
    const cargado = tapSyncManager.loadFromStorage();
    if (cargado) {
      // Actualizar variables legacy para compatibilidad con código existente
      tapSyncMode = tapSyncManager.tapSyncMode;
      tapSyncLines = tapSyncManager.tapSyncLines;
      tapSyncTimestamps = tapSyncManager.tapSyncTimestamps;
      tapSyncCurrentIndex = tapSyncManager.tapSyncCurrentIndex;
      currentTapPart = tapSyncManager.currentTapPart;
      tapSyncParts = tapSyncManager.tapSyncParts;
      tapSyncModeType = tapSyncManager.tapSyncModeType;
      tapSyncSource = tapSyncManager.tapSyncSource;

      console.log("💾 Sesión de taps restaurada:", tapSyncTimestamps.length, "taps");
      return true;
    }
    // Si no hay datos guardados, retornar null como antes
    return null;
  } catch (e) {
    console.warn("⚠️ Error al restaurar tap-sync:", e);
    return null;
  }
}

// Limpia el tap-sync de localStorage usando TapSyncManager
function limpiarTapSyncSessionStorage() {
  try {
    tapSyncManager.clearStorage();
    // También limpiar variables legacy por compatibilidad
    tapSyncMode = false;
    tapSyncLines = [];
    tapSyncTimestamps = [];
    tapSyncCurrentIndex = 0;
    currentTapPart = "P1";
    tapSyncParts = [];
    tapSyncModeType = "linea";
    tapSyncSource = "auto";
  } catch (e) {
    console.warn("⚠️ No se pudo limpiar tap-sync:", e);
  }
}

// Deshace el último tap registrado (Backspace o flecha izquierda)
export function deshacerUltimoTap() {
  // Usar la clase TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.undo === "function") {
    tapSyncManager.undo();
    persistirTapSync(); // asegurar que el estado deshecho se guarde y quede sincronizado
    return;
  }

  // Fallback al código legacy
  if (!tapSyncMode || tapSyncTimestamps.length === 0) {
    console.log("↩️ [estudio.js] No hay taps para deshacer.");
    return;
  }

  tapSyncTimestamps.pop();
  tapSyncParts.pop();
  tapSyncCurrentIndex = Math.max(0, tapSyncCurrentIndex - 1);

  // Reproducir desde el nuevo tiempo actual si hay player activo
  const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (player && player.src) {
    try {
      player.currentTime = tapSyncTimestamps[tapSyncCurrentIndex - 1] || 0;
    } catch (e) {}
  }

  updateTapSyncDisplay();
  persistirTapSync();
  console.log(`↩️ [estudio.js] Tap deshecho. Índice actual: ${tapSyncCurrentIndex}`);
}

// Valida y corrige los tiempos del tap-sync activo usando el validador centralizado
// (`validarYCorregirTiempos`) y devuelve los starts corregidos junto con los problemas.
// Se usa tras editar manualmente el tiempo de una palabra (propuesta #4 del plan) para que
// el set completo de tiempos no quede con orden desordenado, solapamientos o inválidos.
// Retorna `{ starts, problemas }`: `starts` contiene los tiempos corregidos por palabra/tap
// (en el mismo orden) y `problemas` el detalle de lo detectado.
function validarYCorregirTiemposDelTapSync() {
  const lines = Array.isArray(tapSyncLines) ? tapSyncLines : [];
  const timestamps = Array.isArray(tapSyncTimestamps) ? tapSyncTimestamps : [];
  const palabras = [];
  const total = Math.max(lines.length, timestamps.length);
  for (let i = 0; i < total; i++) {
    const start = Number(timestamps[i]) || 0;
    const text = String(lines[i] ?? "").trim() || `Palabra ${i + 1}`;
    palabras.push({ id: i + 1, text, word: text, start, end: start + 0.3 });
  }
  const validacion = validarYCorregirTiempos(palabras) || { words: [], problemas: [] };
  const porId = new Map(validacion.words.map((w) => [w.id, Number(w.start ?? 0)]));
  const starts = palabras.map((w) => Number(porId.get(w.id) ?? w.start ?? 0));
  const problemas = Array.isArray(validacion.problemas) ? validacion.problemas : [];
  return { starts, problemas };
}

// Edita manualmente el tiempo de una palabra específica en el tap-sync activo
export function editarTiempoPalabraTap(indexPalabra, nuevoStart) {
  // Usar la clase TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.validateState === "function" && !tapSyncManager.validateState()) {
    return; // Ya mostró el error
  }

  if (!tapSyncMode) {
    toast("⚠️ No hay una sesión de tap-sync activa.", "warn");
    return;
  }
  if (indexPalabra < 0 || indexPalabra >= tapSyncTimestamps.length) {
    toast("⚠️ Índice de palabra fuera de rango.", "warn");
    return;
  }

  const nuevoTiempo = Number(nuevoStart);
  if (!Number.isFinite(nuevoTiempo) || nuevoTiempo < 0) {
    toast("⚠️ Tiempo inválido.", "warn");
    return;
  }

  // Validación: nuevo tiempo debe estar comprendido entre la palabra anterior
  // (indexPalabra - 1) y la palabra siguiente (indexPalabra + 1) para evitar solapamientos.
  if (indexPalabra > 0 && nuevoTiempo < tapSyncTimestamps[indexPalabra - 1]) {
    toast(`⚠️ El tiempo de la palabra ${indexPalabra + 1} no puede ser menor al de la palabra anterior (${tapSyncTimestamps[indexPalabra - 1].toFixed(2)}s).`, "warn");
    return;
  }
  if (indexPalabra < tapSyncTimestamps.length - 1 && nuevoTiempo > tapSyncTimestamps[indexPalabra + 1]) {
    toast(`⚠️ El tiempo de la palabra ${indexPalabra + 1} no puede ser mayor al de la palabra siguiente (${tapSyncTimestamps[indexPalabra + 1].toFixed(2)}s).`, "warn");
    return;
  }

  tapSyncTimestamps[indexPalabra] = nuevoTiempo;

  // Propuesta #4: tras la edición manual, validar el set completo de tiempos con el
  // validador centralizado (`validarYCorregirTiempos`) y aplicar las correcciones detectadas
  // para evitar timestamps desordenados, solapamientos o tiempos inválidos en el tap-sync.
  const resultadoValidacion = validarYCorregirTiemposDelTapSync();
  const startsValidados = resultadoValidacion.starts;
  const problemasTiempo = resultadoValidacion.problemas;
  if (Array.isArray(problemasTiempo) && problemasTiempo.length > 0) {
    problemasTiempo.forEach((p) => {
      console.warn(`⚠️ [estudio.js] Problema de tiempo en tap-sync: ${p.palabra}: ${p.problema} → ${p.sugerencia}`);
    });
    startsValidados.forEach((s, i) => {
      if (i < tapSyncTimestamps.length) tapSyncTimestamps[i] = Number(s);
    });
    toast(`⚠️ Se corrigieron ${problemasTiempo.length} problema(s) de tiempo en el tap-sync.`, "warn");
  }

  updateTapSyncDisplay();
  persistirTapSync();
  toast(`✅ Tiempo de palabra ${indexPalabra + 1} actualizado a ${nuevoTiempo.toFixed(2)}s`, "ok", 3000);
  console.log(`✏️ [estudio.js] Palabra ${indexPalabra} tiempo = ${nuevoTiempo.toFixed(2)}s`);
}


// Checklist visible: qué falta para poder crear el karaoke. Se refresca al
// entrar al tab y tras cada carga.
export function refreshStudioChecklist() {
  const set = (id, ok, label) => {
    const el = $(id);
    if (el) el.textContent = `${ok ? "✅" : "⬜"} ${label}`;
  };
  set("checkPista", !!studioTrackId, "Pista cargada");
  set("checkVoz", !!selectedVoiceId, "Voz cargada");
  set("checkLetra", !!selectedTextId, "Letra cargada");
}

// E4: repoblar TODOS los selects de la pestaña Estudio (pistas / voces /
// letras) tras borrar o convertir un ítem. Cada entrada a la tab ya llama a esta
// función (script.js), así que aquí NO se repueblan en initEstudio (evita fetches
// dobles). Se hace en paralelo con Promise.allSettled: un fallo de un tipo no debe
// bloquear los otros dos.
export async function refreshStudioSelectors() {
  const results = await Promise.allSettled([
    loadTrackOptionsInStudio(),
    loadVoiceOptionsInStudio(),
    loadTextOptionsInStudio()
  ]);
  const fallos = results
    .map((r, i) => (r.status === "rejected" ? { i, err: r.reason } : null))
    .filter(Boolean);
  if (fallos.length) {
    console.warn("⚠️ No se pudieron refrescar algunos selectores de Estudio:", fallos.map(f => f.err));
  }
}

export function initEstudio() {
  console.log("🎚️ [estudio.js] Inicializado con éxito");
  refreshStudioChecklist();

  // FIX: los clics de loadStudioTrackBtn / loadSelectedVoiceBtn /
  // loadSelectedTextBtn los registra ÚNICAMENTE script.js en DOMContentLoaded.
  // Aquí se duplicaban (safeAdd no deduplica) y cada clic ejecutaba la carga
  // DOS veces en paralelo: doble descarga y revokeObjectURL prematuro.
  //safeAdd("studioTrackFile", "change", cargarAudioEstudio); 

  // E4: NO poblar los selects aquí. La entrada al tab ya hace refreshStudioSelectors
  // (script.js) tras el lazy-load; duplicar los fetches aquí provocaba renders
  // dobles y condiciones de carrera.
}

function buildWordTimingFromSegment(seg) {
  if (!seg.words || seg.words.length === 0) {
    const wordsArr = (seg.text || "").split(" ").filter(Boolean);
    const duration = (seg.end || 0) - (seg.start || 0);
    const wordDuration = duration / Math.max(1, wordsArr.length);
    seg.words = wordsArr.map((word, i) => ({
      word: word,
      start: seg.start + i * wordDuration,
      end: seg.start + (i + 1) * wordDuration,
      pitch: 0,
      note: "C4"
    }));
  }
  return seg;
}

function splitSegmentsIntoKaraokeLines(segments, maxWordsPerLine = 6) {
  let output = [];
  segments.forEach(seg => {
    const words = seg.words || [];
    if (words.length <= maxWordsPerLine) {
      output.push(seg);
      return;
    }
    for (let i = 0; i < words.length; i += maxWordsPerLine) {
      const chunkWords = words.slice(i, i + maxWordsPerLine);
      const textLine = chunkWords.map(w => w.word).join(" ");
      output.push({
        start: chunkWords[0].start,
        end: chunkWords[chunkWords.length - 1].end,
        text: textLine,
        words: chunkWords
      });
    }
  });
  return output;
}

function getMediaErrorDesc(code) {
  const errors = { 1: "MEDIA_ERR_ABORTED", 2: "MEDIA_ERR_NETWORK", 3: "MEDIA_ERR_DECODE", 4: "MEDIA_ERR_SRC_NOT_SUPPORTED" };
  return errors[code] || "Error desconocido de reproducción";
} 

// ==========================================
// 🎵 PROCESAMIENTO Y CARGA DE PISTAS BASE
// ========================================== 

export async function loadTrackOptionsInStudio() {
  const select = $("studioTrackSelect");
  if (!select) return; 

  select.innerHTML = `<option value="">Selecciona una pista desde Biblioteca</option>`;
  try {
    const tracks = await getLibraryItemsByTypeFromSupabase("pista");
    if (!tracks.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No hay pistas guardadas";
      select.appendChild(option);
      return;
    }
    tracks.forEach((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name} (${item.date ? new Date(item.date).toLocaleDateString() : "sin fecha"})`;
      select.appendChild(option);
    });
  } catch (error) {
    console.error(error);
  }
}

export async function loadSelectedTrackFromLibraryStudio() {
  const select = $("studioTrackSelect");
  const player = $("player");
  let status = $("studioStatus");

  if (!status && player) {
    status = document.createElement("p");
    status.id = "studioStatus";
    status.style.fontSize = "14px";
    status.style.marginTop = "10px";
    player.parentNode.insertBefore(status, player.nextSibling);
  }

  if (!select || !player || !status) return;

  const selectedId = select.value;
  if (!selectedId) {
    toast("⚠️ Selecciona una pista", "warn");
    return;
  }

  // FIX #13: token de secuencia (mismo patrón que karaokeLoadSeq en
  // karaoke.js). Sin él, doble clic o red lenta hacía que la respuesta MÁS
  // VIEJA pisara el estado al final (gana el último fetch, no el último clic).
  const mySeq = ++trackLoadSeq;

  try {
    const item = await getLibraryItemsByIdFromSupabase(selectedId);
    if (mySeq !== trackLoadSeq) return;
    if (!item) {
      toast("⚠️ No se encontró la pista", "warn");
      return;
    }

    studioTrackFileName = item.name;
    studioTrackId = item.id;

        const urlOrBlob = item.file_url || item.audioBlob;

    if (typeof urlOrBlob === 'string') {
      // Descarga ÚNICA: el blob alimenta al reproductor (object URL) y queda
      // guardado para el análisis de pitch. Antes se descargaba dos veces
      // (stream del player + fetch del blob).
      let urlConCacheBuster = urlOrBlob;
      try {
        const parsedUrl = new URL(urlOrBlob, window.location.href);
        parsedUrl.searchParams.set('_cb', String(Date.now()));
        urlConCacheBuster = parsedUrl.toString();
      } catch (_) {
        urlConCacheBuster = urlOrBlob.includes('?')
          ? `${urlOrBlob}&_cb=${Date.now()}`
          : `${urlOrBlob}?_cb=${Date.now()}`;
      }

      console.log("📡 Descargando binario con bypass de caché:", urlConCacheBuster);

      const response = await fetch(urlConCacheBuster);
      if (mySeq !== trackLoadSeq) return;
      if (!response.ok) {
        throw new Error(`No se pudo descargar la pista (HTTP ${response.status})`);
      }
      const blobDescargado = await response.blob();
      if (mySeq !== trackLoadSeq) return;
      studioTrackBlob = blobDescargado;
      // FIX #26: revocar SIEMPRE la URL anterior antes de crear la nueva
      // (antes la rama Blob pisaba dataset.blobUrl sin revocar → fuga).
      if (player.dataset.blobUrl) {
        try { URL.revokeObjectURL(player.dataset.blobUrl); } catch (e) {}
      }
      player.dataset.blobUrl = URL.createObjectURL(studioTrackBlob);
      player.removeAttribute("crossorigin");
      player.src = player.dataset.blobUrl;
    } else if (urlOrBlob instanceof Blob) {
      studioTrackBlob = urlOrBlob;
      if (player.dataset.blobUrl) {
        try { URL.revokeObjectURL(player.dataset.blobUrl); } catch (e) {}
      }
      player.dataset.blobUrl = URL.createObjectURL(urlOrBlob);
      player.src = player.dataset.blobUrl;
    } else {
      throw new Error("Formato de archivo no válido");
    }

    status.innerHTML = `🎵 <strong>Estado:</strong> pista cargada desde Biblioteca (<span style="color:#22c55e;">${escapeHTML(item.name)}</span>)`;
    // Checklist solo con blob verificado (antes marcaba con solo el id).
    refreshStudioChecklist();

  } catch (error) {
    // Una carga vieja que falla tarde no debe borrar el estado de la nueva.
    if (mySeq !== trackLoadSeq) return;
    console.error("Error cargando pista:", error);
    studioTrackId = null;
    studioTrackBlob = null;
    refreshStudioChecklist();
    toast("❌ No se pudo cargar la pista seleccionada: " + error.message, "error");
  }
}

// ==========================================
// 🎙️ GESTIÓN Y DESPLIEGUE DE VOCES / LETRAS
// ==========================================
export async function loadVoiceOptionsInStudio() {
  const select = $("voiceLibrarySelect");
  if (!select) return;

  select.innerHTML = `<option value="">Selecciona un archivo</option>`;
  try {
    const voces = await getLibraryItemsByTypeFromSupabase("voz");
    //const grabaciones = await getLibraryItemsByTypeFromSupabase("grabacion");
    const merged = [...voces];

    console.log(`🔍 Buscando 'voz': se encontraron ${voces.length} coincidencias.`);
    //console.log(`🔍 Buscando 'grabacion': se encontraron ${grabaciones.length} coincidencias.`);

    if (!merged.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No hay voces guardadas";
      select.appendChild(option);
      return;
    }

    merged.forEach((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name} (${item.date ? new Date(item.date).toLocaleDateString() : "sin fecha"})`;
      select.appendChild(option);
    });
  } catch (error) {
    console.error(error);
  }
}

/**
 * Carga el archivo de audio de voz en el reproductor de la tarjeta de VOZ
 */
export async function loadSelectedVoiceFromLibrary() {
  const select = $("voiceLibrarySelect");
  const player = $("selectedVoicePlayer");
  const status = $("selectedVoiceStatus");
  const lyricsText = $("lyricsText");

  if (!select || !player || !status) return;

  const selectedId = select.value;
  if (!selectedId) {
    toast("⚠️ Selecciona un archivo de voz", "warn");
    return;
  }

  // FIX #13: token de sesión (evita que una carga vieja pise la nueva).
  const mySeq = ++voiceLoadSeq;
  try {
    const item = await getLibraryItemsByIdFromSupabase(selectedId);
    if (mySeq !== voiceLoadSeq) return;
    if (!item) {
      toast("⚠️ No se encontró el archivo de voz", "warn");
      return;
    }

    const urlOrBlob = item.file_url || item.audioBlob;

    selectedVoiceId = item.id;

    if (typeof urlOrBlob === 'string') {
      // E6: si antes había un blob: URL activo, revocarla antes de cambiar a string.
      if (player.dataset.blobUrl) {
        try { URL.revokeObjectURL(player.dataset.blobUrl); } catch (e) {}
        player.dataset.blobUrl = "";
      }
      selectedVoiceBlob = urlOrBlob;

      const urlConCacheBuster = urlOrBlob.includes('?')
        ? `${urlOrBlob}&_cb=${Date.now()}`
        : `${urlOrBlob}?_cb=${Date.now()}`;

      player.src = urlConCacheBuster;
    } else if (urlOrBlob instanceof Blob) {
      selectedVoiceBlob = urlOrBlob;
      // FIX #26: revocar la URL de blob anterior si existía (evita fuga).
      if (player.dataset.blobUrl) {
        try { URL.revokeObjectURL(player.dataset.blobUrl); } catch (e) {}
      }
      player.dataset.blobUrl = URL.createObjectURL(urlOrBlob);
      player.src = player.dataset.blobUrl;
    } else {
      selectedVoiceBlob = null;
      player.removeAttribute('src');
      player.load();
    }

    status.textContent = `Estado: voz seleccionada -> ${item.name}`;

    if (lyricsText && item.textoPlano) {
      lyricsText.value = item.textoPlano;
    }

    cargarLetrasEnMonitor();
    refreshStudioChecklist();

  } catch (error) {
    if (mySeq !== voiceLoadSeq) return;
    console.error(error);
    selectedVoiceId = null;
    selectedVoiceBlob = null;
    refreshStudioChecklist();
    toast("❌ No se pudo cargar el archivo de voz seleccionado", "error");
  }
}

export async function loadTextOptionsInStudio() {
  const select =
    document.getElementById("textLibrarySelect") ||
    $("textLibrarySelect");

  if (!select) {
    console.warn("⚠️ No se encontró el selector de letras en Estudio.");
    return;
  }

  select.innerHTML = "";

  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = "Selecciona un archivo";
  select.appendChild(defaultOption);

  try {
    // Solo letras: evita descargar toda la tabla al entrar en Estudio.
    // Con el cache completo ya cargado, esta llamada se resuelve en memoria.
    const textItems = await getLibraryItemsByTypeFromSupabase("texto");

    console.log(`🔍 Buscando letras en Estudio: se encontraron ${textItems.length} coincidencias.`);

    if (!textItems.length) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No hay letras guardadas";
      select.appendChild(option);
      return;
    }

    textItems.forEach(item => {
      const option = document.createElement("option");
      option.value = item.id;
      option.textContent = `${item.name} (${item.date ? new Date(item.date).toLocaleDateString() : "sin fecha"})`;
      select.appendChild(option);
    });

    console.log("🎨 Opciones de letras cargadas correctamente en Estudio.");
  } catch (e) {
    console.error("❌ Error al rellenar el menú de letras:", e);
  }
}

/**
 * 2. CARGAR LA LETRA SELECCIONADA EN EL MONITOR (Se ejecuta al pulsar el botón rosa)
 */
export async function loadSelectedTextFromLibrary() {
  const select = $("textLibrarySelect");
  const status = $("selectedTextStatus");
  const textInput = $("lyricsText");

  if (!select || !status || !textInput) return;

  const selectedId = select.value;
  if (!selectedId) {
    toast("⚠️ Selecciona una letra de la lista primero.", "warn");
    return;
  }

  // FIX #13: token de sesión (evita que una carga vieja pise la nueva).
  const mySeq = ++textLoadSeq;
  try {
    const item = await getLibraryItemsByIdFromSupabase(selectedId);
    if (mySeq !== textLoadSeq) return;
    if (!item) {
      toast("⚠️ No se encontró la letra en la base de datos.", "warn");
      return;
    }

        selectedTextId = item.id;

    const savedText = item.textoPlano || item.metadata?.textoPlano || "";

    if (Array.isArray(item.lyrics) && item.lyrics.length > 0) {
      textSegments = item.lyrics;
      renderKaraokeLyrics(textSegments);

      if (savedText.trim()) {
        // Preferir el texto original: conserva exactamente los saltos de línea
        // con los que el usuario hará los taps. Reconstruir desde item.lyrics
        // perdía las líneas en blanco y, si faltaba `renglon`, unía toda la
        // letra en un solo renglón.
        textInput.value = savedText;
      } else {
        // Compatibilidad con letras antiguas: aceptar tanto lista plana de
        // palabras como lista de segmentos con .words[].
        const flatWords = [];
        textSegments.forEach((seg, segIndex) => {
          if (Array.isArray(seg.words) && seg.words.length) {
            seg.words.forEach((w) => {
              flatWords.push({
                ...w,
                text: w.text || w.word || "",
                renglon: w.renglon ?? seg.renglon ?? (segIndex + 1)
              });
            });
          } else {
            flatWords.push({
              ...seg,
              text: seg.text || seg.word || "",
              renglon: seg.renglon ?? (segIndex + 1)
            });
          }
        });

        let textoFormateadoParaPantalla = "";
        let prevRenglon = null;
        flatWords.forEach((word, index) => {
          const wordText = word.text || word.word || "";
          const renglon = word.renglon ?? prevRenglon ?? 1;
          if (index > 0) {
            textoFormateadoParaPantalla += renglon !== prevRenglon ? "\n" : " ";
          }
          textoFormateadoParaPantalla += wordText;
          prevRenglon = renglon;
        });

        textInput.value = textoFormateadoParaPantalla;
      }

      status.innerHTML = `📄 <strong>Estado:</strong> Letra cargada respetando tus líneas de estrofa original ⚡`;
    } else if (savedText) {
      textInput.value = savedText;
      // Actualizar textSegments para que el monitor refleje el texto plano.
      const flatSegments = segmentarTextoPlano(textInput.value);
      textSegments = flatSegments;
      if (flatSegments.length > 0) {
        renderKaraokeLyrics(flatSegments);
      }
      status.innerHTML = `📄 <strong>Estado:</strong> Letra plana cargada en el monitor ⚡`;
    } else {
      textSegments = [];
      textInput.value = "";
      status.textContent = "Estado: El archivo de texto no contiene palabras válidas.";
    }
    refreshStudioChecklist();
  } catch (error) {
    if (mySeq !== textLoadSeq) return;
    console.error(error);
    selectedTextId = null;
    refreshStudioChecklist();
    toast("❌ No se pudo cargar la letra seleccionada.", "error");
  }
}

// ==========================================
// 📝 MONITOR Y EDICIÓN MANUAL DE LETRAS
// ==========================================

export async function applyCorrectedLyrics() {
  const lyricsText = $("lyricsText");
  const text = $("text");
  const currentTextInput = lyricsText || text;
  // E1: las correcciones SIEMPRE apuntan a la fila de letra (selectedTextId).
  // Nunca a la fila de voz: mezclar una corrección de letra con la voz
  // invalidaba el karaoke ya generado.
  const currentId = selectedTextId;
  const statusId = "selectedTextStatus";
  const status = $(statusId);

  if (!currentTextInput) return;
  const correctedText = currentTextInput.value.trim();

  if (!correctedText) {
    toast("⚠️ No hay texto corregido para aplicar.", "warn");
    return;
  }
  if (!currentId) {
    toast("❌ Carga una letra desde la Biblioteca antes de aplicar correcciones.", "error");
    return;
  }

  try {
    const item = await getLibraryItemsByIdFromSupabase(currentId);
    if (!item) throw new Error("No se encontró el ítem en la base de datos");

    // Procesamos siempre como segmentación manual de texto plano para crear los renglones limpios
    const finalSegments = segmentarTextoPlano(correctedText);
    textSegments = finalSegments;

    renderKaraokeLyrics(textSegments);

    let textoFormateado = "";
    textSegments.forEach((word, index) => {
      textoFormateado += word.text;
      const nextWord = textSegments[index + 1];
      if (nextWord) {
        textoFormateado += (nextWord.renglon !== word.renglon) ? "\n" : " ";
      }
    });

    if (text) text.value = textoFormateado;
    if (lyricsText) lyricsText.value = textoFormateado;

    // Guardar únicamente la estructura limpia en Supabase
    await updateLibraryItemsFromSupabase(currentId, {
      name: item.name,
      textoPlano: correctedText,
      lyrics: finalSegments,
      isSincronizada: false
    });

    if (status) status.textContent = "Estado: letra corregida aplicada y guardada ✅";
    toast("✅ Cambios aplicados y guardados correctamente.", "ok");
  } catch (error) {
    console.error("Error al aplicar la letra corregida:", error);
    if (status) status.textContent = "Estado: Error al guardar las correcciones";
    toast("❌ No se pudieron salvar las modificaciones del monitor.", "error");
  }
}

export function segmentarTextoPlano(texto) {
  if (!texto || texto.trim() === "") return [];

  // Normalizar SOLO los espacios horizontales (incluye NBSP y tabulaciones),
  // sin tocar los saltos de línea. Antes se usaba split(" "), así que una
  // palabra separada por NBSP quedaba pegada a la anterior (dos palabras en
  // una sola barra).
  const textoLimpio = texto.replace(/[^\S\r\n]+/g, ' ').trim();
  const lineas = textoLimpio.split(/\r\n|\r|\n/);
  let palabraGlobalIndex = 1;
  let renglonActual = 0;
  let todasLasPalabras = [];

  lineas.forEach((lineaTexto) => {
    const lineaLimpia = lineaTexto.trim();
    if (!lineaLimpia) return;

    // Numerar SOLO los renglones con contenido. Antes se usaba el índice del
    // split: una línea en blanco desplazaba todos los renglones y, en modo
    // línea, un tap podía caer sobre las palabras de otra línea (o duplicar
    // la primera línea y dejar la última sin palabras).
    renglonActual++;
    const palabrasDeLaLinea = lineaLimpia.split(/\s+/);
    palabrasDeLaLinea.forEach((palabra) => {
      todasLasPalabras.push({
        id: palabraGlobalIndex++,
        text: palabra,
        renglon: renglonActual,
        time: 0 // Usaremos una única marca de tiempo limpia para la sincronización nativa
      });
    });
  });

  return todasLasPalabras;
}

function isFiniteMidi(value) {
  return Number.isFinite(value) && value > 0 && value < 128;
}

function estimateWordWindowsFromLine(lineWords, lineStart, lineEnd) {
  const safeWords = Array.isArray(lineWords) ? lineWords : [];
  const duration = Math.max(0.05, (lineEnd || 0) - (lineStart || 0));

  if (!safeWords.length) return [];

  const totalChars = safeWords.reduce((sum, w) => {
    const txt = (w.text || w.word || "").trim();
    return sum + Math.max(1, txt.length);
  }, 0) || safeWords.length;

  let cursor = lineStart;

  return safeWords.map((w, index) => {
    const txt = (w.text || w.word || "").trim();
    const weight = Math.max(1, txt.length) / totalChars;

    let wordDuration = duration * weight;
    if (index === safeWords.length - 1) {
      wordDuration = Math.max(0.05, lineEnd - cursor);
    }

    const start = cursor;
    const end = cursor + wordDuration;
    cursor = end;

    return {
      ...w,
      text: w.text || w.word || "",
      word: w.word || w.text || "",
      startTime: start,
      start,
      end
    };
  });
}

async function decodeAudioBlobToMono(audioSource) {
  if (!audioSource) throw new Error("No hay audio para analizar pitch.");

  let blob = audioSource;

  if (typeof audioSource === "string") {
    const response = await fetch(audioSource);
    if (!response.ok) {
      throw new Error(`No se pudo descargar el audio para analizar (${response.status}).`);
    }
    blob = await response.blob();
  }

  const arrayBuffer = await blob.arrayBuffer();
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  let audioBuffer;

  try {
    audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
  } finally {
    try {
      await audioCtx.close();
    } catch (_) {}
  }

  if (!audioBuffer) throw new Error("Error al decodificar el audio.");

  const sampleRate = audioBuffer.sampleRate;

  let monoData;

  if (audioBuffer.numberOfChannels === 1) {
    monoData = new Float32Array(audioBuffer.getChannelData(0));
  } else {
    const length = audioBuffer.length;
    monoData = new Float32Array(length);

    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
      const channel = audioBuffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        monoData[i] += channel[i] / audioBuffer.numberOfChannels;
      }
    }
  }

  return { monoData, sampleRate };
}

function getMedianMidi(values) {
  const valid = values.filter(isFiniteMidi).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 0
    ? Math.round((valid[mid - 1] + valid[mid]) / 2)
    : valid[mid];
}

function fillMissingMidis(words, fallbackMidi = 60) {
  if (!Array.isArray(words) || !words.length) return words || [];

  const existing = words.map(w => isFiniteMidi(w.midi) ? w.midi : null);
  const median = getMedianMidi(existing) || fallbackMidi;

  // Nota de referencia por renglón. Antes, si una palabra no se podía analizar,
  // se copiaba la nota válida más cercana aunque estuviera en la línea
  // anterior: una nota equivocada se propagaba a la línea siguiente. Ahora se
  // busca dentro del mismo renglón y, si no hay ninguna, se usa la mediana de
  // ese renglón o la global.
  const lineMedians = new Map();
  const wordsByLine = new Map();

  words.forEach((w) => {
    const key = w.renglon ?? 1;
    if (!wordsByLine.has(key)) wordsByLine.set(key, []);
    wordsByLine.get(key).push(w);
  });

  wordsByLine.forEach((lineWords, key) => {
    const lineMedian = getMedianMidi(lineWords.map(w => w.midi));
    if (isFiniteMidi(lineMedian)) lineMedians.set(key, lineMedian);
  });

  for (let i = 0; i < words.length; i++) {
    if (isFiniteMidi(words[i].midi)) continue;

    const key = words[i].renglon ?? 1;
    let replacement = null;

    for (let left = i - 1; left >= 0; left--) {
      if ((words[left].renglon ?? 1) !== key) continue;
      if (isFiniteMidi(words[left].midi)) {
        replacement = words[left].midi;
        break;
      }
    }

    if (!isFiniteMidi(replacement)) {
      for (let right = i + 1; right < words.length; right++) {
        if ((words[right].renglon ?? 1) !== key) continue;
        if (isFiniteMidi(words[right].midi)) {
          replacement = words[right].midi;
          break;
        }
      }
    }

    if (!isFiniteMidi(replacement)) replacement = lineMedians.get(key);
    words[i].midi = isFiniteMidi(replacement) ? replacement : median;
  }

  return words;
}

// El worker de pitch analiza como máximo los primeros 2048 samples del buffer
// que recibe (es el tamaño de frame que usa el afinador en tiempo real). Antes
// le pasábamos la ventana completa de la palabra (p. ej. 1.5 s), así que solo
// miraba los primeros ~43 ms: muchas veces el ataque consonántico, la cola de
// la palabra anterior o silencio. Esa era la causa de que algunas barras
// aparecieran con una nota que no correspondía a la palabra.
// Ahora partimos la ventana en frames de 2048, elegimos los de mayor energía
// (las vocales) y combinamos sus notas con la mediana.
const WORD_PITCH_FRAME_SIZE = 2048;
const WORD_PITCH_MAX_CANDIDATES = 10;
const WORD_PITCH_MAX_ATTEMPTS = 3;
const WORD_PITCH_MAX_VALID = 3;

function frameRms(frame) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i];
    if (!Number.isFinite(v)) continue;
    sum += v * v;
    count++;
  }
  return count ? Math.sqrt(sum / count) : 0;
}

function framePeak(frame) {
  let peak = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i];
    if (!Number.isFinite(v)) continue;
    const abs = v < 0 ? -v : v;
    if (abs > peak) peak = abs;
  }
  return peak;
}

function boostQuietFrame(frame) {
  // detectPitch descarta frames con RMS < 0.006. Una toma de voz grabada
  // suave puede quedar por debajo y perder la nota (y luego heredar la de la
  // palabra vecina). Si hay señal suficiente, la subimos sin cambiar su forma.
  const peak = framePeak(frame);
  if (peak < 0.002) return frame;
  const rms = frameRms(frame);
  if (rms >= 0.006 || rms <= 0) return frame;
  const gain = Math.min(8, 0.05 / rms);
  const out = new Float32Array(frame.length);
  for (let i = 0; i < frame.length; i++) {
    out[i] = Number.isFinite(frame[i]) ? frame[i] * gain : 0;
  }
  return out;
}

function pickWordPitchFrames(slice) {
  const len = slice.length;
  if (len <= WORD_PITCH_FRAME_SIZE) return [boostQuietFrame(slice)];

  // Evitar los bordes: ahí suele estar la cola de la palabra anterior o el
  // silencio antes de la siguiente. Se analiza el 80% central.
  const margin = Math.floor(len * 0.1);
  const start = margin;
  const end = len - margin;
  const available = end - start;

  if (available <= WORD_PITCH_FRAME_SIZE) {
    const center = Math.max(0, Math.floor((len - WORD_PITCH_FRAME_SIZE) / 2));
    return [boostQuietFrame(slice.slice(center, center + WORD_PITCH_FRAME_SIZE))];
  }

  const span = available - WORD_PITCH_FRAME_SIZE;
  const steps = Math.min(
    WORD_PITCH_MAX_CANDIDATES - 1,
    Math.max(1, Math.floor(span / 512))
  );
  const hop = Math.floor(span / steps);
  const candidates = [];

  for (let k = 0; k <= steps; k++) {
    const offset = start + k * hop;
    const frame = slice.slice(offset, offset + WORD_PITCH_FRAME_SIZE);
    candidates.push({ frame, rms: frameRms(frame) });
  }

  candidates.sort((a, b) => b.rms - a.rms);
  return candidates
    .slice(0, WORD_PITCH_MAX_ATTEMPTS)
    .map(c => boostQuietFrame(c.frame));
}

function combineWordMidis(midis) {
  if (!midis.length) return null;
  if (midis.length === 1) return midis[0];
  if (midis.length === 2) {
    // Dos frames que coinciden (±1 semitono) se promedian. Si están a una
    // octava o más, el primero es el de mayor energía y se usa como referencia;
    // la mediana de dos valores muy separados daría una nota inventada.
    return Math.abs(midis[0] - midis[1]) <= 1
      ? getMedianMidi(midis)
      : midis[0];
  }
  return getMedianMidi(midis);
}

async function detectWordMidi(audioController, slice, sampleRate) {
  const frames = pickWordPitchFrames(slice);
  const midis = [];
  const FREQ_MIN = 50;
  const FREQ_MAX = 2000;

  for (const frame of frames) {
    try {
      const freq = await audioController.detectPitch(frame, sampleRate);
      if (typeof freq === "number" && freq > 0 && freq >= FREQ_MIN && freq <= FREQ_MAX) {
        const midi = frequencyToMidi(freq);
        if (isFiniteMidi(midi)) midis.push(midi);
        // Dos frames que coinciden ya son suficientes; si no, se pide un
        // tercero y decide la mediana.
        if (midis.length >= 2 && Math.abs(midis[0] - midis[1]) <= 1) break;
        if (midis.length >= WORD_PITCH_MAX_VALID) break;
      }
    } catch (err) {
      console.warn("⚠️ Error detectando pitch para frame de palabra:", err);
    }
  }

  return combineWordMidis(midis);
}

/**
 * Analiza una línea cantada y devuelve, en un único punto, el tramo realmente
 * cantado y la segmentación por palabras.
 *
 * En modo línea el usuario solo marca el inicio de cada línea: el hueco hasta
 * el siguiente tap (silencio, instrumental, outro) se repartía entre las
 * palabras y el análisis de pitch acababa mirando la palabra vecina o el
 * vacío. Antes esta lógica estaba duplicada en tres sitios (conversión
 * línea→palabra, conversión de karaokes existentes y retime de líneas), cada
 * uno con sus propios frames RMS y sus propios umbrales.
 *
 * Pasos:
 *  1. Tramo cantado: frames de 2048 samples (hop 1024) con umbral robusto
 *     (percentil 90 de los RMS, `max(0.004, referencia * 0.03)`) y un margen
 *     de -80 ms al inicio / +120 ms al final.
 *  2. Valles de energía: frames de 512 samples (hop 256) dentro del tramo
 *     cantado; los bloques de frames por debajo de `max(0.002, maxRms * 0.30)`
 *     son silencios y cada uno es un candidato a corte entre palabras.
 *  3. Reparto: se eligen (palabras - 1) cortes por programación dinámica,
 *     respetando el orden temporal del canto y una duración mínima por
 *     palabra, y se asigna cada palabra al segmento resultante.
 *
 * Devuelve `{ span, palabras }`:
 *  - `span`: `{ start, end }` en segundos con el tramo cantado, o `null` si no
 *    se detecta voz en la línea.
 *  - `palabras`: objetos `{ text, word, renglon, parte, start, end }`. Si
 *    `palabrasLinea` llega vacío, `palabras` queda vacío y solo es útil el
 *    `span`.
 */
function segmentarLineaPorValles(monoData, sampleRate, startLine, endLine, palabrasLinea = [], renglonNum = 1, parte = "P1") {
  const items = (Array.isArray(palabrasLinea) ? palabrasLinea : [])
    .map((w) => {
      if (typeof w === "string") return { text: w, word: w };
      const text = w?.text || w?.word || "";
      return { text, word: w?.word || w?.text || "" };
    })
    .filter((it) => it.text);

  // --- 1. Tramo realmente cantado ---
  const lineStartSample = Math.max(0, Math.floor(startLine * sampleRate));
  const lineEndSample = Math.min(monoData.length, Math.floor(endLine * sampleRate));
  const voiceFrameSize = 2048;
  const voiceHop = 1024;

  let span = null;

  if (lineEndSample - lineStartSample >= voiceFrameSize) {
    const frames = [];
    let maxRms = 0;

    for (let offset = lineStartSample; offset + voiceFrameSize <= lineEndSample; offset += voiceHop) {
      let sum = 0;
      for (let i = 0; i < voiceFrameSize; i++) {
        const v = monoData[offset + i];
        if (Number.isFinite(v)) sum += v * v;
      }
      const rms = Math.sqrt(sum / voiceFrameSize);
      frames.push({ offset, rms });
      if (rms > maxRms) maxRms = rms;
    }

    if (frames.length && maxRms > 0) {
      // Referencia robusta: percentil 90 en vez del pico absoluto, para que un
      // golpe de consonante (p/t/k) no eleve el umbral y borre las vocales.
      const sortedRms = frames.map((f) => f.rms).sort((a, b) => a - b);
      const referenceRms = sortedRms[Math.floor(sortedRms.length * 0.9)] || maxRms;

      // Umbral relativo a la referencia (-30 dB aprox.), con un piso absoluto
      // para no confundir el ruido de fondo con voz.
      const threshold = Math.max(0.004, referenceRms * 0.03);
      let first = null;
      let last = null;

      for (const frame of frames) {
        if (frame.rms < threshold) continue;
        if (!first) first = frame;
        last = frame;
      }

      if (first && last) {
        span = {
          start: Math.max(startLine, first.offset / sampleRate - 0.08),
          end: Math.min(endLine, (last.offset + voiceFrameSize) / sampleRate + 0.12)
        };
      }
    }
  }

  const spanStart = span ? span.start : startLine;
  const spanEnd = span ? span.end : endLine;
  const spanDuration = spanEnd - spanStart;

  if (!items.length) return { span, palabras: [] };

  // Convierte los segmentos (en segundos) en palabras con los metadatos de la
  // línea. Nunca se invierten los tiempos ni se invade el segmento siguiente.
  const construirPalabras = (segmentos) => items.map((it, idx) => {
    const seg = segmentos[idx] || { start: spanStart, end: spanEnd };
    const siguiente = segmentos[idx + 1];
    let start = Number.isFinite(seg.start) ? seg.start : spanStart;
    let end = Number.isFinite(seg.end) ? seg.end : spanEnd;
    if (end < start) end = start;

    // Duración mínima visible, sin pasar del comienzo de la palabra siguiente.
    const minEnd = Math.min(start + 0.05, siguiente ? siguiente.start : Infinity);
    if (end < minEnd) end = minEnd;
    if (end < start) end = start;

    return {
      text: it.text,
      word: it.word,
      renglon: renglonNum,
      parte,
      start,
      end
    };
  });

  // Respaldo: reparto proporcional a la longitud del texto.
  const repartoProporcional = (desde, duracionTotal) => {
    const totalChars = items.reduce((acc, it) => acc + Math.max(1, it.text.length), 0) || items.length;
    let cursor = desde;
    return items.map((it) => {
      const peso = Math.max(1, it.text.length) / totalChars;
      const dur = Math.max(0.15, duracionTotal * peso);
      const seg = { start: cursor, end: cursor + dur };
      cursor += dur;
      return seg;
    });
  };

  if (spanDuration <= 0.1) {
    // Sin voz detectable: repartir uniformemente
    return { span, palabras: construirPalabras(repartoProporcional(startLine, spanDuration)) };
  }

  // --- 2. Valles de energía dentro del tramo cantado ---
  const startSample = Math.max(0, Math.floor(spanStart * sampleRate));
  const endSample = Math.min(monoData.length, Math.floor(spanEnd * sampleRate));
  const frameSize = 512; // ~11.6 ms a 44.1 kHz
  const hop = 256;

  const rmsFrames = [];
  for (let offset = startSample; offset + frameSize <= endSample; offset += hop) {
    let sum = 0;
    for (let j = 0; j < frameSize; j++) {
      const v = monoData[offset + j];
      if (Number.isFinite(v)) sum += v * v;
    }
    rmsFrames.push({ offset, rms: Math.sqrt(sum / frameSize) });
  }

  if (!rmsFrames.length) {
    return { span, palabras: construirPalabras(repartoProporcional(spanStart, spanDuration)) };
  }

  let maxRms = 0;
  for (const frame of rmsFrames) {
    if (frame.rms > maxRms) maxRms = frame.rms;
  }

  // Umbral relativo (30 % del RMS máximo del tramo)
  const threshold = Math.max(0.002, maxRms * 0.30);

  // Regiones de silencio: bloques de frames por debajo del umbral. Cada
  // región es un candidato a corte entre palabras. Se detectan los bloques
  // completos (y no mínimos sueltos) porque dentro de un silencio el ruido
  // genera decenas de mínimos y elegirlos al azar descuadraba las palabras.
  const regiones = [];
  let inicioRegion = -1;
  for (let f = 0; f < rmsFrames.length; f++) {
    const silencioso = rmsFrames[f].rms < threshold;
    if (silencioso && inicioRegion < 0) inicioRegion = f;
    if (!silencioso && inicioRegion >= 0) {
      regiones.push({
        desde: rmsFrames[inicioRegion].offset,
        hasta: rmsFrames[f - 1].offset,
        ini: inicioRegion,
        fin: f - 1
      });
      inicioRegion = -1;
    }
  }
  if (inicioRegion >= 0) {
    regiones.push({
      desde: rmsFrames[inicioRegion].offset,
      hasta: rmsFrames[rmsFrames.length - 1].offset,
      ini: inicioRegion,
      fin: rmsFrames.length - 1
    });
  }

  // Cada región se puntúa por duración y limpieza: un buen corte es un
  // silencio largo y sin voz. El punto de corte es el frame más silencioso.
  // Las regiones demasiado cortas son ruido, no cortes entre palabras.
  const minRegionSamples = sampleRate * 0.02;
  const regionesUtiles = regiones.filter((r) => r.hasta - r.desde >= minRegionSamples);

  let candidatos = regionesUtiles.map((r) => {
    let idxMin = r.ini;
    let suma = 0;
    for (let f = r.ini; f <= r.fin; f++) {
      suma += rmsFrames[f].rms;
      if (rmsFrames[f].rms < rmsFrames[idxMin].rms) idxMin = f;
    }
    const media = suma / (r.fin - r.ini + 1);
    const duracion = (r.hasta - r.desde) / sampleRate;
    return {
      desde: r.desde,
      hasta: r.hasta,
      punto: rmsFrames[idxMin].offset,
      score: duracion * (1 - Math.min(1, media / (maxRms || 1)))
    };
  });

  if (candidatos.length > 600) {
    // Techo de seguridad: con audio muy ruidoso pueden aparecer miles de
    // regiones y la selección por programación dinámica se dispararía. Nos
    // quedamos con las mejores y mantenemos el orden temporal.
    candidatos = candidatos
      .sort((a, b) => b.score - a.score)
      .slice(0, 600)
      .sort((a, b) => a.desde - b.desde);
  }

  const needed = items.length - 1;

  // Selección de cortes por programación dinámica: se eligen (palabras - 1)
  // silencios maximizando la calidad total y respetando una duración mínima
  // por palabra (así ninguna palabra se queda con un retazo de 20 ms).
  const seleccionarCortes = (minSamples) => {
    if (needed <= 0 || !candidatos.length) return [];

    const NEG = -Infinity;
    const filas = [];
    const padres = [];

    for (let k = 1; k <= needed; k++) {
      const fila = new Array(candidatos.length).fill(NEG);
      const padre = new Array(candidatos.length).fill(-1);

      for (let j = 0; j < candidatos.length; j++) {
        const c = candidatos[j];
        // La última palabra también necesita sitio antes del final del tramo.
        if (endSample - c.hasta < minSamples) continue;

        if (k === 1) {
          if (c.desde - startSample < minSamples) continue;
          fila[j] = c.score;
        } else {
          const previa = filas[k - 2];
          let mejor = NEG;
          let mejorI = -1;
          for (let i = 0; i < j; i++) {
            if (previa[i] === NEG) continue;
            if (c.desde - candidatos[i].hasta < minSamples) continue;
            if (previa[i] > mejor) {
              mejor = previa[i];
              mejorI = i;
            }
          }
          if (mejorI < 0) continue;
          fila[j] = mejor + c.score;
          padre[j] = mejorI;
        }
      }

      filas.push(fila);
      padres.push(padre);
    }

    const ultima = filas[needed - 1];
    let mejorJ = -1;
    for (let j = 0; j < candidatos.length; j++) {
      if (ultima[j] === NEG) continue;
      if (mejorJ < 0 || ultima[j] > ultima[mejorJ]) mejorJ = j;
    }
    if (mejorJ < 0) return [];

    const elegidos = [];
    let j = mejorJ;
    for (let k = needed; k >= 1; k--) {
      elegidos.push(candidatos[j]);
      j = padres[k - 1][j];
      if (j < 0) break;
    }
    return elegidos.reverse();
  };

  let cortes = seleccionarCortes(sampleRate * 0.15);
  if (cortes.length < needed) {
    // Faltan cortes: se relaja el mínimo. Es preferible un corte corto a
    // repartirse el tramo a ciegas.
    cortes = seleccionarCortes(sampleRate * 0.08);
    if (cortes.length < needed) cortes = seleccionarCortes(sampleRate * 0.04);
  }

  const offsets = [startSample, ...cortes.map((c) => c.punto), endSample];
  const segmentos = [];
  for (let l = 0; l < offsets.length - 1; l++) {
    segmentos.push({
      start: offsets[l] / sampleRate,
      end: offsets[l + 1] / sampleRate
    });
  }

  // Si sobran segmentos se fusionan con el anterior; si faltan, se divide el
  // segmento más largo hasta tener uno por palabra.
  while (segmentos.length > items.length) {
    segmentos[segmentos.length - 2].end = segmentos[segmentos.length - 1].end;
    segmentos.pop();
  }

  while (segmentos.length < items.length) {
    let maxIdx = 0;
    let maxLen = -1;
    segmentos.forEach((seg, idx) => {
      const len = seg.end - seg.start;
      if (len > maxLen) {
        maxLen = len;
        maxIdx = idx;
      }
    });
    const target = segmentos[maxIdx];
    const mid = (target.start + target.end) / 2;
    segmentos.splice(maxIdx, 1, { start: target.start, end: mid }, { start: mid, end: target.end });
  }

  // --- 3. Asignar cada palabra a su segmento ---
  return { span, palabras: construirPalabras(segmentos) };
}


function retimeWordsToSpan(words, spanStart, spanEnd) {
  if (!Array.isArray(words) || !words.length) return;

  const span = spanEnd - spanStart;
  if (!(span > 0)) return;

  // Pesos por longitud de texto (no por la duración anterior: la última
  // palabra absorbía todo el hueco hasta el siguiente tap y quedaba inflada).
  const weights = words.map((w) => {
    const txt = (w.text || w.word || "").trim();
    return Math.max(1, txt.length);
  });
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || words.length;

  // Reservar un mínimo por palabra ANTES de repartir el resto: si el tramo
  // cantado es muy corto y hay muchas palabras, el reparto proporcional podía
  // dejar a la última con start > end (duración negativa).
  const minDuration = Math.min(0.05, span / words.length);
  const distributable = Math.max(0, span - minDuration * words.length);

  let cursor = spanStart;

  words.forEach((w, index) => {
    const isLast = index === words.length - 1;
    const share = minDuration + distributable * (weights[index] / totalWeight);
    const duration = isLast
      ? Math.max(minDuration, spanEnd - cursor)
      : share;

    const start = cursor;
    const end = Math.min(spanEnd, cursor + duration);

    w.start = start;
    w.startTime = start;
    w.end = end;
    cursor = end;
  });
}

function retimeLinesToVoicedSpan(timedWords, monoData, sampleRate) {
  if (!Array.isArray(timedWords) || !timedWords.length) return;

  // Se agrupa por renglón Y parte: en un dúo, P1 y P2 pueden cantar tramos
  // distintos de la misma línea; mezclarlos haría que el recorte al tramo con
  // voz y el reparto por longitud se comieran la alternancia entre ambos.
  const lines = new Map();
  timedWords.forEach((w) => {
    const renglon = w.renglon ?? 1;
    const parte = w.parte ?? "P1";
    const key = `${renglon}|${parte}`;
    if (!lines.has(key)) lines.set(key, { renglon, parte, words: [] });
    lines.get(key).words.push(w);
  });

  for (const { renglon, parte, words } of lines.values()) {
    if (!words.length) continue;

    words.sort((a, b) => {
      const sa = Number(a.start ?? a.startTime ?? 0);
      const sb = Number(b.start ?? b.startTime ?? 0);
      return sa - sb;
    });

    const lineStart = Math.min(...words.map(w => Number(w.start ?? w.startTime ?? 0)));
    const lineEnd = Math.max(...words.map(w => Number(w.end ?? (w.start ?? w.startTime ?? 0))));
    if (!(lineEnd > lineStart)) continue;

    // La misma función unificada detecta el tramo cantado; aquí solo se usa
    // el `span` porque las palabras ya existen y se reparten aparte.
    const { span } = segmentarLineaPorValles(monoData, sampleRate, lineStart, lineEnd, [], renglon, parte);
    if (!span) continue;

    const originalSpan = lineEnd - lineStart;
    const voicedSpan = span.end - span.start;

    // Si el recorte es mínimo, no tocar nada. Si es enorme (posible fallo del
    // detector de voz), tampoco: comprimir todas las palabras en un suspiro
    // sería peor que dejarlas repartidas. El umbral es bajo (5 %) porque en
    // modo línea es normal que el hueco hasta el siguiente tap incluya un
    // interludio largo.
    if (voicedSpan < 0.3) continue;
    if (voicedSpan < originalSpan * 0.05) continue;
    if (Math.abs(voicedSpan - originalSpan) < 0.15) continue;

    retimeWordsToSpan(words, span.start, span.end);
  }
}

async function analyzePitchForTimedWords(audioSource, timedWords, options = {}) {
  if (!audioSource) {
    console.warn("⚠️ No hay audio fuente para analizar pitch.");
    return fillMissingMidis(
      timedWords.map(w => ({ ...w, midi: null })),
      60
    );
  }

  const { monoData, sampleRate } = await decodeAudioBlobToMono(audioSource);

  if (options.trimLineSilence) {
    retimeLinesToVoicedSpan(timedWords, monoData, sampleRate);
  }

  const audioController = getAudioController();

  const analyzedWords = [];

  for (const w of timedWords) {
    const start = Math.max(0, Number(w.start ?? w.startTime ?? 0));
    const end = Math.max(start + 0.05, Number(w.end ?? (start + 0.3)));

    const startSample = Math.max(0, Math.floor(start * sampleRate));
    const endSample = Math.min(monoData.length, Math.floor(end * sampleRate));

    let midi = null;

    if (endSample - startSample >= 256) {
      const slice = monoData.slice(startSample, endSample);
      midi = await detectWordMidi(audioController, slice, sampleRate);
    }

    analyzedWords.push({
      ...w,
      text: w.text || w.word || "",
      word: w.word || w.text || "",
      midi: isFiniteMidi(midi) ? midi : null
    });
  }

  return fillMissingMidis(analyzedWords, 60);
}

function groupWordsToKaraokeSegments(words) {
  if (!Array.isArray(words) || !words.length) return [];

  const grouped = new Map();

  words.forEach((w) => {
    const renglon = w.renglon || 1;
    if (!grouped.has(renglon)) {
      grouped.set(renglon, []);
    }
    grouped.get(renglon).push(w);
  });

  const segments = [];

  const makeSegment = (normalizedWords) => {
    if (!normalizedWords.length) return null;

    return {
      start: normalizedWords[0]?.start || 0,
      end: normalizedWords[normalizedWords.length - 1]?.end || 0,
      text: normalizedWords.map(w => w.word).join(" "),
      parte: normalizedWords[0]?.parte || "P1",
      // Conservar el renglón permite que un futuro reproceso (o la vista de
      // letra) siga agrupando las palabras de la misma línea aunque un
      // renglón se haya partido en varios segmentos P1/P2.
      renglon: normalizedWords[0]?.renglon ?? null,
      midi: normalizedWords[0]?.midi || 60,
      words: normalizedWords
    };
  };

  for (const [, rowWords] of grouped.entries()) {
    const ordered = [...rowWords].sort((a, b) => {
      const sa = Number(a.start ?? a.startTime ?? 0);
      const sb = Number(b.start ?? b.startTime ?? 0);
      return sa - sb;
    });

    const normalizedWords = ordered.map((w, idx) => {
      const start = Number(w.start ?? w.startTime ?? 0);
      // Respeta el end original si existe. Si no existe, usa una duración fija
      // corta (0.3 s) en lugar del start de la siguiente palabra, para dejar
      // silencio entre palabras cuando corresponda.
      const end = Number(
        w.end ?? (start + 0.3)
      );

      return {
        word: w.word || w.text || "",
        text: w.text || w.word || "",
        start,
        end,
        midi: isFiniteMidi(w.midi) ? w.midi : 60,
        parte: w.parte || "P1",
        renglon: w.renglon ?? null
      };
    });

    // Un segmento no puede mezclar P1 y P2: drawRegion filtra por seg.parte,
    // así que las palabras de la otra parte se dibujarían con el color y el
    // estado equivocados. Se corta el renglón en tramos de una misma parte.
    let run = [];
    for (const word of normalizedWords) {
      if (run.length && word.parte !== run[0].parte) {
        const seg = makeSegment(run);
        if (seg) segments.push(seg);
        run = [];
      }
      run.push(word);
    }

    const lastSeg = makeSegment(run);
    if (lastSeg) segments.push(lastSeg);
  }

  return segments.sort((a, b) => (a.start || 0) - (b.start || 0));
}

/**
 * Valida y corrige automáticamente problemas de tiempo en un array de palabras:
 *  - tiempos negativos (start < 0) → se ajustan a 0
 *  - orden desordenado (start menor al anterior) → se reordena por start
 *  - duración inválida (end <= start) → se asigna end = start + 0.15 s
 *  - solapamiento con palabra vecina → se ajustan los límites para no solaparse
 *
 * Devuelve { words: palabrasCorregidas, problemas: Array<{palabra, problema, sugerencia}> }
 */
function validarYCorregirTiempos(words, tolerancia = 0) {
  if (!Array.isArray(words) || !words.length) {
    return { words: [], problemas: [] };
  }

  const MAX_ITER = 10;
  let corregidas = words.map((w) => ({ ...w }));
  let problemas = [];

  for (let iter = 0; iter < MAX_ITER; iter++) {
    problemas = [];

    // Redondear tiempos a 3 decimales para evitar problemas de precisión de punto flotante
    // (ej. 0.19999999999999998 en lugar de 0.2 al leer de Supabase)
    corregidas.forEach((w) => {
      if (Number.isFinite(w.start)) w.start = Math.round(w.start * 1000) / 1000;
      if (Number.isFinite(w.startTime)) w.startTime = Math.round(w.startTime * 1000) / 1000;
      if (Number.isFinite(w.end)) w.end = Math.round(w.end * 1000) / 1000;
    });

    // 1. Detectar orden desordenado ANTES de ordenar (comparar start de cada palabra con la anterior en el orden original)
    for (let i = 1; i < corregidas.length; i++) {
      const prevStart = Number(corregidas[i - 1].start ?? corregidas[i - 1].startTime ?? 0);
      const currStart = Number(corregidas[i].start ?? corregidas[i].startTime ?? 0);
      if (!Number.isFinite(currStart) || !Number.isFinite(prevStart)) continue;
      if (currStart < prevStart - tolerancia) {
        problemas.push({
          palabra: corregidas[i].text || corregidas[i].word || `(${i + 1})`,
          problema: "orden desordenado",
          sugerencia: `start >= ${prevStart.toFixed(2)}`
        });
      }
    }

    // 2. Ordenar por start ascendente
    corregidas.sort((a, b) => {
      const sa = Number(a.start ?? a.startTime ?? 0);
      const sb = Number(b.start ?? b.startTime ?? 0);
      return sa - sb;
    });

    // 3. Tiempos negativos → 0
    corregidas.forEach((w, i) => {
      const start = Number(w.start ?? w.startTime ?? 0);
      if (start < -tolerancia) {
        problemas.push({
          palabra: w.text || w.word || `(${i + 1})`,
          problema: "tiempo negativo",
          sugerencia: "start = 0"
        });
        w.start = 0;
        w.startTime = 0;
      } else if (start < 0) {
        w.start = 0;
        w.startTime = 0;
      }
    });

    // 4. Duración inválida (end <= start) → end = start + 0.15
    const MIN_DUR = 0.05;
    corregidas.forEach((w, i) => {
      const start = Number(w.start ?? w.startTime ?? 0);
      const end = Number(w.end ?? (start + 0.3));
      if (!Number.isFinite(end) || end <= start + tolerancia) {
        problemas.push({
          palabra: w.text || w.word || `(${i + 1})`,
          problema: "duración inválida",
          sugerencia: `end = start + ${MIN_DUR}`
        });
        w.end = start + MIN_DUR;
      }
    });

    // 5. Solapamiento con la palabra anterior → start = previo.end
    for (let i = 1; i < corregidas.length; i++) {
      const prevEnd = Number(corregidas[i - 1].end ?? (corregidas[i - 1].start ?? corregidas[i - 1].startTime ?? 0) + 0.3);
      const currStart = Number(corregidas[i].start ?? corregidas[i].startTime ?? 0);
      if (currStart < prevEnd - tolerancia) {
        problemas.push({
          palabra: corregidas[i].text || corregidas[i].word || `(${i + 1})`,
          problema: "solapamiento con palabra anterior",
          sugerencia: `start = ${prevEnd.toFixed(2)}`
        });
        corregidas[i].start = prevEnd;
        corregidas[i].startTime = prevEnd;
        // Reajustar end si quedó menor o igual al nuevo start
        const currEnd = Number(corregidas[i].end ?? (currStart + 0.3));
        if (currEnd <= prevEnd + tolerancia) {
          corregidas[i].end = prevEnd + MIN_DUR;
        }
      }
    }

    // 6. Solapamiento con la palabra siguiente → end = siguiente.start
    for (let i = 0; i < corregidas.length - 1; i++) {
      const currEnd = Number(corregidas[i].end ?? (corregidas[i].start ?? corregidas[i].startTime ?? 0) + 0.3);
      const nextStart = Number(corregidas[i + 1].start ?? corregidas[i + 1].startTime ?? 0);
      if (currEnd > nextStart + tolerancia) {
        problemas.push({
          palabra: corregidas[i].text || corregidas[i].word || `(${i + 1})`,
          problema: "solapamiento con palabra siguiente",
          sugerencia: `end = ${nextStart.toFixed(2)}`
        });
        corregidas[i].end = nextStart;
        // Asegurar que end siga siendo > start
        const currStart = Number(corregidas[i].start ?? corregidas[i].startTime ?? 0);
        if (corregidas[i].end <= currStart + tolerancia) {
          corregidas[i].end = currStart + MIN_DUR;
        }
      }
    }

    // 7. Duración mínima visible por palabra (evita barras amontonadas o invisibles)
    const MIN_WORD_DURATION = 0.2;
    corregidas.forEach((w, i) => {
      const start = Number(w.start ?? w.startTime ?? 0);
      const end = Number(w.end ?? start + 0.3);
      if (Number.isFinite(start) && Number.isFinite(end) && (end - start) < MIN_WORD_DURATION - tolerancia) {
        problemas.push({
          palabra: w.text || w.word || `(${i + 1})`,
          problema: "duración muy corta",
          sugerencia: `end = start + ${MIN_WORD_DURATION}`
        });
        w.end = start + MIN_WORD_DURATION;
      }
    });

    // 8. Gap mínimo entre palabras consecutivas (evita barras pegadas visualmente)
    const MIN_WORD_GAP = 0.05;
    for (let i = 0; i < corregidas.length - 1; i++) {
      const currEnd = Number(corregidas[i].end ?? (corregidas[i].start ?? corregidas[i].startTime ?? 0) + 0.3);
      const nextStart = Number(corregidas[i + 1].start ?? corregidas[i + 1].startTime ?? 0);
      const gap = nextStart - currEnd;
      if (Number.isFinite(currEnd) && Number.isFinite(nextStart) && gap > tolerancia && gap < MIN_WORD_GAP - tolerancia) {
        // Reducir end de la actual para dejar gap mínimo con la siguiente
        const nuevoEnd = nextStart - MIN_WORD_GAP;
        const currStart = Number(corregidas[i].start ?? corregidas[i].startTime ?? 0);
        // Si reducir el end dejaría duración menor al mínimo visible (0.2s),
        // mover el start de la siguiente palabra en lugar de comprimir la actual.
        if (nuevoEnd - currStart >= MIN_WORD_DURATION - tolerancia) {
          problemas.push({
            palabra: corregidas[i].text || corregidas[i].word || `(${i + 1})`,
            problema: "gap muy pequeño con siguiente",
            sugerencia: `end = ${nuevoEnd.toFixed(2)}`
          });
          corregidas[i].end = nuevoEnd;
        } else {
          // Si no cabe gap sin dejar duración negativa, mover start de la siguiente
          const nuevoStart = currEnd + MIN_WORD_GAP;
          const nextEnd = Number(corregidas[i + 1].end ?? (nuevoStart + 0.3));
          if (nextEnd > nuevoStart + tolerancia) {
            problemas.push({
              palabra: corregidas[i + 1].text || corregidas[i + 1].word || `(${i + 2})`,
              problema: "gap muy pequeño con anterior",
              sugerencia: `start = ${nuevoStart.toFixed(2)}`
            });
            corregidas[i + 1].start = nuevoStart;
            corregidas[i + 1].startTime = nuevoStart;
          }
        }
      }
    }

    if (problemas.length === 0) {
      return { words: corregidas, problemas: [] };
    }
  }

  // No convergió tras MAX_ITER iteraciones. Devolvemos lo mejor que se pudo corregir
  // y los problemas restantes para que el llamante los vea.
  return { words: corregidas, problemas };
}

// ==========================================
// 🎼 REPROCESO DE KARAOKES YA GUARDADOS
// ==========================================
// Los karaokes antiguos conservan los tiempos y las notas que se calcularon
// con el analizador anterior (solo miraba los primeros 43 ms de cada palabra).
// En vez de pedir al usuario que repita los taps de todas las canciones, esta
// herramienta reutiliza los tiempos ya guardados, recorta cada línea al tramo
// realmente cantado y vuelve a detectar las notas con el analizador nuevo.
// La fuente de audio preferida es la voz de la biblioteca emparejada por
// nombre; si no hay voz, se puede intentar con el audio del propio karaoke.

const REPROCESS_MATCH_MIN_SCORE = 60;
let reprocesandoKaraokes = false;

function normalizarNombreCancion(nombre) {
  return String(nombre ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\.[a-z0-9]{2,5}$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STEM_SUFFIXES = [
  "voz principal",
  "lead vocals",
  "main vocals",
  "backing track",
  "lead vocal",
  "main vocal",
  "voz 1",
  "voz 2",
  "vocals",
  "vocal",
  "acapella",
  "a capella",
  "pista",
  "instrumental",
  "inst",
  "karaoke",
  "backing",
  "coros",
  "coro",
  "stems",
  "stem",
  "voz"
];

function quitarSufijoStem(nombre) {
  let base = normalizarNombreCancion(nombre);
  let changed = true;

  while (changed) {
    changed = false;
    for (const suffix of STEM_SUFFIXES) {
      const re = new RegExp(`(?:^|\\s)${suffix.replace(/ /g, "\\s+")}$`, "i");
      if (!re.test(base)) continue;

      const next = base.replace(re, "").trim();
      // No dejar bases de 1-2 letras: "La Voz" → "la" no debe emparejar con
      // cualquier canción que empiece por "la".
      if (next.length >= 3) {
        base = next;
        changed = true;
        break;
      }
    }
  }

  return base;
}

function puntuarVozParaKaraoke(karaokeName, vozName) {
  const kFull = normalizarNombreCancion(karaokeName);
  const vFull = normalizarNombreCancion(vozName);
  if (!kFull || !vFull) return 0;
  if (kFull === vFull) return 100;

  const kBase = quitarSufijoStem(karaokeName);
  const vBase = quitarSufijoStem(vozName);

  if (kBase.length >= 3 && kBase === vBase) return 90;

  if (kBase.length >= 5 && vBase.length >= 5) {
    if (kBase.includes(vBase) || vBase.includes(kBase)) {
      const ratio = Math.min(kBase.length, vBase.length) / Math.max(kBase.length, vBase.length);
      if (ratio >= 0.4) return Math.round(50 + ratio * 30);
    }
  }

  const kTokens = new Set(kBase.split(" ").filter(t => t.length > 1 || /^\d+$/.test(t)));
  const vTokens = new Set(vBase.split(" ").filter(t => t.length > 1 || /^\d+$/.test(t)));
  if (!kTokens.size || !vTokens.size) return 0;

  let common = 0;
  kTokens.forEach((token) => {
    if (vTokens.has(token)) common++;
  });
  const union = kTokens.size + vTokens.size - common;
  const jaccard = union > 0 ? common / union : 0;
  return jaccard >= 0.6 ? Math.round(jaccard * 60) : 0;
}

function metadataObjeto(item) {
  const raw = item?.metadata;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
  }
  return {};
}

function mismoArchivoFuente(karaoke, pista) {
  if (!karaoke || !pista) return false;
  if (pista.file_path && karaoke.file_path === pista.file_path) return true;
  if (pista.file_url && karaoke.file_url === pista.file_url) return true;
  return false;
}

function nombreKaraokeCoincide(nombreKaraoke, nombrePista) {
  const nombre = String(nombrePista || "");
  if (!nombre) return false;
  const actual = String(nombreKaraoke || "");
  return actual === nombre || actual === `${nombre} - [KARAOKE]`;
}

function esKaraokeDerivado(karaoke) {
  const meta = metadataObjeto(karaoke);
  if (meta.isModifiedTono === true) return true;
  const semitonos = Number(meta.pitchShiftedSemitones);
  return Number.isFinite(semitonos) && semitonos !== 0;
}

/**
 * Elige la fila de karaoke que corresponde a una pista concreta.
 *
 * La identidad principal es metadata.sourceTrackId. Así dos canciones con el
 * MISMO nombre pero archivos distintos no se pisan. Para filas antiguas sin
 * esa clave se usa el audio reutilizado (file_path/file_url) y, solo como
 * último recurso, el nombre cuando no hay ambigüedad ni otro audio conocido.
 *
 * @returns {object|null} fila existente o null si hay que crear una nueva.
 */
export function buscarKaraokeExistenteParaPista(allItems, { sourceTrackId, pista, name } = {}) {
  const karaokes = (allItems || []).filter((k) => k && k.type === "karaoke");

  // 1) Identidad explícita (karaokes creados desde esta versión). Se excluyen
  // los derivados (cambios de tono): son otra fila, no la pista original.
  if (sourceTrackId) {
    const porIdentidad = karaokes.find((k) => {
      if (esKaraokeDerivado(k)) return false;
      const meta = metadataObjeto(k);
      return meta.sourceTrackId && String(meta.sourceTrackId) === String(sourceTrackId);
    });
    if (porIdentidad) return porIdentidad;
  }

  // 2) Filas antiguas: mismo audio. Solo se consideran las que aún no están
  // ligadas a otra pista, para no robar el karaoke de otra canción.
  const mismoAudio = karaokes.filter((k) => {
    if (esKaraokeDerivado(k)) return false;
    if (metadataObjeto(k).sourceTrackId) return false;
    return mismoArchivoFuente(k, pista);
  });
  if (mismoAudio.length === 1) return mismoAudio[0];
  if (mismoAudio.length > 1) {
    const mismoAudioYNombre = mismoAudio.filter((k) => nombreKaraokeCoincide(k.name, name));
    return mismoAudioYNombre.length === 1 ? mismoAudioYNombre[0] : null;
  }

  // 3) Nombre solo si la fila no tiene audio identificable y no hay más
  // candidatas. Si la pista tiene audio y la fila apunta a otro archivo, es
  // otra canción aunque se llame igual.
  const porNombre = karaokes.filter((k) => {
    if (!nombreKaraokeCoincide(k.name, name)) return false;
    if (esKaraokeDerivado(k)) return false;
    if (metadataObjeto(k).sourceTrackId) return false;
    if (pista && (pista.file_path || pista.file_url) && (k.file_path || k.file_url)) return false;
    return true;
  });
  return porNombre.length === 1 ? porNombre[0] : null;
}

function encontrarVozParaKaraoke(karaoke, voces) {
  // 1) Match directo por la referencia de voz guardada al crear el karaoke.
  // Se aceptan las claves nuevas (metadata.voiceRef) y las antiguas
  // (metadata.vocalSourceUrl de la app previa, o voiceRef de versiones que
  // intentaron guardarlo como columna).
  const meta = metadataObjeto(karaoke);
  const vozRef = karaoke?.voiceRef || meta.voiceRef || meta.vocalSourceUrl;
  if (vozRef) {
    const vozDirecta = voces.find((v) => v && v.id === vozRef);
    if (vozDirecta) {
      return vozDirecta; // match seguro, score 100
    }
    // Si la referencia no encontró coincidencia en la lista actual,
    // seguimos con la heurística de abajo (por si se subieron voces nuevas).
  }

  let mejor = null;
  let mejorPuntaje = 0;

  for (const voz of voces) {
    const puntaje = puntuarVozParaKaraoke(karaoke?.name, voz?.name);
    if (puntaje > mejorPuntaje) {
      mejorPuntaje = puntaje;
      mejor = voz;
    }
  }

  return mejorPuntaje >= REPROCESS_MATCH_MIN_SCORE ? mejor : null;
}

function lyricsComoArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function flattenKaraokeWords(lyrics) {
  const items = lyricsComoArray(lyrics);
  if (!items.length) return [];

  // Algunos karaokes antiguos guardaron una lista PLANA de palabras en vez de
  // segmentos con .words[]. Hay que reconstruir los renglones por cercanía
  // temporal (igual que hace karaoke.js al mostrarlos); si no, cada palabra
  // acabaría siendo una "línea" y el reproceso empeoraría el teleprompter.
  const esListaPlana = items.every((it) =>
    it && typeof it === "object" && (it.word || it.text) && !Array.isArray(it.words)
  );

  if (esListaPlana) {
    const words = items
      .map((w) => {
        const text = String(w.word || w.text || "").trim();
        if (!text) return null;

        const rawStart = Number(w.start ?? w.startTime ?? 0);
        const start = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
        const rawEnd = Number(w.end ?? (start + 0.3));
        const end = Number.isFinite(rawEnd) ? Math.max(start + 0.05, rawEnd) : start + 0.3;
        const tieneRenglon = w.renglon !== undefined && w.renglon !== null && String(w.renglon).trim() !== "";
        const renglonNum = tieneRenglon ? Number(w.renglon) : NaN;

        return {
          text,
          word: text,
          renglon: Number.isFinite(renglonNum) ? renglonNum : null,
          parte: w.parte || "P1",
          start,
          startTime: start,
          end,
          midi: isFiniteMidi(w.midi) ? w.midi : null
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.start - b.start);

    const todasConRenglon = words.every((w) => w.renglon !== null);

    if (!todasConRenglon) {
      let linea = 0;
      let prevEnd = null;
      let prevParte = null;

      words.forEach((w) => {
        const cambiaParte = prevParte !== null && w.parte !== prevParte;
        if (prevEnd === null || cambiaParte || w.start - prevEnd > 1.5) linea++;
        w.renglon = linea;
        prevEnd = w.end;
        prevParte = w.parte;
      });
    }

    words.forEach((w, index) => { w.id = index + 1; });
    return words;
  }

  const out = [];
  let id = 0;

  items.forEach((seg, segIndex) => {
    if (!seg) return;

    const parte = seg.parte || "P1";
    const tieneRenglon = seg.renglon !== undefined && seg.renglon !== null && String(seg.renglon).trim() !== "";
    const renglonSeg = tieneRenglon ? Number(seg.renglon) : NaN;
    const renglon = Number.isFinite(renglonSeg) ? renglonSeg : (segIndex + 1);
    const rawWords = Array.isArray(seg.words) && seg.words.length ? seg.words : [seg];

    rawWords.forEach((w) => {
      if (!w) return;
      const text = String(w.word || w.text || "").trim();
      if (!text) return;

      const rawStart = Number(w.start ?? w.startTime ?? seg.start ?? 0);
      const start = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
      const rawEnd = Number(w.end ?? seg.end ?? (start + 0.3));
      const end = Number.isFinite(rawEnd) ? Math.max(start + 0.05, rawEnd) : start + 0.3;

      out.push({
        id: ++id,
        text,
        word: text,
        renglon,
        parte: w.parte || parte,
        start,
        startTime: start,
        end,
        midi: isFiniteMidi(w.midi) ? w.midi : null
      });
    });
  });

  // Ordenar globalmente por start para evitar que "orden desordenado" reaparezca
  // solo por el orden en que vienen los segmentos guardados en Supabase.
  out.sort((a, b) => a.start - b.start);

  return out;
}

function descargarBackupKaraokes(karaokes) {
  try {
    const payload = {
      fecha: new Date().toISOString(),
      total: karaokes.length,
      karaokes: karaokes.map((k) => ({
        id: k.id,
        name: k.name,
        lyrics: k.lyrics,
        transcription: k.transcription,
        isSincronizada: k.isSincronizada,
        isReadyKaraoke: k.isReadyKaraoke,
        tapModeStyle: k.tapModeStyle
      }))
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    a.href = url;
    a.download = `karaokes_backup_${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (err) {
    console.warn("⚠️ No se pudo descargar la copia de seguridad de karaokes:", err);
  }
}

// Flujo legacy: hoy no hay botón en la UI para backup ni reproceso. Se conserva
// para uso programático y por compatibilidad con enlaces antiguos.
// Descarga manual: se llama desde un clic directo, así el navegador no bloquea
// la descarga por haber perdido el gesto del usuario tras varios awaits.
export async function descargarBackupKaraokesExistentes() {
  try {
    const todos = await getAllLibraryItemsFromSupabase();
    const karaokes = (todos || []).filter((it) =>
      it && it.type === "karaoke" && lyricsComoArray(it.lyrics).length > 0
    );

    if (!karaokes.length) {
      toast("ℹ️ No hay karaokes guardados para respaldar.", "info");
      return;
    }

    descargarBackupKaraokes(karaokes);
    toast(`✅ Copia de seguridad descargada (${karaokes.length} karaokes)`, "ok", 5000);
  } catch (err) {
    console.error("❌ Error descargando la copia de seguridad:", err);
    toast(`❌ No se pudo descargar la copia: ${err.message}`, "error", 6000);
  }
}

function setReprocessStatus(text) {
  const el = $("reprocessKaraokesStatus");
  if (el) el.textContent = text;
}

// Flujo legacy: no hay botón en la UI actual para este reproceso masivo. Se
// conserva para uso programático y por compatibilidad con enlaces antiguos.
export async function reprocesarKaraokesExistentes() {
  if (reprocesandoKaraokes) {
    toast("⏳ Ya hay un reproceso de karaokes en curso.", "warn");
    return;
  }

  reprocesandoKaraokes = true;
  const btn = $("reprocessKaraokesBtn");
  const textoOriginal = btn?.textContent || "Reprocesar karaokes existentes";

  if (btn) {
    btn.disabled = true;
    btn.textContent = "Reprocesando…";
  }

  try {
    setReprocessStatus("🔎 Buscando karaokes y voces en la biblioteca…");
    const todos = await getAllLibraryItemsFromSupabase();
    const karaokes = (todos || []).filter((it) =>
      it && it.type === "karaoke" && lyricsComoArray(it.lyrics).length > 0
    );
    const voces = (todos || []).filter((it) =>
      it && it.type === "voz" && (it.file_url || it.audioBlob)
    );

    if (!karaokes.length) {
      setReprocessStatus("No hay karaokes guardados para reprocesar.");
      toast("ℹ️ No hay karaokes guardados en la biblioteca.", "info");
      return;
    }

    const plan = karaokes.map((karaoke) => ({
      karaoke,
      voz: encontrarVozParaKaraoke(karaoke, voces)
    }));

    const conVoz = plan.filter((p) => !!p.voz).length;
    const sinVoz = plan.length - conVoz;

    console.table(plan.map((p) => ({
      Karaoke: p.karaoke.name,
      Voz: p.voz?.name || "—"
    })));

    let continuar = true;

    if (conVoz > 0) {
      continuar = await confirmDialog(
        `Se encontraron ${plan.length} karaokes guardados.\n\n` +
        `✅ ${conVoz} tienen una voz emparejada por referencia directa o nombre.\n` +
        `⚠️ ${sinVoz} no tienen voz emparejada.\n\n` +
        `Se reanalizarán las notas y se recortarán los silencios usando los tiempos ya guardados (no hay que repetir los taps).\n\n` +
        `Revisa la consola del navegador (F12) para ver qué voz se asignó a cada karaoke.\n\n` +
        `El proceso puede tardar varios minutos si hay muchas canciones. Mantén esta pestaña abierta hasta que termine.\n\n` +
        `Antes de modificar se descargará una copia de seguridad.\n\n` +
        `¿Reprocesar los ${conVoz} karaokes con voz?`,
        { okText: "Sí, reprocesar", cancelText: "Cancelar" }
      );

      if (!continuar) {
        setReprocessStatus("Reproceso cancelado.");
        return;
      }
    }

    let usarAudioKaraoke = false;

    if (sinVoz > 0) {
      usarAudioKaraoke = await confirmDialog(
        `${conVoz > 0 ? `Además, hay ${sinVoz} karaokes sin una voz emparejada.\n\n` : `No hay voces emparejadas para ${sinVoz} karaokes.\n\n`}` +
        `¿Quieres intentar también con el audio del propio karaoke?\n\n` +
        `Solo funciona si ese audio conserva la voz original. Si es una pista instrumental, las notas pueden quedar mal y es mejor omitirlos.`,
        { okText: "Sí, intentar también", cancelText: "No, omitirlos" }
      );
    }

    const aProcesar = plan.filter(({ karaoke, voz }) => {
      if (voz && (voz.file_url || voz.audioBlob)) return true;
      if (!usarAudioKaraoke) return false;
      return !!(karaoke.file_url || karaoke.audioBlob);
    });

    if (!aProcesar.length) {
      setReprocessStatus("No hay karaokes procesables: falta una voz o un audio.");
      toast("⚠️ No se pudo reprocesar ninguno: no hay fuente de audio.", "warn");
      return;
    }

    // Preguntar si quiere descargar copia de seguridad antes de reprocesar
    const quiereBackup = await confirmDialog(
      "¿Descargar copia de seguridad antes de reprocesar?",
      { okText: "Sí, descargar backup", cancelText: "No, continuar sin backup" }
    );
    if (quiereBackup) {
      descargarBackupKaraokes(aProcesar.map((p) => p.karaoke));
    }

    const idsAProcesar = new Set(aProcesar.map((p) => p.karaoke.id));
    let actualizados = 0;
    let omitidos = plan.length - aProcesar.length;
    let fallidos = 0;
    const detalles = plan
      .filter((p) => !idsAProcesar.has(p.karaoke.id))
      .map((p) => `${p.karaoke.name}: sin fuente de audio`);

    for (let i = 0; i < aProcesar.length; i++) {
      const { karaoke, voz } = aProcesar[i];
      const source = voz?.file_url || voz?.audioBlob || karaoke.file_url || karaoke.audioBlob;
      const fuenteNombre = voz?.name ? ` · voz: ${voz.name}` : " · audio del karaoke";

      setReprocessStatus(`🎼 ${i + 1}/${aProcesar.length}: ${karaoke.name}${fuenteNombre}…`);

      try {
        const words = flattenKaraokeWords(karaoke.lyrics);
        if (!words.length) {
          omitidos++;
          detalles.push(`${karaoke.name}: sin palabras`);
          continue;
        }

        // Karaokes antiguos con el bug de start=0 no se pueden reparar con los
        // tiempos guardados: hay que volver a sincronizarlos.
        const sinTiempo = words.filter((w) => w.start === 0).length;
        if (sinTiempo > words.length * 0.5) {
          omitidos++;
          detalles.push(`${karaoke.name}: tiempos inválidos (start=0), requiere re-sincronizar`);
          continue;
        }

        // En modo palabra los tiempos guardados son exactos (cada tap marcó
        // una palabra): no se deben repartir por longitud. Solo se reanaliza
        // la nota. En modo línea (o si no hay dato) sí se recorta el silencio
        // y se redistribuyen las palabras dentro del tramo cantado.
        const esModoPalabra = String(karaoke.tapModeStyle || "").toLowerCase() === "palabra";
        const analyzed = await analyzePitchForTimedWords(source, words, {
          trimLineSilence: !esModoPalabra
        }) || [];
        const validacion = validarYCorregirTiempos(analyzed) || { words: [], problemas: [] };
        const palabrasValidas = validacion.words;
        const problemasTiempo = validacion.problemas;
        if (problemasTiempo.length > 0) {
          detalles.push(`${karaoke.name}: ${problemasTiempo.length} problema(s) de tiempo corregido(s)`);
          console.warn(`⚠️ [reprocesarKaraokesExistentes] ${karaoke.name}:`, problemasTiempo);
        }
        const segments = groupWordsToKaraokeSegments(palabrasValidas);

        if (!segments.length) {
          omitidos++;
          detalles.push(`${karaoke.name}: no se generaron segmentos`);
          continue;
        }

        await updateLibraryItemsFromSupabase(karaoke.id, {
          lyrics: segments,
          transcription: segments,
          isSincronizada: true,
          isReadyKaraoke: true,
          name: (() => {
            let n = karaoke.name;
            // Quitar "karaoke" al inicio (case insensitive)
            n = n.replace(/^karaoke\s+/i, "");
            // Quitar guion inicial y espacio (formato: "-Canción -Artista")
            n = n.replace(/^-+\s*/, "");
            // Si después de quitar el inicio solo queda vacío, nombre completo
            if (!n.trim()) return karaoke.name.trim();
            // Quitar "karaoke" al final (palabra suelta o entre corchetes)
            n = n.replace(/\s+karaoke$/i, "");
            n = n.replace(/\[?\s*KARAOKE\]?\$/i, "");
            // Limpiar posibles separadores sobrantes al final
            n = n.replace(/\s+[^\w\s]\s*$/, "");
            return n.trim();
          })()
        });

        actualizados++;
      } catch (err) {
        fallidos++;
        detalles.push(`${karaoke.name}: ${err.message}`);
        console.warn(`⚠️ No se pudo reprocesar "${karaoke.name}":`, err);
      }
    }

    const resumen =
      `Reproceso terminado.\n\n` +
      `✅ Actualizados: ${actualizados}\n` +
      `⚠️ Omitidos: ${omitidos}\n` +
      `❌ Fallidos: ${fallidos}` +
      (detalles.length
        ? `\n\nDetalles:\n${detalles.slice(0, 8).join("\n")}${detalles.length > 8 ? `\n… y ${detalles.length - 8} más (ver consola)` : ""}`
        : "");

    console.log("🎼 Reproceso de karaokes:", { actualizados, omitidos, fallidos, detalles });
    setReprocessStatus(`✅ ${actualizados} actualizados · ⚠️ ${omitidos} omitidos · ❌ ${fallidos} fallidos`);

    await confirmDialog(resumen, { okText: "Entendido", cancelText: "Cerrar" });
    toast(
      actualizados ? `✅ ${actualizados} karaokes reprocesados` : "⚠️ No se actualizó ningún karaoke",
      actualizados ? "ok" : "warn",
      6000
    );

    try {
      await renderLibrary("karaoke");
    } catch (err) {
      console.warn("No se pudo refrescar la biblioteca tras el reproceso:", err);
    }
  } catch (err) {
    console.error("❌ Error en el reproceso de karaokes:", err);
    setReprocessStatus(`❌ Error: ${err.message}`);
    toast(`❌ No se pudo reprocesar: ${err.message}`, "error", 6000);
  } finally {
    reprocesandoKaraokes = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = textoOriginal;
    }
  }
}

// Flujo legacy: restaura un JSON descargado por el reproceso masivo. No tiene
// botón en la UI actual; se conserva para uso programático.
// Sirve para deshacer el lote completo si alguna coincidencia de voz fue incorrecta.
export async function restaurarBackupKaraokes(file) {
  if (!file) return;

  if (reprocesandoKaraokes) {
    toast("⏳ Espera a que termine el reproceso antes de restaurar una copia.", "warn");
    return;
  }

  try {
    const texto = await file.text();
    const data = JSON.parse(texto);
    const karaokes = Array.isArray(data?.karaokes) ? data.karaokes : [];

    if (!karaokes.length) {
      toast("⚠️ El archivo no contiene karaokes para restaurar.", "warn");
      return;
    }

    const ok = await confirmDialog(
      `Se restaurarán ${karaokes.length} karaokes desde la copia de seguridad.\n\n` +
      `Esto sobrescribe las notas y tiempos actuales de esos karaokes.\n\n` +
      `¿Continuar?`,
      { okText: "Sí, restaurar", cancelText: "Cancelar", danger: true }
    );

    if (!ok) return;

    let restaurados = 0;
    let fallidos = 0;

    for (const k of karaokes) {
      if (!k?.id) {
        fallidos++;
        continue;
      }

      try {
        const cambios = {
          lyrics: lyricsComoArray(k.lyrics),
          transcription: lyricsComoArray(k.transcription || k.lyrics)
        };

        if (typeof k.isSincronizada === "boolean") cambios.isSincronizada = k.isSincronizada;
        if (typeof k.isReadyKaraoke === "boolean") cambios.isReadyKaraoke = k.isReadyKaraoke;
        if (k.tapModeStyle) cambios.tapModeStyle = k.tapModeStyle;

        await updateLibraryItemsFromSupabase(k.id, cambios);
        restaurados++;
      } catch (err) {
        fallidos++;
        console.warn(`⚠️ No se pudo restaurar el karaoke "${k.name || k.id}":`, err);
      }
    }

    toast(
      `✅ ${restaurados} karaokes restaurados${fallidos ? ` · ❌ ${fallidos} fallidos` : ""}`,
      restaurados ? "ok" : "warn",
      6000
    );

    try {
      await renderLibrary("karaoke");
    } catch (err) {
      console.warn("No se pudo refrescar la biblioteca tras restaurar:", err);
    }
  } catch (err) {
    console.error("❌ Error restaurando la copia de seguridad:", err);
    toast(`❌ No se pudo restaurar: ${err.message}`, "error", 6000);
  }
}

// ==========================================
// ⏱️ MOTOR TAP-SYNC EN TIEMPO REAL (Usa TapSyncManager para gestión de estado)
// ==========================================


export async function startTapSync() {
  // FIX #8: resetear el estado de tap-sync al inicio de cada sesión para
  // evitar que datos residuales de la sesión anterior (tapSyncLines,
  // tapSyncTimestamps, tapSyncCurrentIndex) contaminen la nueva.
  // Sin este reset, si el usuario hace "Volver a intentar" después de
  // un cancel o finish, podría ver progreso fantasma o saltos en el índice.

  // Intentar restaurar sesión guardada usando TapSyncManager (localStorage)
  // Esto permite recuperar taps al volver a la pestaña Estudio después de navegar
  const restaurado = tapSyncManager.loadFromStorage();

  // Si se restauró y el texto coincide, usamos el estado restaurado
  // Si no, empezamos desde cero (para sesión nueva)
  if (restaurado) {
    // Actualizar variables legacy para compatibilidad con código existente
    tapSyncMode = tapSyncManager.tapSyncMode;
    tapSyncLines = tapSyncManager.tapSyncLines;
    tapSyncTimestamps = tapSyncManager.tapSyncTimestamps;
    tapSyncCurrentIndex = tapSyncManager.tapSyncCurrentIndex;
    currentTapPart = tapSyncManager.currentTapPart;
    tapSyncParts = tapSyncManager.tapSyncParts;
    tapSyncModeType = tapSyncManager.tapSyncModeType;
    tapSyncSource = tapSyncManager.tapSyncSource;

    console.log(
      `💾 [estudio.js] Sesión de tap-sync restaurada: ${tapSyncTimestamps.length}/${tapSyncLines.length} taps recuperados.`
    );
    toast(
      `💾 Sesión de taps recuperada (${tapSyncTimestamps.length}/${tapSyncLines.length}). Puedes continuar o hacer TAP desde el principio.`,
      "info",
      4000
    );
  } else {
    // Nueva sesión: resetear todo
    tapSyncMode = false;
    tapSyncLines = [];
    tapSyncTimestamps = [];
    tapSyncCurrentIndex = 0;
    currentTapPart = "P1";
    tapSyncParts = [];
    tapSyncModeType = "linea";
    tapSyncSource = "auto";
    tapSyncManager.tapSyncMode = false;
    tapSyncManager.tapSyncLines = [];
    tapSyncManager.tapSyncTimestamps = [];
    tapSyncManager.tapSyncCurrentIndex = 0;
    tapSyncManager.tapSyncParts = [];
    tapSyncManager.tapSyncModeType = "linea";
    tapSyncManager.tapSyncSource = "auto";
  }

  const lyricsText = $("lyricsText");
  const text = $("text");
  const voicePlayer = $("selectedVoicePlayer");
  const trackPlayer = $("player");
  const methodSelect = $("tapSyncMethodSelect");
  const modoSeleccionado = methodSelect ? methodSelect.value : "linea";
  const sourceSelect = $("tapSyncSourceSelect");
  const fuenteSeleccionada = sourceSelect ? sourceSelect.value : "auto";
  const activePlayer = (voicePlayer && voicePlayer.src) ? voicePlayer : trackPlayer;
  let textoActivo = (lyricsText && lyricsText.value.trim()) ? lyricsText.value.trim() : (text ? text.value.trim() : "");

  // Fallback: si el área de texto está vacía pero se cargó una letra desde la
  // biblioteca (textSegments tiene datos), reconstruir el texto desde allí
  // para que los taps tengan líneas que sincronizar.
  if (!textoActivo && Array.isArray(textSegments) && textSegments.length > 0) {
    const lineas = textSegments
      .map((seg) => {
        if (Array.isArray(seg.words) && seg.words.length) {
          return seg.words.map((w) => (w.text || w.word || "")).join(" ");
        }
        return seg.text || seg.word || "";
      })
      .filter((line) => line.trim().length > 0);
    if (lineas.length > 0) {
      textoActivo = lineas.join("\n");
      if (lyricsText) lyricsText.value = textoActivo;
    }
  }

  if (!textoActivo) {
    toast("⚠️ Primero escribe, carga o corrige la letra en el área de texto.", "warn");
    return;
  }
  if (!activePlayer || !activePlayer.src) {
    toast("⚠️ Primero carga un audio (Pista o Voz) en el Estudio para hacer los Taps.", "warn");
    return;
  }

  // E7: fuente de audio elegida por el usuario (Auto / Voz / Pista).
  let playerTaps = activePlayer;
  if (fuenteSeleccionada === "voz") {
    const vozPlayer = $("selectedVoicePlayer");
    if (!vozPlayer || !vozPlayer.src) {
      toast("⚠️ Selecciona una voz cargada en el Estudio antes de sincronizar con voz.", "warn");
      return;
    }
    playerTaps = vozPlayer;
  } else if (fuenteSeleccionada === "pista") {
    const track = $("player");
    if (!track || !track.src) {
      toast("⚠️ Selecciona una pista cargada en el Estudio antes de sincronizar con pista.", "warn");
      return;
    }
    playerTaps = track;
  }
  tapSyncSource = fuenteSeleccionada;
  const statusSync = $("tapSyncStatus");
  if (statusSync) {
    statusSync.textContent = fuenteSeleccionada === "auto"
      ? "⏳ Sincronizando con fuente automática…"
      : `⏳ Sincronizando con fuente: ${fuenteSeleccionada === "voz" ? "Voz" : "Pista"}…`;
  }

  tapSyncModeType = modoSeleccionado;
  tapSyncTimestamps = [];
  tapSyncCurrentIndex = 0;
  tapSyncParts = [];
  currentTapPart = "P1";
  tapSyncMode = true;
  const session = ++tapSyncSession;

  updateTapPartButtonsUI();

  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "none";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "inline-block";
  if ($("tapSyncActive")) $("tapSyncActive").style.display = "block";
  if ($("tapSyncResult")) $("tapSyncResult").style.display = "none";

  if (modoSeleccionado === "linea") {
    // Mismo criterio de saltos de línea que segmentarTextoPlano: \r\n, \r y \n.
    tapSyncLines = textoActivo.split(/\r\n|\r|\n/).map(line => line.trim()).filter(line => line.length > 0);
  } else {
    tapSyncLines = textoActivo.split(/\s+/).map(palabra => palabra.trim()).filter(palabra => palabra.length > 0);
  }

  if (tapSyncLines.length === 0) {
    tapSyncMode = false;
    toast("⚠️ No hay elementos de texto válidos para sincronizar.", "warn");
    restoreTapSyncButtons();
    return;
  }

  // Sincronizar el manager con las variables globales para que
  // updateTapSyncDisplay() (que usa tapSyncManager) muestre las líneas.
  tapSyncManager.syncFromLegacy();

  updateTapSyncDisplay();
  playerTaps.currentTime = 0;

  console.log('⏳ Esperando a que el audio cargue en segundo plano...');

  try {
    await new Promise((resolve, reject) => {
      if (playerTaps.readyState >= 3) {
        window.activeTapPlayer = playerTaps;
        resolve();
        return;
      }

      const timeout = setTimeout(() => reject(new Error('Audio load timeout (60s)')), 60000);

      playerTaps.addEventListener('canplay', () => {
        clearTimeout(timeout);
        window.activeTapPlayer = playerTaps;
        resolve();
      }, { once: true });

      playerTaps.addEventListener('error', () => {
        clearTimeout(timeout);
        const mediaError = playerTaps.error;
        reject(new Error('Audio error: ' + (mediaError ? getMediaErrorDesc(mediaError.code) : "Desconocido")));
      }, { once: true });

      playerTaps.load();
    });

    // Si se canceló durante la espera, no hacer play ni enganchar teclado.
    // Se restauran los botones para no dejar la UI trabada.
    if (!tapSyncMode || session !== tapSyncSession) {
      restoreTapSyncButtons();
      return;
    }

    await playerTaps.play();
  } catch (e) {
    tapSyncMode = false;
    toast('❌ No se pudo reproducir el audio de taps: ' + e.message, "error");
    restoreTapSyncButtons();
    return;
  }

  if (!tapSyncMode || session !== tapSyncSession) {
    restoreTapSyncButtons();
    return;
  }

  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
  document.addEventListener("keydown", handleTapSyncKeypress, { capture: true });
}

// Restaura los botones de tap-sync sin borrar el progreso (taps e índice).
function restoreTapSyncButtons() {
  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
  if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
}

export function handleTapSyncKeypress(e) {
  if (!tapSyncMode) return;

  const key = e.key;
  const code = e.code;
  const isEscape = code === "Escape" || key === "Escape";

  // No robar teclas mientras se escribe en campos de texto (el espacio en el
  // editor de letra registraba taps fantasmas). Escape siempre funciona.
  if (!isEscape) {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (t && t.tagName === "BUTTON" && t.id !== "tapBeatBtn") return;
  }

  if (code === "Space" || key === " ") {
    e.preventDefault();
    recordTap();
    return;
  }

  // Deshacer último tap con Backspace o flecha izquierda
  if (key === "Backspace" || key === "ArrowLeft") {
    e.preventDefault();
    deshacerUltimoTap();
    return;
  }

  if (key === "1" || code === "Digit1" || code === "Numpad1") {
    e.preventDefault();
    setCurrentTapPart("P1");
    console.log("🎤 Parte activa: P1");
    return;
  }

  if (key === "2" || code === "Digit2" || code === "Numpad2") {
    e.preventDefault();
    setCurrentTapPart("P2");
    console.log("🎤 Parte activa: P2");
    return;
  }

  if (key === "3" || code === "Digit3" || code === "Numpad3") {
    e.preventDefault();
    setCurrentTapPart("DUO");
    console.log("🎤 Parte activa: DÚO");
    return;
  }

  if (isEscape) {
    e.preventDefault();
    cancelTapSync();
  }
}

export function cancelTapSync() {
  // Usar la clase TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.cancel === "function") {
    tapSyncManager.cancel();
    return;
  }

  // Fallback al código legacy
  tapSyncMode = false;
  tapSyncSession++;
  const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (player) {
    try {
      player.pause();
      player.currentTime = 0;
    } catch(e) {}
  }
  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
  if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
  limpiarTapSyncSessionStorage();
  console.log("⏹️ Sesión de marcación de taps cancelada.");
}

// Vuelve a la sesión de taps en curso sin borrar el progreso (taps, índice,
// parte). Se usa al responder "No" en el confirm o cuando falta el currentId.
export function resumeTapSync() {
  // Usar la clase TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.resume === "function") {
    tapSyncManager.resume();
    return;
  }

  // Fallback al código legacy
  tapSyncMode = true;
  tapSyncSession++;
  updateTapSyncDisplay();
  if ($("tapSyncActive")) $("tapSyncActive").style.display = "block";
  if ($("tapSyncResult")) $("tapSyncResult").style.display = "none";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "inline-block";
  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "none";
  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
  document.addEventListener("keydown", handleTapSyncKeypress, { capture: true });
  const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (player && player.src) {
    try {
      const p = player.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {}
  }
  console.log("▶️ Sesión de taps reanudada sin perder el progreso.");
}

// Re-engancha el teclado tras volver al tab (el cleanup lo suelta sin
// cancelar la sesión). No-op si no hay taps en curso. También reanuda el
// audio: el cleanup lo pausa y sin esto los taps graban el tiempo detenido.
export function reattachTapKeys() {
  // Usar TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.reattach === "function") {
    tapSyncManager.reattach();
    return;
  }

  // Fallback al código legacy
  if (!tapSyncMode) return;
  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
  document.addEventListener("keydown", handleTapSyncKeypress, { capture: true });
  const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (player && player.src && player.paused) {
    try {
      const p = player.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {}
  }
}

export function setCurrentTapPart(part) {
  if (part !== "P1" && part !== "P2" && part !== "DUO") return;
  currentTapPart = part;
  updateTapPartButtonsUI();
}

function updateTapPartButtonsUI() {
  const btnP1 = $("tapPartP1Btn");
  const btnP2 = $("tapPartP2Btn");
  const btnDuo = $("tapPartDuoBtn");
  if (btnP1) btnP1.classList.toggle("active", currentTapPart === "P1");
  if (btnP2) btnP2.classList.toggle("active", currentTapPart === "P2");
  if (btnDuo) btnDuo.classList.toggle("active", currentTapPart === "DUO");
}

export function recordTap() {
  // Usar la clase TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.recordTap === "function") {
    tapSyncManager.recordTap();
    return;
  }

  // Fallback al código legacy
  const player = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (!tapSyncMode || !player) return;

  const currentTime = Number(player.currentTime);
  if (!Number.isFinite(currentTime) || currentTime < 0) return;

  // Taps monótonos con intervalo mínimo: los dobles taps accidentales
  // generaban palabras de duración 0 o solapadas.
  const last = tapSyncTimestamps.length ? tapSyncTimestamps[tapSyncTimestamps.length - 1] : -1;
  const dur = Number(player.duration);
  if (currentTime < last + 0.05) return;
  if (Number.isFinite(dur) && dur > 0 && currentTime > dur) return;

  tapSyncTimestamps.push(currentTime);
  tapSyncParts.push(currentTapPart);

  console.log(
    `🎵 [estudio.js] TAP REGISTRADO -> Línea ${tapSyncCurrentIndex + 1}: "${tapSyncLines[tapSyncCurrentIndex]}" a los ${player.currentTime.toFixed(2)}s [${currentTapPart}]`
  );

  tapSyncCurrentIndex++;

  // Persistir en localStorage para no perder los taps al recargar
  persistirTapSync();

  if (tapSyncCurrentIndex >= tapSyncLines.length) {
    tapSyncMode = false;
    player.pause();
    document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });

    if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
    if ($("tapSyncResult")) $("tapSyncResult").style.display = "block";
    if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
    if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";
  } else {
    updateTapSyncDisplay();
  }
}

function updateTapSyncDisplay() {
  // Usar TapSyncManager si está disponible
  if (tapSyncManager && typeof tapSyncManager.updateTapSyncDisplay === "function") {
    tapSyncManager.updateTapSyncDisplay();
    return;
  }

  // Fallback al código legacy
  const currentLineEl = $("tapCurrentLine");
  const progressEl = $("tapProgress");

  if (currentLineEl && tapSyncCurrentIndex < tapSyncLines.length) {
    currentLineEl.textContent = tapSyncLines[tapSyncCurrentIndex];
  }
  if (progressEl) {
    const tipoUnidad = (tapSyncModeType === "palabra") ? "palabras" : "líneas";
    progressEl.textContent = `${tapSyncCurrentIndex} / ${tapSyncLines.length} ${tipoUnidad}`;
  }

  if (autoScrollEnabled) {
    const lyricsTextEl = $("lyricsText");
    if (lyricsTextEl && tapSyncLines.length > 1) {
      const ratio = tapSyncCurrentIndex / (tapSyncLines.length - 1);
      lyricsTextEl.scrollTop = (lyricsTextEl.scrollHeight - lyricsTextEl.clientHeight) * ratio;
    }
  }
}

export function toggleAutoScrollEstudio() {
  // Usar TapSyncManager si tiene su propio manejo de auto-scroll
  if (tapSyncManager && typeof tapSyncManager.setAutoScroll === "function") {
    tapSyncManager.setAutoScroll(!autoScrollEnabled);
  } else {
    autoScrollEnabled = !autoScrollEnabled;
  }
  return autoScrollEnabled;
}

// Puerta anti doble-clic: el aplicado tarda (red + pitch) y un segundo clic
// duplicaba guardados. Mientras está en curso se ignora y el botón se ve
// oscuro/deshabilitado hasta terminar.
let finishTapEnCurso = false;

function setBotonesAplicarTaps(trabajando) {
  const aplicar = $("applyTapSyncBtn");
  if (aplicar) {
    if (trabajando) {
      if (!aplicar.dataset.textoOriginal) aplicar.dataset.textoOriginal = aplicar.textContent;
      aplicar.disabled = true;
      aplicar.textContent = "⏳ Aplicando TAPS... no cierres ni repitas el clic";
    } else {
      aplicar.disabled = false;
      if (aplicar.dataset.textoOriginal) aplicar.textContent = aplicar.dataset.textoOriginal;
    }
  }
  const reintentar = $("redoTapSyncBtn");
  if (reintentar) reintentar.disabled = !!trabajando;
}

export async function finishTapSync() {
  if (finishTapEnCurso) {
    console.log("⏳ Aplicado de TAPS ya en curso, se ignora el clic repetido.");
    return;
  }
  finishTapEnCurso = true;
  tapSyncMode = false;

  // VALIDACIÓN CENTRALIZADA usando TapSyncManager
  const valido = tapSyncManager && typeof tapSyncManager.validateState === "function"
    ? tapSyncManager.validateState()
    : validateStateLegacy();

  if (!valido) {
    finishTapEnCurso = false;
    return;
  }

  // Usar el finish del manager (guardará en localStorage, limpiará UI, etc.)
  const finishResult = tapSyncManager && typeof tapSyncManager.finish === "function"
    ? tapSyncManager.finish()
    : finishLegacy();

  if (finishResult === false) {
    finishTapEnCurso = false;
    return;
  }

  const activePlayer = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (activePlayer) {
    try { activePlayer.pause(); } catch (e) {}
  }

  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });

  if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
  if ($("tapSyncResult")) $("tapSyncResult").style.display = "block";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";

  const currentId = selectedVoiceId || selectedTextId;
  if (!currentId) {
    // Flujo válido (letra pegada + pista, sin exportar desde Biblioteca):
    // antes moría en silencio. Avisar qué falta sin borrar los taps.
    const statusId = selectedVoiceId ? "selectedVoiceStatus" : "selectedTextStatus";
    const status = $(statusId);
    if (status) status.textContent = "Estado: ⚠️ guarda la letra/voz en Biblioteca y vuelve a cargar para sincronizar.";
    toast("⚠️ Para terminar la sincronización, la voz o la letra deben venir de la Biblioteca (cárgalas en el Estudio y repite los taps). Tus taps se conservan.", "warn");
    finishTapEnCurso = false;
    resumeTapSync();
    return;
  }

  // Validaciones listas: empieza el trabajo largo (red + pitch). Se oscurece
  // e inhabilita el botón hasta terminar para evitar clics repetidos.
  setBotonesAplicarTaps(true);

  const statusId = selectedVoiceId ? "selectedVoiceStatus" : "selectedTextStatus";
  const status = $(statusId);
  if (status) {
    status.textContent = "Estado: sincronizando tiempos y analizando pitch... ⏳";
  }

  const audioDuration = activePlayer ? activePlayer.duration : 0;
  const avgInterval = tapSyncManager && typeof tapSyncManager.timestamps === "function"
    ? // no usamos avgInterval del manager, usamos legacy
      (tapSyncTimestamps.length >= 2
        ? (tapSyncTimestamps[tapSyncTimestamps.length - 1] - tapSyncTimestamps[0]) / (tapSyncTimestamps.length - 1)
        : (audioDuration || 3.0))
    : (tapSyncTimestamps.length >= 2
        ? (tapSyncTimestamps[tapSyncTimestamps.length - 1] - tapSyncTimestamps[0]) / (tapSyncTimestamps.length - 1)
        : (audioDuration || 3.0));

  try {
    const item = await getLibraryItemsByIdFromSupabase(currentId);
    if (!item) throw new Error("No se pudo obtener el elemento de la biblioteca remota");

    const isWordMode = (tapSyncModeType === "palabra");
    let wordIdCounter = 0;

    // En modo línea la base son EXACTAMENTE las líneas que se tapsearon
    // (tapSyncLines): así los taps y las palabras no pueden desalinearse aunque
    // el usuario edite el textarea a mitad de sesión. Antes se prefería
    // item.lyrics (la copia guardada en Supabase) o se re-parseaba el textarea:
    // si había líneas en blanco o cambios sin "Aplicar", los renglones no
    // coincidían con tapSyncLines y las palabras caían en la línea equivocada.
    // En modo palabra la base es el editor, palabra por palabra.
    const baseWords = isWordMode
      ? segmentarTextoPlano(
          (($("lyricsText")?.value || "").trim()
            ? $("lyricsText").value
            : ($("text")?.value || "")).trim()
        )
      : tapSyncLines.flatMap((lineText, lineIndex) =>
          lineText.split(/\s+/).filter(Boolean).map((txt) => ({
            id: ++wordIdCounter,
            text: txt,
            word: txt,
            renglon: lineIndex + 1,
            parte: tapSyncParts[lineIndex] || "P1"
          }))
        );

    if (!baseWords.length) {
      throw new Error("No hay palabras base para sincronizar.");
    }

    let timedWords = [];
    // isWordMode ya se calculó arriba (se usa para elegir baseWords).

    if (isWordMode) {
      timedWords = baseWords.map((word, index) => {
        const startTime = tapSyncTimestamps[index] || 0;
        // Usar una duración fija corta para cada palabra en lugar del start
        // de la siguiente, para respetar silencios entre palabras.
        const endTime = startTime + 0.3;

        return {
          id: word.id || (index + 1),
          text: word.text || word.word || "",
          word: word.word || word.text || "",
          renglon: word.renglon || 1,
          parte: tapSyncParts[index] || word.parte || "P1",
          startTime,
          start: startTime,
          end: endTime
        };
      });
    } else {
      let globalWordIndex = 0;

      tapSyncLines.forEach((lineText, lineIndex) => {
        const startTimeLine = tapSyncTimestamps[lineIndex] || 0;
        const nextTap = tapSyncTimestamps[lineIndex + 1];
        const isLastLine = lineIndex >= tapSyncLines.length - 1;
        // La última línea no tiene siguiente tap. Antes se comprimía al
        // intervalo medio, así que sus últimas palabras podían quedar antes de
        // donde realmente se cantaban. Usar la duración real del audio; el
        // recorte por voz (retimeLinesToVoicedSpan) quita luego el outro.
        const endTimeLine = Number.isFinite(nextTap)
          ? nextTap
          : (isLastLine && Number.isFinite(audioDuration) && audioDuration > startTimeLine
              ? audioDuration
              : startTimeLine + avgInterval);
        const parteLinea = tapSyncParts[lineIndex] || "P1";

        const wordsInRow = baseWords.filter(w => (w.renglon || 1) === (lineIndex + 1));

        const sourceWords = wordsInRow.length
          ? wordsInRow
          : lineText.split(/\s+/).filter(Boolean).map((txt) => ({
              id: ++globalWordIndex,
              text: txt,
              word: txt,
              renglon: lineIndex + 1,
              parte: parteLinea
            }));

        const estimated = estimateWordWindowsFromLine(sourceWords, startTimeLine, endTimeLine);

        estimated.forEach((w) => {
          timedWords.push({
            id: w.id || (++globalWordIndex),
            text: w.text || w.word || "",
            word: w.word || w.text || "",
            renglon: w.renglon || (lineIndex + 1),
            parte: parteLinea,
            startTime: w.startTime,
            start: w.start,
            end: w.end
          });
        });
      });
    }

    if (status) {
      status.textContent = "Estado: detectando notas por palabra desde la voz seleccionada... 🎵";
    }

    // E3: fuente EXPLÍCITA del análisis de pitch. Prioridad: la voz cargada
    // en Estudio. Si no hay voz, preguntar al usuario antes de continuar con la
    // nota por defecto (nunca usar silenciosamente la pista como fuente).
    let audioSourceForPitch = selectedVoiceBlob;
    if (!audioSourceForPitch) {
      const continuarConDefecto = await confirmDialog(
        "¿No hay una voz cargada en el Estudio? ¿Continuar la sincronización con la nota por defecto (Do4 / MIDI 60)?",
        { okText: "Sí, continuar", cancelText: "Cancelar" }
      );
      if (!continuarConDefecto) {
        if (status) status.textContent = "Estado: sincronización cancelada: no hay voz para analizar.";
        return;
      }
      audioSourceForPitch = item.file_url || item.audioBlob || null;
    }

    const analyzedWords = await analyzePitchForTimedWords(audioSourceForPitch, timedWords, {
      // En modo línea los tiempos de palabra son estimados; recortarlos al
      // tramo con voz real mejora tanto las barras como la nota detectada.
      // En modo palabra cada tap ya marca el inicio exacto: no se toca.
      trimLineSilence: !isWordMode
    });

    const finalWords = analyzedWords.map((w, index) => ({
      id: w.id || (index + 1),
      text: w.text || w.word || "",
      word: w.word || w.text || "",
      renglon: w.renglon || 1,
      parte: w.parte || "P1",
      startTime: Number(w.startTime ?? w.start ?? 0),
      start: Number(w.start ?? w.startTime ?? 0),
      end: Number(w.end ?? ((w.start ?? w.startTime ?? 0) + 0.3)),
      midi: isFiniteMidi(w.midi) ? w.midi : 60
    }));

    // 🔍 Validación automática de tiempos: negativos, orden, duración y solapamiento
    const validacion = validarYCorregirTiempos(finalWords) || { words: [], problemas: [] };
    const palabrasValidas = validacion.words;
    const problemasTiempo = validacion.problemas;

    let palabrasAGuardar = palabrasValidas;

    if (problemasTiempo && problemasTiempo.length > 0) {
      const resumenProblemas = problemasTiempo
        .slice(0, 10)
        .map((p) => `• ${p.palabra}: ${p.problema} → ${p.sugerencia}`)
        .join("\n");
      const mas = problemasTiempo.length > 10 ? `\n… y ${problemasTiempo.length - 10} más` : "";

      const corregir = await confirmDialog(
        `⚠️ Se detectaron ${problemasTiempo.length} problemas de tiempo en las palabras:\n\n${resumenProblemas}${mas}\n\n¿Aplicar corrección automática antes de guardar?`,
        { okText: "Sí, corregir y guardar", cancelText: "Guardar sin corregir" }
      );

      if (!corregir) {
        palabrasAGuardar = finalWords; // usar originales sin corregir
      }
    }

    const karaokeSegments = groupWordsToKaraokeSegments(palabrasAGuardar);

    textSegments = palabrasAGuardar;

    const trackItem = studioTrackId
      ? await getLibraryItemsByIdFromSupabase(studioTrackId)
      : null;

    // Pista que aporta el audio al karaoke. Sirve como identidad estable: dos
    // pistas distintas con el mismo nombre no deben compartir fila de karaoke.
    const pistaFuente = trackItem || (item.type === "pista" ? item : null);
    const sourceTrackId = pistaFuente?.id || null;

    const fileUrlFinal =
      pistaFuente?.file_url ||
      item.file_url ||
      item.audioUrl ||
      item.audioBlob ||
      null;

    const filePathFinal =
      pistaFuente?.file_path ||
      item.file_path ||
      null;

    // E2: crear un KARAOKE NUEVO (fila separada) reutilizando el audio de la
    // pista. Nunca convertimos ni sobrescribimos la fila original de pista/voz/
    // texto: eso destruía la fuente original y mezclaba registros distintos.
    // El nombre NO lleva sufijo (el usuario no quiere la palabra "karaoke" en el
    // karaoke final); el tipo "karaoke" ya lo distingue en las listas.
    const karaokeNombre = (pistaFuente?.name || item.name || "Karaoke");
    // Para emparejar solo hacen falta identidad y audio, no letras completas.
    const allItems = await getLibraryListItemsFromSupabase();
    const karaokeExistente = buscarKaraokeExistenteParaPista(allItems, {
      sourceTrackId,
      pista: pistaFuente,
      name: karaokeNombre
    });

    // La identidad se guarda en metadata (jsonb): `library` no tiene columnas
    // voiceRef/sourceTrackId y enviarlas como claves sueltas hacía fallar el
    // UPDATE ("column library.voiceRef does not exist").
    const metadataKaraoke = { ...metadataObjeto(karaokeExistente) };
    if (sourceTrackId) metadataKaraoke.sourceTrackId = sourceTrackId;
    if (selectedVoiceId) metadataKaraoke.voiceRef = selectedVoiceId;

    const karaokePayload = {
      name: karaokeNombre,
      type: "karaoke",
      lyrics: karaokeSegments,
      transcription: karaokeSegments,
      isSincronizada: true,
      isReadyKaraoke: true,
      tapModeStyle: tapSyncModeType,
      file_url: fileUrlFinal,
      file_path: filePathFinal,
      metadata: metadataKaraoke
    };

    if (karaokeExistente) {
      await updateLibraryItemsFromSupabase(karaokeExistente.id, karaokePayload);
    } else {
      await insertLibraryItemInSupabase({ ...karaokePayload, date: new Date().toISOString() });
    }

    if (status) {
      status.textContent = "Estado: ¡Karaoke generado con tiempos y notas automáticas! ✅";
    }

    console.log("✅ Karaoke generado con pitch automático por palabra.", {
      totalWords: finalWords.length,
      totalSegments: karaokeSegments.length,
      mode: tapSyncModeType,
      actualizado: !!karaokeExistente,
      sourceTrackId
    });

    await renderLibrary("todos");

    toast("✅ ¡Sincronización completada!\n\nSe guardaron los tiempos y las notas automáticas por palabra.", "ok");

  } catch (error) {
    console.error("Error al finalizar sincronización:", error);
    if (status) status.textContent = "Estado: Error al guardar la sincronización";
    toast("❌ Error al aplicar taps y analizar pitch: " + error.message, "error");
  } finally {
    finishTapEnCurso = false;
    setBotonesAplicarTaps(false);
    limpiarTapSyncSessionStorage();
  }
}

// Devuelve el estado actual de la sesión de tap-sync (útil para editar desde UI externa)
export function obtenerEstadoTap() {
  return tapSyncManager ? tapSyncManager.getState ? tapSyncManager.getState() : {
    index: tapSyncManager?.tapSyncCurrentIndex,
    lineas: tapSyncManager?.tapSyncLines,
    timestamps: tapSyncManager?.tapSyncTimestamps,
    parts: tapSyncManager?.tapSyncParts,
    modo: tapSyncManager?.tapSyncModeType,
    activo: tapSyncManager?.tapSyncMode
  } : {
    index: tapSyncCurrentIndex,
    lineas: [...tapSyncLines],
    timestamps: [...tapSyncTimestamps],
    parts: [...tapSyncParts],
    modo: tapSyncModeType,
    activo: tapSyncMode
  };
}

// ==========================================
// 🦤 FUNCIONES LEGACY (para compatibilidad progresiva)
// Estas funciones usan las variables tapSyncMode, tapSyncLines, etc. directamente.
// Se mantienen para que el código legacy siga funcionando mientras se migra.
// ==========================================

// Validación de estado usando variables legacy (fallback si TapSyncManager no está disponible)
function validateStateLegacy() {
  const errors = [];

  // 1. ¿Hay texto cargado?
  const lyricsText = $("lyricsText");
  const text = $("text");
  const textoActivo = (lyricsText && lyricsText.value.trim()) ? lyricsText.value.trim() : (text && text.value.trim()) ? text.value.trim() : "";

  if (!textoActivo) {
    errors.push("⚠️ Primero escribe, carga o corrige la letra en el área de texto.");
  }

  // 2. ¿Hay audio cargado?
  const voicePlayer = $("selectedVoicePlayer");
  const trackPlayer = $("player");
  const activePlayer = (voicePlayer && voicePlayer.src) ? voicePlayer : trackPlayer;

  if (!activePlayer || !activePlayer.src) {
    errors.push("⚠️ Primero carga un audio (Pista o Voz) en el Estudio para hacer los Taps.");
  }

  // 3. ¿Hay elementos de texto válidos?
  if (tapSyncMode && tapSyncLines.length === 0) {
    errors.push("⚠️ No hay elementos de texto válidos para sincronizar.");
  }

  if (errors.length > 0) {
    const msg = errors.join("\n");
    const box = document.getElementById("toastBox");
    if (box) {
      const el = document.createElement("div");
      el.className = "toast toast-warn";
      el.textContent = msg;
      box.appendChild(el);
      setTimeout(() => el.classList.add("out"), 3500);
      setTimeout(() => el.remove(), 400);
    } else {
      alert(msg);
    }
    return false;
  }
  return true;
}

// Finalizar usando variables legacy (fallback si TapSyncManager.finish no completaba toda la lógica)
function finishLegacy() {
  // Marcar que el finish ya corrió para evitar ejecuciones duplicadas
  if (finishTapEnCurso) {
    console.log("⏳ Aplicado de TAPS ya en curso (legacy), se ignora.");
    return false;
  }
  finishTapEnCurso = true;

  // Si los timestamps no coinciden con líneas, preguntar al usuario
  if (tapSyncTimestamps.length !== tapSyncLines.length) {
    const remaining = tapSyncLines.length - tapSyncTimestamps.length;
    const tipoUnidad = (tapSyncModeType === "palabra") ? "palabras" : "líneas";

    const aplicarIgual = window.confirm(
      `⚠️ Sincronización incompleta: faltan ${remaining} ${tipoUnidad} por tocar.\n\n` +
      `Actualmente: ${tapSyncTimestamps.length} / ${tapSyncLines.length} ${tipoUnidad}\n\n` +
      `¿Deseas aplicar de todos modos?`
    );

    if (!aplicarIgual) {
      finishTapEnCurso = false;
      resumeTapSync();
      return false;
    }
  }

  // Pausar audio y limpiar event listeners
  const activePlayer = window.activeTapPlayer || $("selectedVoicePlayer") || $("player");
  if (activePlayer) {
    try { activePlayer.pause(); } catch (e) {}
  }

  document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });

  // UI
  if ($("tapSyncActive")) $("tapSyncActive").style.display = "none";
  if ($("tapSyncResult")) $("tapSyncResult").style.display = "block";
  if ($("cancelTapSyncBtn")) $("cancelTapSyncBtn").style.display = "none";
  if ($("startTapSyncBtn")) $("startTapSyncBtn").style.display = "inline-block";

  // Verificar que hay currentId (voz o texto de la Biblioteca)
  const currentId = selectedVoiceId || selectedTextId;
  if (!currentId) {
    const statusId = selectedVoiceId ? "selectedVoiceStatus" : "selectedTextStatus";
    const status = $(statusId);
    if (status) status.textContent = "Estado: ⚠️ guarda la letra/voz en Biblioteca y vuelve a cargar para sincronizar.";
    toast("⚠️ Para terminar la sincronización, la voz o la letra deben venir de la Biblioteca (cárgalas en el Estudio y repite los taps). Tus taps se conservan.", "warn");
    finishTapEnCurso = false;
    resumeTapSync();
    return false;
  }

  // Marcar finishTapEnCurso = false para que la llamada siguiente pueda proceder
  // La lógica completa (Supabase, pitch analysis, etc.) continuará en finishTapSync()
  // después de esta verificación preliminar.
 finishTapEnCurso = false;
  return true;
}

// Exponer globalmente para cloudflare-storage.js (script no-module)
window.segmentarTextoPlano = segmentarTextoPlano;
window.tapSyncManager = tapSyncManager;

/**
 * AUTO-CARGA EN ESTUDIO: refresca el selector correspondiente y 
 * carga el ítem recién subido a la Biblioteca para usar sin buscarlo.
 * @param {string} type - "pista" | "voz" | "texto" / "letra"
 * @param {string} id - id del ítem recién guardado
 */
export async function autoLoadSelectedInEstudio(type, id) {
  if (!id) return;

  const isText = ["texto", "texto_plano", "letra", "ultrastar_txt", "letras"].includes(type);

  try {
    if (type === "pista") {
      await loadTrackOptionsInStudio();
      const select = $("studioTrackSelect");
      if (select && hasOptionValue(select, id)) {
        select.value = String(id);
        await loadSelectedTrackFromLibraryStudio();
      }
    } else if (type === "voz") {
      await loadVoiceOptionsInStudio();
      const select = $("voiceLibrarySelect");
      if (select && hasOptionValue(select, id)) {
        select.value = String(id);
        await loadSelectedVoiceFromLibrary();
      }
    } else if (isText) {
      await loadTextOptionsInStudio();
      const select = $("textLibrarySelect");
      if (select && hasOptionValue(select, id)) {
        select.value = String(id);
        await loadSelectedTextFromLibrary();
      }
    }
  } catch (e) {
    console.warn("⚠️ No se pudo auto-cargar en Estudio:", e);
  }
}

function hasOptionValue(select, id) {
  for (const option of select.options) {
    if (String(option.value) === String(id)) return true;
  }
  return false;
}

/**
 * Convierte automáticamente karaokes existentes de "modo línea" a "modo palabra",
 * analizando la voz para detectar dónde empieza cada palabra.
 * No requiere hacer taps manuales. Descarga un backup antes de modificar.
 */
export async function convertirKaraokesLineaAPalabraExistentes() {
  console.log("🎼 [estudio.js] convertirKaraokesLineaAPalabraExistentes iniciado");
  const btn = $("convertirKaraokesLineaAPalabraBtn");
  const textoOriginal = btn?.textContent || "Convertir karaokes existentes";

  if (btn) {
    btn.disabled = true;
    btn.textContent = "Convirtiendo…";
  }

  try {
    const todos = await getAllLibraryItemsFromSupabase();
    const karaokes = (todos || []).filter((it) =>
      it && it.type === "karaoke" && lyricsComoArray(it.lyrics).length > 0
    );

    if (!karaokes.length) {
      toast("ℹ️ No hay karaokes guardados para convertir.", "info");
      return;
    }

    // Identificar los que están en modo línea (o sin modo definido) y los que
    // ya están en modo palabra.
    const enModoLinea = [];
    const enModoPalabra = [];
    karaokes.forEach((k) => {
      const modo = String(k.tapModeStyle || "").toLowerCase();
      if (modo === "linea" || !k.tapModeStyle) enModoLinea.push(k);
      else enModoPalabra.push(k);
    });

    // Los karaokes antiguos (ya convertidos a palabras) pueden volver a pasar
    // por el filtro de segmentación actual: sus palabras se vuelven a repartir
    // sobre el tramo cantado con el mismo algoritmo que usa la conversión.
    const chkRefiltrar = $("reprocesarKaraokesPalabraChk");
    const refiltrarPalabra = !!chkRefiltrar?.checked;

    const aConvertir = refiltrarPalabra ? karaokes.slice() : enModoLinea.slice();

    const voces = (todos || []).filter((it) =>
      it && it.type === "voz" && (it.file_url || it.audioBlob)
    );

    const plan = aConvertir.map((karaoke) => ({
      karaoke,
      voz: encontrarVozParaKaraoke(karaoke, voces)
    }));

    const conVoz = plan.filter((p) => !!p.voz).length;
    const sinVoz = plan.length - conVoz;

    // --- Mostrar conteo visible al usuario antes de confirmar ---
    const statsEl = $("convertirKaraokesStats");
    const sinVozListEl = $("convertirKaraokesSinVozList");

    if (statsEl) {
      statsEl.innerHTML = `
        <strong>📊 Resumen:</strong><br>
        Total karaokes: ${karaokes.length}<br>
        🔄 En modo Línea (a convertir): ${enModoLinea.length}<br>
        ♻️ Ya en modo Palabra: ${enModoPalabra.length}${refiltrarPalabra ? " (vuelven a pasar por el filtro)" : " (no se tocan)"}<br>
        🎤 Con voz emparejada: ${conVoz}<br>
        ⚠️ Sin voz emparejada: ${sinVoz}
      `;
    }

    // Listado de los que NO tienen voz emparejada
    const sinVozNombres = plan
      .filter((p) => !p.voz)
      .map((p) => p.karaoke.name || "Sin nombre");

    if (sinVozListEl) {
      if (sinVozNombres.length > 0) {
        sinVozListEl.style.display = "block";
        sinVozListEl.innerHTML =
          "<strong>⚠️ Sin voz emparejada (se omitirán a menos que uses audio del karaoke):</strong><br>" +
          sinVozNombres.map((n) => "• " + n).join("<br>");
      } else {
        sinVozListEl.style.display = "none";
        sinVozListEl.innerHTML = "";
      }
    }

    const continuar = await confirmDialog(
      `Se encontraron ${karaokes.length} karaokes guardados.\n\n` +
      `🔄 ${enModoLinea.length} están en modo Línea (o sin modo definido).\n` +
      (refiltrarPalabra
        ? `♻️ ${enModoPalabra.length} ya están en modo Palabra y volverán a pasar por el filtro.\n`
        : `✅ ${enModoPalabra.length} ya están en modo Palabra (no se tocarán).\n`) +
      `🎤 ${conVoz} tienen una voz emparejada para analizar.\n` +
      `⚠️ ${sinVoz} no tienen voz emparejada.\n\n` +
      `¿Procesar ${aConvertir.length} karaokes?`,
      { okText: "Sí, convertir", cancelText: "Cancelar" }
    );

    if (!continuar) {
      // Limpiar stats si se cancela
      if (statsEl) statsEl.innerHTML = "";
      if (sinVozListEl) { sinVozListEl.style.display = "none"; sinVozListEl.innerHTML = ""; }
      return;
    }

    let usarAudioKaraoke = false;
    if (sinVoz > 0) {
      usarAudioKaraoke = await confirmDialog(
        `Hay ${sinVoz} karaokes sin voz emparejada.\n\n¿Quieres intentar también con el audio del propio karaoke?`,
        { okText: "Sí, intentar con audio del karaoke", cancelText: "No, omitirlos" }
      );
    }

    const aProcesar = plan.filter(({ karaoke, voz }) => {
      if (voz && (voz.file_url || voz.audioBlob)) return true;
      if (!usarAudioKaraoke) return false;
      return !!(karaoke.file_url || karaoke.audioBlob);
    });

    if (!aProcesar.length) {
      toast("⚠️ No hay karaokes procesables: falta fuente de audio.", "warn");
      return;
    }

    // Preguntar si quiere descargar copia de seguridad antes de modificar
    const quiereBackup = await confirmDialog(
      "¿Descargar copia de seguridad antes de modificar?",
      { okText: "Sí, descargar backup", cancelText: "No, continuar sin backup" }
    );
    if (quiereBackup) {
      descargarBackupKaraokes(aProcesar.map((p) => p.karaoke));
    }

    let actualizados = 0;
    let omitidos = plan.length - aProcesar.length;
    let fallidos = 0;
    const detalles = [];

    for (let i = 0; i < aProcesar.length; i++) {
      const { karaoke, voz } = aProcesar[i];
      const audioSource =
        voz?.file_url || voz?.audioBlob || karaoke.file_url || karaoke.audioBlob || null;
      const fuenteNombre = voz?.name ? `voz: ${voz.name}` : "audio del karaoke";

      setReprocessStatus(`🎼 ${i + 1}/${aProcesar.length}: ${karaoke.name} (${fuenteNombre})…`);

      try {
        const words = flattenKaraokeWords(karaoke.lyrics);
        if (!words.length) {
          omitidos++;
          detalles.push(`${karaoke.name}: sin palabras`);
          continue;
        }

        // Validar tiempos de línea (no start=0 en más del 50 %)
        const sinTiempo = words.filter((w) => w.start === 0).length;
        if (sinTiempo > words.length * 0.5) {
          omitidos++;
          detalles.push(`${karaoke.name}: tiempos inválidos, requiere re-sincronizar`);
          continue;
        }

        // Decodificar audio a mono
        const { monoData, sampleRate } = await decodeAudioBlobToMono(audioSource);
        const audioDuration = monoData.length / sampleRate;

        // Agrupar palabras por renglón (cada renglón = una línea)
        const lineas = new Map();
        words.forEach((w) => {
          const renglon = w.renglon ?? 1;
          if (!lineas.has(renglon)) lineas.set(renglon, []);
          lineas.get(renglon).push(w);
        });

        const baseWords = [];
        let ordenGlobal = 1;

        for (const [renglonNum, palabrasLinea] of lineas.entries()) {
          palabrasLinea.sort(
            (a, b) => Number(a.start ?? a.startTime ?? 0) - Number(b.start ?? b.startTime ?? 0)
          );

          const startLine = Math.min(...palabrasLinea.map((w) => Number(w.start ?? w.startTime ?? 0)));
          const endLine = Math.max(...palabrasLinea.map((w) => Number(w.end ?? (w.start ?? w.startTime ?? 0))));
          if (!(endLine > startLine)) continue;

          const parte = palabrasLinea[0]?.parte || "P1";

          // Recortar al tramo realmente cantado y segmentar por palabras
          const { palabras: palabrasSegmentadas } = segmentarLineaPorValles(
            monoData,
            sampleRate,
            startLine,
            endLine,
            palabrasLinea,
            renglonNum,
            parte
          );

          palabrasSegmentadas.forEach((w) => {
            baseWords.push({ ...w, id: ordenGlobal++ });
          });
        }

        if (baseWords.length === 0) {
          omitidos++;
          detalles.push(`${karaoke.name}: no se generaron palabras`);
          continue;
        }

        // Detectar pitch por palabra
        const audioController = getAudioController();
        const analyzedWords = await analyzePitchForTimedWords(audioSource, baseWords, {
          trimLineSilence: false // ya recortamos con segmentarLineaPorValles
        }) || [];

        // 🔍 Validación automática de tiempos en karaoke existente (corrige sin preguntar en lote)
        const validacion = validarYCorregirTiempos(analyzedWords) || { words: [], problemas: [] };
        const palabrasValidas = validacion.words;
        const problemasTiempo = validacion.problemas;
        if (problemasTiempo.length > 0) {
          detalles.push(`${karaoke.name}: ${problemasTiempo.length} problema(s) de tiempo corregido(s)`);
          console.warn(`⚠️ [convertirKaraokesLineaAPalabraExistentes] ${karaoke.name}:`, problemasTiempo);
        }

        const karaokeSegments = groupWordsToKaraokeSegments(palabrasValidas);

        if (!karaokeSegments.length) {
          omitidos++;
          detalles.push(`${karaoke.name}: no se generaron segmentos`);
          continue;
        }

        await updateLibraryItemsFromSupabase(karaoke.id, {
          lyrics: karaokeSegments,
          transcription: karaokeSegments,
          isSincronizada: true,
          isReadyKaraoke: true,
          tapModeStyle: "palabra"
        });

        actualizados++;
      } catch (err) {
        fallidos++;
        detalles.push(`${karaoke.name}: ${err.message}`);
        console.warn(`⚠️ No se pudo convertir "${karaoke.name}":`, err);
      }
    }

    const resumen =
      `Conversión terminada.\n\n` +
      `✅ Convertidos: ${actualizados}\n` +
      `⚠️ Omitidos: ${omitidos}\n` +
      `❌ Fallidos: ${fallidos}` +
      (detalles.length
        ? `\n\nDetalles:\n${detalles.slice(0, 8).join("\n")}${detalles.length > 8 ? `\n… y ${detalles.length - 8} más (ver consola)` : ""}`
        : "");

    console.log("🎼 Conversión línea→palabra:", { actualizados, omitidos, fallidos, detalles });
    setReprocessStatus(`✅ ${actualizados} convertidos · ⚠️ ${omitidos} omitidos · ❌ ${fallidos} fallidos`);

    await confirmDialog(resumen, { okText: "Entendido", cancelText: "Cerrar" });
    toast(
      actualizados ? `✅ ${actualizados} karaokes convertidos` : "⚠️ No se convirtió ningún karaoke",
      actualizados ? "ok" : "warn",
      6000
    );

    try {
      await renderLibrary("karaoke");
    } catch (e) {
      console.warn("No se pudo refrescar la biblioteca tras la conversión:", e);
    }
  } catch (err) {
    console.error("❌ Error en conversión línea→palabra:", err);
    setReprocessStatus(`❌ Error: ${err.message}`);
    toast(`❌ No se pudo convertir: ${err.message}`, "error", 6000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = textoOriginal;
    }
  }
}

/**
 * Convierte un tap-sync hecho en "modo línea" en tiempos por palabra,
 * analizando la voz cargada para detectar dónde empieza cada palabra.
 * Requiere: taps hechos en modo línea + una voz cargada en Estudio (o pista como fallback).
 */
export async function convertirLineaAPalabra() {
  // 1. Validar que haya taps de línea en memoria
  if (!tapSyncLines || tapSyncLines.length === 0) {
    toast("⚠️ Primero haz los TAPS en modo Línea.", "warn");
    return;
  }
  if (tapSyncModeType !== "linea") {
    toast("⚠️ Esta función solo convierte desde modo Línea.", "warn");
    return;
  }
  if (tapSyncTimestamps.length !== tapSyncLines.length) {
    toast("⚠️ La sincronización de líneas está incompleta. Termina los TAPS primero.", "warn");
    return;
  }

  // 2. Obtener fuente de audio (prioridad: voz cargada en Estudio)
  let audioSource = selectedVoiceBlob;
  let sourceNombre = "Voz cargada en Estudio";

  if (!audioSource) {
    const item = await getLibraryItemsByIdFromSupabase(selectedVoiceId || selectedTextId || studioTrackId);
    if (item && (item.file_url || item.audioBlob)) {
      audioSource = item.file_url || item.audioBlob;
      sourceNombre = item.name;
    } else {
      const continuar = await confirmDialog(
        "No hay una voz cargada en Estudio. ¿Usar el audio de la pista como fuente?",
        { okText: "Sí, usar pista", cancelText: "Cancelar" }
      );
      if (!continuar) return;
      const trackItem = studioTrackId ? await getLibraryItemsByIdFromSupabase(studioTrackId) : null;
      audioSource = trackItem?.file_url || trackItem?.audioBlob || null;
      sourceNombre = trackItem?.name || "Pista";
      if (!audioSource) {
        toast("❌ No hay fuente de audio disponible.", "error");
        return;
      }
    }
  }

  toast(`🎵 Analizando voz: ${sourceNombre}…`, "info", 3000);

  try {
    // 3. Decodificar audio a mono
    const { monoData, sampleRate } = await decodeAudioBlobToMono(audioSource);
    const audioDuration = monoData.length / sampleRate;

    // 4. Para cada línea, recortar al tramo cantado y detectar límites de palabra
    const baseWords = [];

    for (let i = 0; i < tapSyncLines.length; i++) {
      const lineText = tapSyncLines[i];
      const startLine = tapSyncTimestamps[i] || 0;
      const endLine = i + 1 < tapSyncTimestamps.length
        ? tapSyncTimestamps[i + 1]
        : audioDuration;

      if (!lineText) continue;

      // 4a. Recortar al tramo cantado y detectar límites de palabra por energía
      const palabras = lineText.split(/\s+/).filter(Boolean);
      if (palabras.length === 0) continue;

      const { palabras: palabrasSegmentadas } = segmentarLineaPorValles(
        monoData,
        sampleRate,
        startLine,
        endLine,
        palabras,
        i + 1,
        tapSyncParts[i] || "P1"
      );

      baseWords.push(...palabrasSegmentadas);
    }

    if (baseWords.length === 0) {
      toast("❌ No se pudieron generar palabras desde el audio.", "error");
      return;
    }

    // 5. Detectar notas (pitch) por palabra usando la voz
    const audioController = getAudioController();
    const analyzedWords = await analyzePitchForTimedWords(audioSource, baseWords, {
      trimLineSilence: false // ya recortamos arriba con segmentarLineaPorValles
    }) || [];

    // 6. Validación automática de tiempos (duración mínima, gap mínimo, solapamientos)
    const validacion = validarYCorregirTiempos(analyzedWords) || { words: [], problemas: [] };
    const palabrasValidas = validacion.words;
    const problemasTiempo = validacion.problemas;

    if (problemasTiempo.length > 0) {
      console.warn(`⚠️ [convertirLineaAPalabra] ${problemasTiempo.length} problema(s) de tiempo corregido(s):`, problemasTiempo);
    }

    // 7. Agrupar en segmentos de karaoke (respetando parte P1/P2/DUO)
    const karaokeSegments = groupWordsToKaraokeSegments(palabrasValidas);

    // 8. Actualizar estado del módulo (usar palabras validadas, no las originales)
    textSegments = palabrasValidas;
    tapSyncMode = false;

    // 8. Renderizar en el monitor de karaoke (si existe)
    if (typeof renderKaraokeLyrics === "function") {
      renderKaraokeLyrics(karaokeSegments);
    }

    // 9. Actualizar textarea con las palabras y sus renglones
    const lyricsText = $("lyricsText");
    const text = $("text");
    const currentTextInput = lyricsText || text;
    if (currentTextInput) {
      let textoFormateado = "";
      analyzedWords.forEach((w, index) => {
        textoFormateado += w.text;
        const next = analyzedWords[index + 1];
        if (next) {
          textoFormateado += (next.renglon !== w.renglon) ? "\n" : " ";
        }
      });
      currentTextInput.value = textoFormateado;
    }

    toast(
      `✅ Convertido a modo Palabra: ${analyzedWords.length} palabras detectadas en ${karaokeSegments.length} segmentos.`,
      "ok",
      5000
    );

    console.log("✅ [estudio.js] Conversión línea→palabra completada:", {
      totalWords: analyzedWords.length,
      totalSegments: karaokeSegments.length,
      fuente: sourceNombre
    });

  } catch (err) {
    console.error("❌ Error convirtiendo línea a palabra:", err);
    toast("❌ Error al convertir a palabras: " + err.message, "error", 6000);
  }
}

/**
 * Audita y corrige karaokes ya guardados en Supabase.
 * Revisa cada karaoke en busca de tiempos negativos, orden desordenado,
 * duración inválida y solapamientos entre palabras. Corrige automáticamente
 * y guarda el resultado.
 */
export async function auditarYCorregirKaraokesExistentes() {
  const btn = $("auditarKaraokesExistentesBtn");
  const statsEl = $("auditarKaraokesStats");
  const textoOriginal = btn?.textContent || "Auditar y corregir karaokes ya hechos";

  if (btn) {
    btn.disabled = true;
    btn.textContent = "Auditando…";
  }
  if (statsEl) statsEl.innerHTML = "";

  try {
    const todos = await getAllLibraryItemsFromSupabase();
    const karaokes = (todos || []).filter((it) =>
      it && it.type === "karaoke" && lyricsComoArray(it.lyrics).length > 0
    );

    if (!karaokes.length) {
      toast("ℹ️ No hay karaokes guardados para auditar.", "info");
      return;
    }

    // Analizar cada karaoke para detectar problemas
    const resultados = [];

    for (const karaoke of karaokes) {
      const words = flattenKaraokeWords(karaoke.lyrics);
      if (!words.length) {
        resultados.push({ karaoke, problemas: [], palabras: [], error: "sin palabras" });
        continue;
      }

      // Validar tiempos originales
      const validacion = validarYCorregirTiempos(words, 0.01) || { words: [], problemas: [] };
      const palabrasValidas = validacion.words;
      const problemas = validacion.problemas;

      // Agrupar en segmentos y validar de nuevo los tiempos resultantes
      // (groupWordsToKaraokeSegments puede recalcular end de palabras)
      const segments = groupWordsToKaraokeSegments(palabrasValidas);
      const palabrasSegmentadas = segments.flatMap(s => s.words || []);
      const validacionPost = validarYCorregirTiempos(palabrasSegmentadas, 0.01) || { words: [], problemas: [] };

      resultados.push({
        karaoke,
        palabras: validacionPost.words, // usar palabras ya validadas tras segmentación
        problemas: validacionPost.problemas,
        tieneProblemas: validacionPost.problemas.length > 0,
        segmentoCount: segments.length
      });
    }

    const conProblemas = resultados.filter((r) => r.tieneProblemas).length;
    const sinProblemas = resultados.length - conProblemas;
    const totalProblemas = resultados.reduce((sum, r) => sum + r.problemas.length, 0);

    // Mostrar estadísticas visibles
    if (statsEl) {
      statsEl.innerHTML = `
        <strong>🔍 Auditoría completada:</strong><br>
        Total karaokes: ${resultados.length}<br>
        ✅ Sin problemas: ${sinProblemas}<br>
        ⚠️ Con problemas de tiempo: ${conProblemas}<br>
        🔧 Problemas detectados en total: ${totalProblemas}
      `;
    }

    if (conProblemas === 0) {
      toast("✅ Todos los karaokes tienen tiempos correctos. No hay nada que corregir.", "ok", 5000);
      return;
    }

    const listaProblemas = resultados
      .filter((r) => r.tieneProblemas)
      .map((r) => {
        const muestra = r.problemas.slice(0, 3).map((p) => `• ${p.palabra}: ${p.problema}`).join("\n");
        const mas = r.problemas.length > 3 ? `\n… y ${r.problemas.length - 3} más` : "";
        return `🎵 ${r.karaoke.name}: ${r.problemas.length} problema(s)${mas}\n${muestra}`;
      })
      .join("\n\n");

    const continuar = await confirmDialog(
      `Se auditaron ${resultados.length} karaokes.\n\n` +
      `✅ ${sinProblemas} están bien.\n` +
      `⚠️ ${conProblemas} tienen ${totalProblemas} problema(s) de tiempo en total.\n\n` +
      `Lista de problemas:\n${listaProblemas.slice(0, 500)}${listaProblemas.length > 500 ? "\n…" : ""}\n\n` +
      `¿Corregir y guardar los ${conProblemas} karaokes con problemas?`,
      { okText: "Sí, corregir y guardar", cancelText: "Cancelar" }
    );

    if (!continuar) {
      if (btn) { btn.disabled = false; btn.textContent = textoOriginal; }
      return;
    }

    // Preguntar si quiere descargar copia de seguridad antes de modificar
    const quiereBackup = await confirmDialog(
      "¿Descargar copia de seguridad antes de modificar?",
      { okText: "Sí, descargar backup", cancelText: "No, continuar sin backup" }
    );

    // Lista de karaokes con problemas (se usa tanto para backup como para corregir)
    const aCorregir = resultados.filter((r) => r.tieneProblemas);

    if (quiereBackup) {
      descargarBackupKaraokes(aCorregir.map((r) => r.karaoke));
    }

    let corregidos = 0;
    let fallidos = 0;
    const detalles = [];
    const MAX_INTENTOS = 3;

    // Procesar secuencialmente (uno tras otro) para no saturar Supabase
    for (let i = 0; i < aCorregir.length; i++) {
      const r = aCorregir[i];
      let exito = false;
      let ultimoError = "error desconocido";

      for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
        try {
          // Las palabras ya están validadas (antes y después de segmentación)
          const karaokeSegments = groupWordsToKaraokeSegments(r.palabras);

          if (!karaokeSegments.length) {
            ultimoError = "no se generaron segmentos";
            continue;
          }

          await updateLibraryItemsFromSupabase(r.karaoke.id, {
            lyrics: karaokeSegments,
            transcription: karaokeSegments,
            isSincronizada: true,
            isReadyKaraoke: true
          });

          exito = true;
          break;
        } catch (err) {
          ultimoError = err.message;
          console.warn(`⚠️ Intento ${intento} falló para "${r.karaoke.name}":`, err);
          if (intento < MAX_INTENTOS) {
            await new Promise(resolve => setTimeout(resolve, 500 * intento)); // retraso exponencial
          }
        }
      }

      if (exito) {
        corregidos++;
      } else {
        fallidos++;
        detalles.push(`${r.karaoke.name}: ${ultimoError}`);
      }

      // Actualizar progreso visible tras cada karaoke
      setReprocessStatus(`🔧 Corrigiendo ${i + 1}/${aCorregir.length}: ${r.karaoke.name}`);
    }

    const resumen =
      `Corrección terminada.\n\n` +
      `✅ Corregidos: ${corregidos}\n` +
      `❌ Fallidos: ${fallidos}` +
      (detalles.length
        ? `\n\nDetalles:\n${detalles.slice(0, 8).join("\n")}${detalles.length > 8 ? `\n… y ${detalles.length - 8} más (ver consola)` : ""}`
        : "");

    console.log("🔍 [estudio.js] Auditoría y corrección:", { corregidos, fallidos, detalles });
    setReprocessStatus(`✅ ${corregidos} corregidos · ❌ ${fallidos} fallidos`);

    await confirmDialog(resumen, { okText: "Entendido", cancelText: "Cerrar" });
    toast(
      corregidos ? `✅ ${corregidos} karaokes corregidos` : "⚠️ No se pudo corregir ningún karaoke",
      corregidos ? "ok" : "warn",
      6000
    );

    try {
      await renderLibrary("karaoke");
    } catch (e) {
      console.warn("No se pudo refrescar la biblioteca tras la auditoría:", e);
    }

  } catch (err) {
    console.error("❌ Error en auditoría de karaokes:", err);
    setReprocessStatus(`❌ Error: ${err.message}`);
    toast(`❌ No se pudo auditar: ${err.message}`, "error", 6000);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = textoOriginal;
    }
  }
}

