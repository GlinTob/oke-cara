import { $, toast, safeAdd, pauseAllRegisteredAudio } from "./modules/utils.js";

// FIX #18: se eliminó la copia local de safeAdd (no idempotente, duplicaba
// listeners). Ahora se usa el de utils.js (idempotente por WeakMap).

export const state = {
  instrumentalUrl: null,
  letraLrc: "",
  isRecording: false
};

// FIX #6: eliminada la variable local `autoScrollEnabled` que duplicaba la de
// `estudio.js`. Ahora el botón consulta el estado real via `toggleAutoScrollEstudio()`
// (que retorna el valor actualizado) para evitar desincronización en hot-reload
// o reimportaciones del módulo.
// ============================================
// 🚀 ENRUTADOR DINÁMICO Y DESCARGA BAJO DEMANDA (LAZY IMPORT)
// ============================================
// Limpieza al salir de un tab: detiene audios/mics/renders que de otro modo
// seguirían vivos en segundo plano (grabación karaoke, mic del afinador,
// guía sonando, render offline de tono, test de mics).
let currentTabId = null;
// Puerta anti-carreras: clics rápidos a tabs disparan showTab concurrentes;
// el init tardío de un tab anterior no debe ejecutarse sobre el tab actual.
let navSeq = 0;
// Inits que registran listeners: una sola vez (re-entrar duplicaba handlers).
const tabsIniciados = new Set();
// Bloqueo de doble clic en importación de catálogo
let importandoCatalogo = false;
window.supabaseReady = false;

// Limpieza entre pestañas: es "best-effort" (los destroys son idempotentes, pero
// si uno falla no debe bloquear la navegación). Se respalda con tokens: `navSeq`
// (anti-carrera de navegación en showTab) y `karaokeStartSession` (invalida los
// starts de karaoke en vuelo).
async function cleanupTab(tabId) {
  try {
    // Red de seguridad: pausa cualquier reproductor registrado (incluidos los
    // `new Audio()` fuera del DOM y los previews de karaoke). Los destroys de
    // cada módulo siguen haciendo su limpieza específica debajo.
    pauseAllRegisteredAudio();

    if (tabId === "karaoke") {
      const { destroyKaraoke } = await import("./modules/karaoke.js?v=18");
      if (typeof destroyKaraoke === "function") destroyKaraoke();
    } else if (tabId === "afinador") {
      const { destroyAfinador } = await import("./modules/afinador.js?v=1");
      if (typeof destroyAfinador === "function") destroyAfinador();
    } else if (tabId === "cambiar-tono") {
      const { destroyCambiarTono } = await import("./modules/cambiar-tono.js?v=6");
      if (typeof destroyCambiarTono === "function") destroyCambiarTono();
    } else if (tabId === "config") {
      const { destroyConfig } = await import("./modules/config.js?v=9");
      if (typeof destroyConfig === "function") destroyConfig();
    } else if (tabId === "estudio") {
      // Pausar audios y soltar el teclado de taps al salir, SIN cancelar la
      // sesión (cancelTapSync borraría el progreso; al volver se reanuda).
      try {
        const { handleTapSyncKeypress } = await import("./modules/estudio.js");
        if (typeof handleTapSyncKeypress === "function") {
          document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true });
        }
      } catch (e) {}
      document.querySelectorAll("audio").forEach((a) => {
        try { a.pause(); } catch (e) {}
      });
    } else if (tabId === "biblioteca") {
      // Detener el reproductor de Biblioteca, que se crea con `new Audio()` y
      // no está en el DOM (querySelectorAll no lo alcanza).
      try {
        const { stopLibraryAudio } = await import("./modules/biblioteca.js?v=4");
        if (typeof stopLibraryAudio === "function") stopLibraryAudio({ silent: true });
      } catch (e) {}
      // Pausar además cualquier preview que sí esté en el DOM.
      document.querySelectorAll("audio").forEach((a) => {
        try { a.pause(); } catch (e) {}
      });
    }
  } catch (e) {
    console.warn(`No se pudo limpiar el tab [${tabId}]:`, e);
  }
}

// Expuesto para módulos que no pueden importar script.js (importarlo pelado
// duplicaría la instancia y sus listeners).
window.showTab = showTab;
export async function showTab(tabId) {
  const originalTabId = String(tabId);
  const normalizedTabId = originalTabId.toLowerCase();
  // Token primero: si durante la limpieza arranca otra navegación, se aborta.
  const navAhora = ++navSeq;

  console.log(`\n📌 [Navegación] Solicitando cambio a la pestaña: [${normalizedTabId.toUpperCase()}]`);

  if (currentTabId && currentTabId !== normalizedTabId) {
    await cleanupTab(currentTabId);
    if (navAhora !== navSeq) return;
  }

  document.querySelectorAll(".tab").forEach(tab => tab.classList.remove("active"));

  const target = document.getElementById(normalizedTabId);
  if (target) {
    target.classList.add("active");
  } else {
    console.warn(`⚠️ No se encontró la pestaña con ID: ${normalizedTabId}`);
    return;
  }

  currentTabId = normalizedTabId;

  document.querySelectorAll(".sidebar button").forEach(btn => btn.classList.remove("active"));

  const btnMap = {
    config: "btnConfig",
    biblioteca: "btnBiblioteca",
    estudio: "btnEstudio",
    afinador: "btnAfinador",
    "cambiar-tono": "btnCambiarTono",
    karaoke: "btnKaraoke"
  };

  const activeBtn = document.getElementById(btnMap[normalizedTabId]);
  if (activeBtn) activeBtn.classList.add("active");

  // Si durante la limpieza arrancó otra navegación, abortar: el init tardío
  // no debe ejecutarse sobre el tab nuevo.
  if (navAhora !== navSeq) return;

  // Inits con listeners: una sola vez por sesión (re-entrar duplicaba handlers).
  const initUnaVez = (tab) => {
    if (tabsIniciados.has(tab)) return false;
    tabsIniciados.add(tab);
    return true;
  };

  try {
    if (normalizedTabId === "config") {
      console.log("⚙️ [Lazy Load] Cargando configuraciones de hardware...");
      const { initSettings, loadAvailableMics } = await import("./modules/config.js?v=9");
      if (navAhora !== navSeq) return;
      if (typeof initSettings === "function") initSettings();
      if (typeof loadAvailableMics === "function") await loadAvailableMics();
    } else if (normalizedTabId === "biblioteca") {
      console.log("📁 [Lazy Load] Cargando visor de Base de Datos...");
      const { initBiblioteca, renderLibrary } = await import("./modules/biblioteca.js?v=4");
      if (navAhora !== navSeq) return;
      if (typeof initBiblioteca === "function" && initUnaVez("biblioteca")) {
        initBiblioteca();
      }
      // B1: sin esta llamada la primera visita mostraba solo el placeholder
      // hasta pulsar un filtro o escribir en el buscador.
      if (typeof renderLibrary === "function") await renderLibrary("todos");
      if (navAhora !== navSeq) return;
    } else if (normalizedTabId === "estudio") {
      console.log("🎧 [Lazy Load] Cargando entorno de sincronización y listados...");
      const { initEstudio, refreshStudioChecklist, reattachTapKeys, refreshStudioSelectors } = await import("./modules/estudio.js");
      if (navAhora !== navSeq) return;
      if (typeof initEstudio === "function" && initUnaVez("estudio")) {
        await initEstudio();
      }
      // E4: repoblar los selects en cada entrada (tras borrar o convertir un
      // ítem en Biblioteca, las opciones viejas quedaban obsoletas).
      if (typeof refreshStudioSelectors === "function") await refreshStudioSelectors();
      if (navAhora !== navSeq) return;
      if (typeof refreshStudioChecklist === "function") refreshStudioChecklist();
      // Si había taps en curso al salir, re-enganchar el teclado.
      if (typeof reattachTapKeys === "function") reattachTapKeys();
    } else if (normalizedTabId === "afinador") {
      console.log("🎵 [Lazy Load] Módulo Afinador Vocal listo.");
      const { initAfinadorUI } = await import("./modules/afinador.js?v=1");
      if (navAhora !== navSeq) return;
      if (typeof initAfinadorUI === "function") initAfinadorUI();
    } else if (normalizedTabId === "cambiar-tono") {
      console.log("🎼 [Lazy Load] Módulo Cambiar Tono listo.");
      const { initCambiarTono, loadPitchKaraokeOptions } = await import("./modules/cambiar-tono.js?v=6");
      if (navAhora !== navSeq) return;
      if (typeof initCambiarTono === "function" && initUnaVez("cambiar-tono")) initCambiarTono();
      if (typeof loadPitchKaraokeOptions === "function") await loadPitchKaraokeOptions();
    } else if (normalizedTabId === "karaoke") {
      console.log("🎤 [Lazy Load] Inicializando Canvas e Históricos de Canto...");
      const { loadTrackOptionsInKaraoke, loadKaraokeSong } = await import("./modules/karaoke.js?v=18");
      const { inicializarEscenarioDesdeMemoria } = await import("./modules/config.js?v=9");
      if (navAhora !== navSeq) return;

      if (typeof inicializarEscenarioDesdeMemoria === "function") inicializarEscenarioDesdeMemoria();
      if (typeof loadTrackOptionsInKaraoke === "function") await loadTrackOptionsInKaraoke();
      if (navAhora !== navSeq) return;

      const track = $("karaokeTrack");
      // Solo carga si el ID cambió desde la última carga (evita recargar
      // red en cada entrada al tab).
      const kid = track?.dataset.karaokeId;
      if (track && kid && track.dataset.loadedId !== kid && typeof loadKaraokeSong === "function") {
        await loadKaraokeSong(kid);
        if (navAhora !== navSeq) return;
        track.dataset.loadedId = kid;
      }
    }
  } catch (error) {
    console.error(`❌ [Lazy Load Error] Falló el módulo [${normalizedTabId}]:`, error);
  }
}

// --- CONTROLADOR COMPARTIDO DEL MONITOR DE KARAOKE GRAPHICS ---
let _karaokeRenderPincel = null;
export async function drawKaraokeMonitor(currentTime, currentFreq, currentFreq2 = 0) {
  const canvas = $("karaokeCanvas");
  if (!canvas) return;

  // Cachear la referencia al renderizador para evitar un import dinámico por cada repintado
  if (!_karaokeRenderPincel) {
    const { drawKaraokeMonitor: renderPincel } = await import('./modules/karaoke.js?v=18');
    _karaokeRenderPincel = renderPincel;
  }
  if (typeof _karaokeRenderPincel === "function") {
    _karaokeRenderPincel(currentTime, currentFreq, currentFreq2);
  }
}

// ============================================
// 👋 BIENVENIDA (pantalla completa, primera vez)
// ============================================
const WELCOME_KEY = "karaokeTrain_bienvenidaVista";

function leerBienvenidaVista() {
  try {
    return localStorage.getItem(WELCOME_KEY) === "1";
  } catch (e) {
    return true;
  }
}

let welcomePaso = 0;
const WELCOME_TOTAL = 5;

function pintarPasoBienvenida() {
  document.querySelectorAll(".welcome-step").forEach((el) => {
    const n = Number(el.dataset.paso || 0);
    el.hidden = n !== welcomePaso;
  });
  document.querySelectorAll(".welcome-dots span").forEach((el) => {
    el.classList.toggle("active", Number(el.dataset.dot || 0) === welcomePaso);
  });
  const contador = $("welcomeContador");
  if (contador) contador.textContent = `Paso ${welcomePaso + 1} de ${WELCOME_TOTAL}`;
  const prev = $("welcomePrevBtn");
  const next = $("welcomeNextBtn");
  const empezar = $("welcomeStartBtn");
  const ultimo = welcomePaso === WELCOME_TOTAL - 1;
  if (prev) prev.disabled = welcomePaso === 0;
  if (next) next.hidden = ultimo;
  if (empezar) empezar.hidden = !ultimo;
}

function mostrarBienvenida() {
  const overlay = $("welcomeOverlay");
  if (!overlay) return;
  welcomePaso = 0;
  pintarPasoBienvenida();
  overlay.hidden = false;
  try {
    document.body.style.overflow = "hidden";
  } catch (e) {}
}

function ocultarBienvenida(marcarVista = true) {
  const overlay = $("welcomeOverlay");
  if (!overlay) return;
  overlay.hidden = true;
  try {
    document.body.style.overflow = "";
  } catch (e) {}
  if (marcarVista) {
    try {
      localStorage.setItem(WELCOME_KEY, "1");
    } catch (e) {}
  }
}

// Expuesta para reabrirla desde Configuración sin borrar la marca.
window.mostrarBienvenida = () => mostrarBienvenida();

function iniciarAplicacion() {
  console.log("🏁 [karaokeTrain] El núcleo del sistema ha arrancado exitosamente.");
  if (!leerBienvenidaVista()) mostrarBienvenida();
  showTab("Config");
}

// ============================================
// DomContentLoaded — CAPA GENERAL DE INYECCIÓN DE EVENTOS
// ============================================
document.addEventListener("DOMContentLoaded", async () => {
  // --- INICIALIZACIÓN DE SUPABASE CON RETRY ---
  const initSupabaseWithRetry = async (retries = 8, delay = 500) => {
    for (let i = 0; i < retries; i++) {
      if (window.supabase) {
        try {
          const { initSupabase } = await import("./modules/biblioteca.js?v=4");
          if (typeof initSupabase === "function") {
            await initSupabase();
            console.log("✅ Supabase inicializado correctamente.");
            window.supabaseReady = true;
            return true;
          }
        } catch (err) {
          console.warn(`⚠️ Intento ${i + 1} de inicializar Supabase falló:`, err);
        }
      }
      console.log(`⏳ Esperando a Supabase... (intento ${i + 1}/${retries})`);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 1.5, 3000);
    }
    console.error("❌ No se pudo inicializar Supabase tras varios intentos.");
    window.supabaseReady = false;
    toast("No se pudo conectar con la base de datos. Revisa tu conexión y recarga.", "error", 6000);
    return false;
  };

  // FIX #5: NO esperamos al retry en frío. Antes, un fallo del CDN de
  // Supabase (o del integrity) dejaba la app muerta ~16 s: sin listeners del
  // sidebar, sin tema y sin bienvenida. El retry pasa a segundo plano y los
  // módulos que necesitan DB esperan por su cuenta (initSupabase reintentará).
  initSupabaseWithRetry().catch((e) => console.warn("Retry de Supabase abortado:", e));


  // FIX #20: localStorage protegido con try/catch (modo incógito/privado puede
  // lanzar SecurityError y dejar la app muerta en el arranque).
  let temaGuardado = "oscuro";
  try {
    temaGuardado = localStorage.getItem("karaokeTrain_theme") || "oscuro";
  } catch (e) {
    console.warn("localStorage no disponible, usando tema por defecto.", e);
  }
  document.documentElement.setAttribute("data-theme", temaGuardado);
  document.body.setAttribute("data-theme", temaGuardado);

  // El tema del escenario de karaoke lo aplica karaoke.js directamente en el
  // canvas (karaokeStageThemeCache); no existe un contenedor DOM de letras.

  const karaokePlayer = $("karaokeTrack") || $("trackPlayer");
  if (karaokePlayer) {
    karaokePlayer.addEventListener("timeupdate", () => {
      if (typeof window.syncKaraokeMonitor === "function") {
        window.syncKaraokeMonitor(karaokePlayer.currentTime);
      }
      if (typeof drawKaraokeMonitor === "function" && (typeof window.karaokeMediaRecorder === "undefined" || !window.karaokeMediaRecorder || window.karaokeMediaRecorder.state !== "recording")) {
        drawKaraokeMonitor(karaokePlayer.currentTime, -1, -1);
      }
    });

    karaokePlayer.addEventListener("ended", () => {
      if (typeof window.syncKaraokeMonitor === "function") {
        window.syncKaraokeMonitor(0);
      }
    });
  }

  const studioPlayer = $("player");
  if (studioPlayer) {
    studioPlayer.addEventListener("timeupdate", () => {
      if (typeof window.updateKaraokeHighlight === "function") {
        window.updateKaraokeHighlight(studioPlayer.currentTime);
      }
    });
    studioPlayer.addEventListener("ended", () => {
      if (typeof window.updateKaraokeHighlight === "function") {
        window.updateKaraokeHighlight(0);
      }
    });
  }

  // --- NAVEGACIÓN SIDEBAR ---
  safeAdd("btnAfinador", "click", () => showTab("afinador"));
  safeAdd("btnEstudio", "click", () => showTab("estudio"));
  safeAdd("btnBiblioteca", "click", () => showTab("biblioteca"));
  safeAdd("btnCambiarTono", "click", () => showTab("cambiar-tono"));
  safeAdd("btnKaraoke", "click", () => showTab("karaoke"));
  safeAdd("btnConfig", "click", () => showTab("Config"));

  // --- EVENTOS AFINADOR ---
  safeAdd("recordBtn", "click", async () => {
    const { toggleRecording } = await import("./modules/afinador.js?v=1");
    if (typeof toggleRecording === "function") toggleRecording();
  });

  // --- EVENTOS ESTUDIO ---
  safeAdd("loadStudioTrackBtn", "click", async () => {
    const { loadSelectedTrackFromLibraryStudio } = await import("./modules/estudio.js");
    if (typeof loadSelectedTrackFromLibraryStudio === "function") loadSelectedTrackFromLibraryStudio();
  });
  safeAdd("loadSelectedVoiceBtn", "click", async () => {
    const { loadSelectedVoiceFromLibrary } = await import("./modules/estudio.js");
    if (typeof loadSelectedVoiceFromLibrary === "function") loadSelectedVoiceFromLibrary();
  });
  safeAdd("loadSelectedTextBtn", "click", async () => {
    const { loadSelectedTextFromLibrary } = await import("./modules/estudio.js");
    if (typeof loadSelectedTextFromLibrary === "function") loadSelectedTextFromLibrary();
  });
  safeAdd("applyCorrectedLyricsBtn", "click", async () => {
    const { applyCorrectedLyrics } = await import("./modules/estudio.js");
    if (typeof applyCorrectedLyrics === "function") applyCorrectedLyrics();
  });

    safeAdd("toggleAutoScrollBtn", "click", async () => {
    // FIX #6: ahora pedimos a estudio.js que togglee Y nos devuelva el estado
    // actualizado. No guardamos una copia local para evitar desincronización.
    const estudioModule = await import("./modules/estudio.js");
    const enabled = typeof estudioModule.toggleAutoScrollEstudio === "function"
      ? estudioModule.toggleAutoScrollEstudio()
      : !document.getElementById("toggleAutoScrollBtn")?.textContent.includes("ON");
    const btn = $("toggleAutoScrollBtn");
    if (btn) {
      btn.textContent = enabled ? "🔒 Auto-scroll: ON" : "🔓 Auto-scroll: OFF";
      btn.style.background = enabled ? "#f59e0b" : "#6b7280";
    }
  });

  safeAdd("startTapSyncBtn", "click", async () => {
    const { startTapSync } = await import("./modules/estudio.js");
    if (typeof startTapSync === "function") startTapSync();
  });
  safeAdd("cancelTapSyncBtn", "click", async () => {
    const { cancelTapSync } = await import("./modules/estudio.js");
    if (typeof cancelTapSync === "function") cancelTapSync();
  });
  safeAdd("tapBeatBtn", "click", async () => {
    const { recordTap } = await import("./modules/estudio.js");
    if (typeof recordTap === "function") recordTap();
  });

  safeAdd("deshacerTapBtn", "click", async () => {
    const { deshacerUltimoTap } = await import("./modules/estudio.js");
    if (typeof deshacerUltimoTap === "function") deshacerUltimoTap();
  });

  safeAdd("aplicarEditarTiempoBtn", "click", async () => {
    const { editarTiempoPalabraTap, obtenerEstadoTap } = await import("./modules/estudio.js");
    if (typeof editarTiempoPalabraTap === "function" && typeof obtenerEstadoTap === "function") {
      const input = $("editarTiempoInput");
      const valor = input ? input.value : "";
      if (valor === "") {
        toast("⚠️ Ingresa un tiempo válido.", "warn");
        return;
      }
      const estado = obtenerEstadoTap();
      // La palabra actual es la que está por editar (tapSyncCurrentIndex apunta a la siguiente)
      // Si hay al menos un tap registrado, editamos la última (índice - 1); si no, la primera (0)
      const indiceEditar = estado.index > 0 ? estado.index - 1 : 0;
      if (indiceEditar >= estado.lineas.length) {
        toast("⚠️ No hay palabra en ese índice para editar.", "warn");
        return;
      }
      editarTiempoPalabraTap(indiceEditar, valor);
      console.log(`✏️ Editando palabra ${indiceEditar} ("${estado.lineas[indiceEditar]}") a ${valor}s`);
    }
  });
  safeAdd("applyTapSyncBtn", "click", async () => {
    const { finishTapSync } = await import("./modules/estudio.js");
    if (typeof finishTapSync === "function") finishTapSync();
  });
  safeAdd("redoTapSyncBtn", "click", async () => {
    const { cancelTapSync, startTapSync } = await import("./modules/estudio.js");
    if (typeof cancelTapSync === "function") cancelTapSync();
    if (typeof startTapSync === "function") startTapSync();
  });
  safeAdd("tapPartP1Btn", "click", async () => {
    const { setCurrentTapPart } = await import("./modules/estudio.js");
    if (typeof setCurrentTapPart === "function") setCurrentTapPart("P1");
  });
  safeAdd("tapPartP2Btn", "click", async () => {
    const { setCurrentTapPart } = await import("./modules/estudio.js");
    if (typeof setCurrentTapPart === "function") setCurrentTapPart("P2");
  });
  safeAdd("tapPartDuoBtn", "click", async () => {
    const { setCurrentTapPart } = await import("./modules/estudio.js");
    if (typeof setCurrentTapPart === "function") setCurrentTapPart("DUO");
  });

  // --- EVENTOS BIBLIOTECA ---
  // Filtros de carpeta con import versionado único (los onclick inline usaban
  // ruta pelada y duplicaban la instancia del módulo).
  document.querySelectorAll(".folder-btn[data-filter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const { renderLibrary } = await import("./modules/biblioteca.js?v=4");
      if (typeof renderLibrary === "function") renderLibrary(btn.dataset.filter);
    });
  });
  safeAdd("saveLibraryFileBtn", "click", async () => {
    const { saveManualFileToLibrary } = await import("./modules/biblioteca.js?v=4");
    if (typeof saveManualFileToLibrary === "function") saveManualFileToLibrary();
  });
  // B2/B3: el accept de `libraryFileType` lo gestiona SOLO biblioteca.js
  // (fuente única) y `libraryFileName` no existe en el HTML: se eliminaron
  // los handlers duplicados/muertos.

  // --- EVENTOS CAMBIAR TONO ---
  safeAdd("loadPitchKaraokeBtn", "click", async () => {
    const { loadSelectedPitchKaraoke } = await import("./modules/cambiar-tono.js?v=6");
    if (typeof loadSelectedPitchKaraoke === "function") loadSelectedPitchKaraoke();
  });
  safeAdd("pitchPlayBtn", "click", async () => {
    const { playPitchShifted } = await import("./modules/cambiar-tono.js?v=6");
    if (typeof playPitchShifted === "function") playPitchShifted();
  });
  safeAdd("pitchStopBtn", "click", async () => {
    const { stopPitchShifted } = await import("./modules/cambiar-tono.js?v=6");
    if (typeof stopPitchShifted === "function") stopPitchShifted();
  });
  safeAdd("pitchSaveBtn", "click", async () => {
    const { savePitchShiftedToLibrary } = await import("./modules/cambiar-tono.js?v=6");
    if (typeof savePitchShiftedToLibrary === "function") savePitchShiftedToLibrary();
  });
  safeAdd("pitchSendToKaraokeBtn", "click", async () => {
    const { sendPitchShiftedToKaraokeMonitor } = await import("./modules/cambiar-tono.js?v=6");
    if (typeof sendPitchShiftedToKaraokeMonitor === "function") sendPitchShiftedToKaraokeMonitor();
  });

  // --- EVENTOS KARAOKE ---
  safeAdd("karaokeTrackSelect", "change", async () => {
    const { loadKaraokeSong } = await import("./modules/karaoke.js?v=18");
    const id = $("karaokeTrackSelect")?.value;
    if (id && typeof loadKaraokeSong === "function") loadKaraokeSong(id);
  });
  safeAdd("karaokeDuoSplitToggleBtn", "click", async () => {
    const { toggleKaraokeDuoSplitMode } = await import("./modules/karaoke.js?v=18");
    if (typeof toggleKaraokeDuoSplitMode === "function") toggleKaraokeDuoSplitMode();
  });
  safeAdd("karaokeStartBtn", "click", async () => {
    const { startKaraokeRecording } = await import("./modules/karaoke.js?v=18");
    if (typeof startKaraokeRecording === "function") {
      const r = startKaraokeRecording();
      if (r && typeof r.catch === "function") r.catch((e) => console.error("Error al iniciar karaoke:", e));
    }
  }, "karaokeStartBtn_click");
  safeAdd("karaokeStopBtn", "click", async () => {
    const { stopKaraokeRecording } = await import("./modules/karaoke.js?v=18");
    if (typeof stopKaraokeRecording === "function") stopKaraokeRecording();
  }, "karaokeStopBtn_click");
  safeAdd("karaokeRestartBtn", "click", async () => {
    const { restartKaraokeRecording } = await import("./modules/karaoke.js?v=18");
    if (typeof restartKaraokeRecording === "function") restartKaraokeRecording();
  }, "karaokeRestartBtn_click");
  safeAdd("karaokeMixBtn", "click", async () => {
    const { mixKaraoke } = await import("./modules/karaoke.js?v=18");
    if (typeof mixKaraoke === "function") mixKaraoke();
  }, "karaokeMixBtn_click");

  // --- EVENTOS AFINADOR ---
  safeAdd("convertirALineaAPalabraBtn", "click", async () => {
    const { convertirLineaAPalabra } = await import("./modules/estudio.js");
    if (typeof convertirLineaAPalabra === "function") convertirLineaAPalabra();
  }, "convertirALineaAPalabraBtn_click");

  safeAdd("convertirKaraokesLineaAPalabraBtn", "click", async () => {
    console.log("🎼 [script.js] clic en convertir karaokes existentes");
    try {
      const { convertirKaraokesLineaAPalabraExistentes } = await import("./modules/estudio.js");
      if (typeof convertirKaraokesLineaAPalabraExistentes === "function") {
        console.log("🎼 [script.js] ejecutando convertirKaraokesLineaAPalabraExistentes");
        convertirKaraokesLineaAPalabraExistentes();
      } else {
        console.error("❌ [script.js] convertirKaraokesLineaAPalabraExistentes no es función");
      }
    } catch (err) {
      console.error("❌ [script.js] Error al importar/ejecutar convertir karaokes:", err);
      toast("❌ Error al convertir karaokes: " + err.message, "error", 6000);
    }
  });

  safeAdd("auditarKaraokesExistentesBtn", "click", async () => {
    console.log("🔍 [script.js] clic en auditar karaokes existentes");
    try {
      const { auditarYCorregirKaraokesExistentes } = await import("./modules/estudio.js");
      if (typeof auditarYCorregirKaraokesExistentes === "function") {
        console.log("🔍 [script.js] ejecutando auditarYCorregirKaraokesExistentes");
        auditarYCorregirKaraokesExistentes();
      } else {
        console.error("❌ [script.js] auditarYCorregirKaraokesExistentes no es función");
      }
    } catch (err) {
      console.error("❌ [script.js] Error al importar/ejecutar auditoría de karaokes:", err);
      toast("❌ Error al auditar karaokes: " + err.message, "error", 6000);
    }
  });

  // --- EVENTOS CONFIGURACIÓN HARDWARE MICS ---
  safeAdd("refreshMicsBtn", "click", async () => {
    const { loadAvailableMics } = await import("./modules/config.js?v=9");
    if (typeof loadAvailableMics === "function") loadAvailableMics();
  });
  safeAdd("testMic1Btn", "click", async () => {
    const { testMicrophone } = await import("./modules/config.js?v=9");
    if (typeof testMicrophone === "function") testMicrophone(1);
  });
  safeAdd("testMic2Btn", "click", async () => {
    const { testMicrophone } = await import("./modules/config.js?v=9");
    if (typeof testMicrophone === "function") testMicrophone(2);
  });
  safeAdd("stopMic1TestBtn", "click", async () => {
    const { stopMicTest } = await import("./modules/config.js?v=9");
    if (typeof stopMicTest === "function") stopMicTest(1, true);
  });
  safeAdd("stopMic2TestBtn", "click", async () => {
    const { stopMicTest } = await import("./modules/config.js?v=9");
    if (typeof stopMicTest === "function") stopMicTest(2, true);
  });

  // --- EVENTOS BIENVENIDA (tour 5 pasos) ---
  safeAdd("welcomeStartBtn", "click", () => ocultarBienvenida(true));
  safeAdd("welcomeOmitirBtn", "click", () => ocultarBienvenida(true));
  safeAdd("verBienvenidaBtn", "click", () => mostrarBienvenida());
  safeAdd("welcomeNextBtn", "click", () => {
    if (welcomePaso < WELCOME_TOTAL - 1) {
      welcomePaso += 1;
      pintarPasoBienvenida();
    }
  });
  safeAdd("welcomePrevBtn", "click", () => {
    if (welcomePaso > 0) {
      welcomePaso -= 1;
      pintarPasoBienvenida();
    }
  });

  // Importar catálogo de canciones desde Biblioteca
  safeAdd("importCatalogBtn", "click", async () => {
    const btn = $("importCatalogBtn");
    if (!btn) return;
    if (importandoCatalogo) return; // Evita doble clic / importaciones concurrentes
    try {
      importandoCatalogo = true;
      btn.disabled = true;
      btn.textContent = "Importando...";
      const { importCatalog } = await import("./modules/biblioteca.js?v=4");
      const results = await importCatalog();
      const successful = results.filter(r => r.success).length;
      const total = results.length;
      btn.textContent = `Importar catálogo de canciones`;
      btn.disabled = false;
      if (successful > 0) {
        toast(`${successful}/${total} canción(es) importada(s) correctamente`, "success");
      } else if (total > 0) {
        toast("No se pudieron importar las canciones", "error");
      }
    } catch (err) {
      console.error("Error importing catalog:", err);
      toast("Error al importar catálogo: " + err.message, "error");
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Importar catálogo de canciones";
      }
    } finally {
      importandoCatalogo = false;
    }
  });

  // Carga inicial diferida
  try {
    const { initSettings, loadAvailableMics, toggleMic2Visibility } = await import("./modules/config.js?v=9");
    if (typeof initSettings === "function") initSettings();
    if (typeof loadAvailableMics === "function") await loadAvailableMics();
    if (typeof toggleMic2Visibility === "function") toggleMic2Visibility();
  } catch (e) {
    console.warn("Inicialización inicial diferida para interacción con usuario.");
  }

  iniciarAplicacion();
});
