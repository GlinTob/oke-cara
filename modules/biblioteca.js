import { $, toast, confirmDialog, registerAudio, unregisterAudio } from "./utils.js"; 

/** 
 * MÓDULO BIBLIOTECA — Gestor de Almacenamiento Remoto, Sincronización Supabase y Cargas R2
 */

let db = null;

// Buscador de biblioteca: texto actual y carpeta activa para re-render.
let librarySearchText = "";
let libraryCurrentFilter = "todos";
let librarySearchTimer = null;
// Turno de render: si dos renderLibrary se solapan (tecleo rápido + red
// lenta), el viejo se descarta y no duplica la lista.
let libraryRenderSeq = 0;

// Columnas necesarias para pintar la Biblioteca y llenar los selectores.
// Deja fuera lyrics/transcription/textoPlano, que son el 98 % del peso y solo
// se necesitan al abrir o cantar un ítem concreto.
const LIBRARY_LIST_FIELDS = [
  "id", "name", "type", "file_path", "file_url", "mimeType", "date",
  "metadata", "isSincronizada", "isReadyKaraoke", "tapModeStyle"
];
const LIBRARY_LIST_COLUMNS = LIBRARY_LIST_FIELDS.join(",");

// Cache completo (incluye letras y transcripciones). Solo lo usan las
// operaciones pesadas: reprocesar, backup, auditar y abrir un ítem.
let libraryCache = null;
let libraryCachePromise = null;
let libraryFetchSeq = 0;

// Cache ligero para listar y buscar. Es el que usa renderLibrary y el que
// llena los selectores, sin descargar los campos pesados.
let libraryListCache = null;
let libraryListPromise = null;
let libraryListFetchSeq = 0;

export function invalidateLibraryCache() {
  libraryCache = null;
  libraryCachePromise = null;
  // Invalida también las peticiones en vuelo: si una respuesta vieja llega
  // después de una mutación, no debe volver a llenar el cache.
  libraryFetchSeq++;

  libraryListCache = null;
  libraryListPromise = null;
  libraryListFetchSeq++;
}

// Audio en reproducción (solo uno a la vez en Biblioteca).
let libraryAudioPlayer = null;
let libraryPlayingItemId = null;
// NOTA: el "ignorar el siguiente error" ya no es un flag global. Cada elemento
// lleva su propia marca `_ignoreNextError` al vaciar `src`, para que el error
// falso de un reproductor no silencie un fallo real de otro.

/**
 * Actualiza el estado disabled de los botones de audio (play/pausa/stop) en
 * el DOM, sin recargar toda la lista de la biblioteca. Solo toca los botones
 * de los ítems con audio.
 */
function refreshAudioButtons() {
  const isPlaying = !!libraryAudioPlayer && !libraryAudioPlayer.paused;
  const playingId = libraryPlayingItemId;

  document.querySelectorAll(".play-library-btn").forEach((btn) => {
    btn.disabled = false; // siempre se puede intentar reproducir
  });

  document.querySelectorAll(".pause-library-btn").forEach((btn) => {
    btn.disabled = !(isPlaying && btn.dataset.id === playingId);
  });

  document.querySelectorAll(".stop-library-btn").forEach((btn) => {
    btn.disabled = !(isPlaying && btn.dataset.id === playingId);
  });
}

// Normaliza para buscar sin importar mayúsculas ni tildes.
function normalizarBusqueda(texto) {
  return String(texto ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// Escapa texto para interpolar en innerHTML (nombres de archivo vienen del
// usuario o de la nube y podrían inyectar HTML/JS).
export function escapeHTML(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
} 

export function initBiblioteca() {
  console.log("[biblioteca.js] Inicializado con Éxito");

  const fileInput = $("libraryFileInput");
  const selectBtn = $("selectLibraryFileBtn");
  const clearBtn = $("clearUploadBtn");
  const typeSelect = $("libraryFileType");

  if (selectBtn && fileInput && !selectBtn.dataset.bound) {
    selectBtn.addEventListener("click", () => fileInput.click());
    selectBtn.dataset.bound = "true";
  }

  if (fileInput && !fileInput.dataset.bound) {
    fileInput.addEventListener("change", handleFileSelection);
    fileInput.dataset.bound = "true";
  }

    if (typeSelect && !typeSelect.dataset.bound) {
    typeSelect.addEventListener("change", () => {
      if (!fileInput) return;

      if (typeSelect.value === "texto" || typeSelect.value === "texto_plano" || typeSelect.value === "letra" || typeSelect.value === "ultrastar_txt") {
        fileInput.setAttribute("accept", ".txt,text/plain");
      } else {
        fileInput.setAttribute("accept", "audio/*,.mp3,.wav,.ogg,.webm,.m4a,.mp4");
      }
    });
    typeSelect.dataset.bound = "true";
  }

  if (clearBtn && !clearBtn.dataset.bound) {
    clearBtn.addEventListener("click", clearUploadSelection);
    clearBtn.dataset.bound = "true";
  }

  const searchInput = $("librarySearchInput");
  const searchClear = $("clearLibrarySearchBtn");
  if (searchInput && !searchInput.dataset.bound) {
    searchInput.dataset.bound = "true";
    searchInput.addEventListener("input", () => {
      librarySearchText = searchInput.value;
      if (searchClear) {
        searchClear.style.display = searchInput.value ? "inline-block" : "none";
      }
      // Pausa breve para no re-renderizar en cada tecla; el filtrado ya es
      // local sobre el cache, no consulta Supabase.
      clearTimeout(librarySearchTimer);
      librarySearchTimer = setTimeout(() => {
        renderLibrary(libraryCurrentFilter);
      }, 250);
    });
  }
  if (searchClear && !searchClear.dataset.bound) {
    searchClear.dataset.bound = "true";
    searchClear.addEventListener("click", () => {
      if (searchInput) searchInput.value = "";
      librarySearchText = "";
      searchClear.style.display = "none";
      renderLibrary(libraryCurrentFilter);
    });
  }
}

// ============================================
// ☁️ INTERACCIONES DIRECTAS CON SUPABASE Y R2
// ============================================ 

export async function initSupabase() {
  if (typeof window.supabaseApp !== "undefined" || typeof window.getSupabaseClient === "function") {
    // FIX #5: el arranque de la app YA no espera al retry de Supabase, así que
    // una acción del usuario puede llegar antes de que el CDN (defer) cargue.
    // Esperamos hasta 4 s antes de reventar con el error de "CDN no cargado".
    for (let i = 0; i < 40 && typeof window.supabase === "undefined"; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    db = window.getSupabaseClient ? window.getSupabaseClient() : window.supabaseApp;
    console.log("Base de datos Supabase conectada en Biblioteca");
    return db;
  } else {
    console.error("Error: No se encontró la configuración de Supabase.");
    throw new Error("Supabase configuration missing");
  }
} 

/**
 * Tabla COMPLETA (incluye lyrics, transcription y textoPlano). Reservada para
 * reprocesar, backups, auditoría y operaciones que necesitan el contenido.
 * Para listar o llenar selectores usar getLibraryListItemsFromSupabase().
 */
export async function getAllLibraryItemsFromSupabase() {
  if (!db) await initSupabase();

  // Cache caliente: el buscador y los cambios de carpeta ya no van a la red.
  if (libraryCache) return libraryCache;

  // Si ya hay una descarga en curso, todos los llamadores esperan la misma
  // promesa (evita duplicar la petición al teclear rápido o cambiar filtros).
  if (libraryCachePromise) return libraryCachePromise;

  const fetchSeq = ++libraryFetchSeq;
  const fetchPromise = (async () => {
    try {
      // Sin tope: con más de 200 filas, el .range(0, 199) escondía los registros
      // viejos en Biblioteca (pero sí salían en Karaoke, que no pagina). Se pagina.
      const PAGE = 500;
      let desde = 0;
      let todos = [];
      for (;;) {
        const { data, error } = await db.from('library').select('*').order('date', { ascending: false }).range(desde, desde + PAGE - 1);
        if (error) throw new Error(`❌ Error al leer la Biblioteca: ${error.message}`);
        todos = todos.concat(data || []);
        if (!data || data.length < PAGE) break;
        desde += PAGE;
      }
      // Solo la última petición escribe el cache: una respuesta vieja que
      // llegue tarde tras invalidar no debe pisar datos más recientes.
      if (fetchSeq === libraryFetchSeq) {
        libraryCache = todos;
        console.log(`✅ Se recuperaron ${todos.length} elementos desde Supabase.`);
      }
      return todos;
    } catch (error) {
      console.error(error.message);
      throw error;
    }
  })();

  libraryCachePromise = fetchPromise;
  try {
    return await fetchPromise;
  } finally {
    if (libraryCachePromise === fetchPromise) libraryCachePromise = null;
  }
}

function proyectarItemListaBiblioteca(item) {
  if (!item) return item;
  const salida = {};
  for (const campo of LIBRARY_LIST_FIELDS) salida[campo] = item[campo];
  // audioBlob no viene de Supabase, pero puede existir en un ítem ya cargado.
  if (item.audioBlob !== undefined) salida.audioBlob = item.audioBlob;
  return salida;
}

function proyectarListaBiblioteca(items) {
  return (items || []).map(proyectarItemListaBiblioteca);
}

/**
 * Lista ligera para pintar tarjetas y llenar selectores. No incluye lyrics,
 * transcription ni textoPlano: esos campos solo se piden al abrir un ítem.
 * Si el cache completo ya está cargado, se proyecta desde ahí sin red.
 */
export async function getLibraryListItemsFromSupabase() {
  if (!db) await initSupabase();

  if (libraryCache) return proyectarListaBiblioteca(libraryCache);
  if (libraryListCache) return libraryListCache;
  if (libraryListPromise) return libraryListPromise;

  const fetchSeq = ++libraryListFetchSeq;
  const fetchPromise = (async () => {
    try {
      const PAGE = 500;
      let desde = 0;
      let todos = [];
      for (;;) {
        const { data, error } = await db
          .from('library')
          .select(LIBRARY_LIST_COLUMNS)
          .order('date', { ascending: false })
          .range(desde, desde + PAGE - 1);
        if (error) throw new Error(`❌ Error al leer la Biblioteca: ${error.message}`);
        todos = todos.concat(data || []);
        if (!data || data.length < PAGE) break;
        desde += PAGE;
      }
      if (fetchSeq === libraryListFetchSeq) {
        libraryListCache = todos;
        console.log(`✅ Se recuperaron ${todos.length} elementos (lista ligera) desde Supabase.`);
      }
      return todos;
    } catch (error) {
      console.error(error.message);
      throw error;
    }
  })();

  libraryListPromise = fetchPromise;
  try {
    return await fetchPromise;
  } finally {
    if (libraryListPromise === fetchPromise) libraryListPromise = null;
  }
}

export async function updateLibraryItemsFromSupabase(id, changes) {
  if (!db) await initSupabase();
  try {
    const { data, error } = await db
      .from('library')
      .update(changes)
      .eq('id', id)
      .select(); 

    if (error) throw new Error(error.message);
    if (!data || data.length === 0) throw new Error(`No se encontró el Item con ID: ${id}`);

    invalidateLibraryCache();
    console.log("Registro actualizado con Éxito en Supabase");
    return data[0];

  } catch (error) {
    console.error(error.message);
    throw error;
  }
}

/**
 * Inserta una fila nueva en `library` sin volver a subir audio a R2.
 * Pensado para el karaoke generado en Estudio: reutiliza el file_url/file_path
 * de la pista y deja intactas las filas originales de pista/voz/texto.
 */
export async function insertLibraryItemInSupabase(payload = {}) {
  if (!db) await initSupabase();
  const row = {
    name: payload.name || "Karaoke",
    type: payload.type || "karaoke",
    file_url: payload.file_url || null,
    file_path: payload.file_path || null,
    lyrics: Array.isArray(payload.lyrics) ? payload.lyrics : [],
    textoPlano: payload.textoPlano || null,
    transcription: Array.isArray(payload.transcription) ? payload.transcription : [],
    metadata: payload.metadata || {},
    isSincronizada: !!payload.isSincronizada,
    isReadyKaraoke: !!payload.isReadyKaraoke,
    tapModeStyle: payload.tapModeStyle || null,
    date: payload.date || new Date().toISOString()
  };
  const { data, error } = await db.from("library").insert([row]).select();
  if (error) throw new Error(error.message);
  invalidateLibraryCache();
  return data?.[0] || null;
}

/**
 * Comprueba si otro registro de la biblioteca usa el mismo audio (mismo
 * file_path o file_url). Los karaokes creados en Estudio reutilizan el binario
 * de su pista, así que borrar uno NO debe borrar el audio del otro.
 */
export async function tieneAudioCompartidoEnBiblioteca(id, item) {
  if (!db) await initSupabase();
  const r2Key = item?.file_path;
  const fileUrl = item?.file_url;

  if (r2Key && r2Key !== "null") {
    const { data, error } = await db
      .from('library')
      .select('id')
      .eq('file_path', r2Key)
      .neq('id', id)
      .limit(1);
    if (error) throw new Error(`No se pudo comprobar si el audio está compartido: ${error.message}`);
    if (data && data.length) return true;
  }

  if (fileUrl) {
    const { data, error } = await db
      .from('library')
      .select('id')
      .eq('file_url', fileUrl)
      .neq('id', id)
      .limit(1);
    if (error) throw new Error(`No se pudo comprobar si el audio está compartido: ${error.message}`);
    if (data && data.length) return true;
  }

  return false;
}

export async function deleteLibraryItemsFromSupabase(id) {
  if (!db) await initSupabase();
  try {
    const item = await getLibraryItemsByIdFromSupabase(id);
    const r2Key = item?.file_path;

    // Textos planos (sin binario): solo se borra el registro.
    if (!r2Key || r2Key === "null") {
      const { error: textErr } = await db.from('library').delete().eq('id', id);
      if (textErr) throw new Error(textErr.message);
      invalidateLibraryCache();
      console.log(`Registro con ID ${id} eliminado de Supabase (texto, sin R2).`);
      return;
    }

    // 1. Si otra fila usa el mismo audio (karaoke ↔ pista), conservar el
    // binario y borrar solo este registro. Si la comprobación falla, abortar
    // para no dejar a la otra fila sin audio.
    const compartido = await tieneAudioCompartidoEnBiblioteca(id, item);
    if (compartido) {
      const { error } = await db.from('library').delete().eq('id', id);
      if (error) throw new Error(error.message + " (el audio compartido se conservó)");
      invalidateLibraryCache();
      console.log(`Registro con ID ${id} eliminado. Audio compartido conservado en R2: ${r2Key}`);
      return;
    }

    // 2. Sin otras referencias: borrar PRIMERO el binario en R2. Si falla, se
    // conserva el registro para reintentar y no queda un binario huérfano.
    if (typeof window === 'undefined' || !window.CloudflareStorage) {
      throw new Error("Sin acceso a R2: no se borra el registro para no dejar huérfano.");
    }
    {
      const ok = await window.CloudflareStorage.deleteFileFromCloudflare(r2Key);
      if (!ok) {
        // Log claro en español con el file_path afectado para detectar posibles
        // archivos huérfanos en R2.
        console.warn(`⚠️ Falló el borrado del binario en Cloudflare R2 (file_path: ${r2Key}). El registro se conserva para reintentar.`);
        throw new Error("No se pudo eliminar el binario de R2; el registro se conserva para reintentar.");
      }
      console.log(`Archivo binario eliminado de Cloudflare R2: ${r2Key}`);
    }

    // 3. Luego el registro en Supabase.
    const { error } = await db.from('library').delete().eq('id', id);
    if (error) throw new Error(error.message + " (el binario de R2 ya fue eliminado)");
    invalidateLibraryCache();
    console.log(`Registro con ID ${id} eliminado de Supabase.`);

  } catch (error) {
    console.error("Error al eliminar el registro:", error.message);
    throw error;
  }
}

function filtrarItemsPorTipo(items, type) {
  if (type === "texto" || type === "letra" || type === "letras") {
    return (items || []).filter((item) =>
      item && (item.type === "texto" || item.type === "letra" || item.type === "texto_plano")
    );
  }
  return (items || []).filter((item) => item && item.type === type);
}

/**
 * Ítems de un tipo en forma de LISTA (sin lyrics/transcription/textoPlano).
 * Para el detalle completo usar getLibraryItemsByIdFromSupabase(id).
 */
export async function getLibraryItemsByTypeFromSupabase(type) {
  if (!db) await initSupabase();

  // Si la tabla completa o la lista ligera ya están en memoria, filtrar aquí
  // evita otra consulta a Supabase al cambiar de pestaña. El cache se invalida
  // tras cualquier mutación. Se devuelve siempre forma de LISTA (sin letras ni
  // transcripciones), aunque el cache completo esté cargado.
  const fuente = libraryCache ? proyectarListaBiblioteca(libraryCache) : libraryListCache;
  if (fuente) {
    const desdeCache = filtrarItemsPorTipo(fuente, type);
    console.log(`Buscando '${type}': se encontraron ${desdeCache.length} coincidencias (cache).`);
    return desdeCache;
  }

  try {
    // ✅ PERMISOS FLEXIBLES: Si el frontend pide "texto", buscamos tanto "texto" como "letra" en Supabase.
    // Los selectores solo necesitan columnas de lista, no letras ni transcripciones.
    let query = db.from('library').select(LIBRARY_LIST_COLUMNS);
    
    if (type === "texto" || type === "letra" || type === "letras") {
      query = query.or(`type.eq.texto,type.eq.letra,type.eq.texto_plano`);
    } else {
      query = query.eq('type', type);
    }

    const { data, error } = await query;
    if (error) throw new Error(`Error de Supabase: ${error.message}`);
    
    console.log(`Buscando '${type}': se encontraron ${data.length} coincidencias.`);
    return data;
  } catch (error) {
    console.error(error.message);
    throw error;
  }
}

export async function getLibraryItemsByIdFromSupabase(id) {
  if (!db) await initSupabase();

  // Si el cache COMPLETO ya está en memoria, el detalle también está ahí.
  // Si el ID no aparece (registro nuevo o cache invalidado), se consulta.
  // El cache ligero no se usa aquí: el detalle necesita letras/transcripciones.
  if (id && libraryCache) {
    const cacheado = libraryCache.find((item) => item && String(item.id) === String(id));
    if (cacheado) return cacheado;
  }

  try {
    // maybeSingle (no single): si el ID ya fue borrado de la tabla, single()
    // lanzaba "Cannot coerce the result to a single JSON object" y rompía la
    // carga (p.ej. un karaoke que apuntaba a un track eliminado). maybeSingle
    // devuelve null y el llamador decide.
    const { data, error } = await db.from('library').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      console.warn(`getLibraryItemsByIdFromSupabase: no existe ningún elemento con el ID ${id} (¿fue eliminado?).`);
      return null;
    }
    return data;
  } catch (error) {
    console.error(error.message);
    throw error;
  }
}

export async function saveLibraryItemToSupabase({ name, type, blob, transcription = [], metadata = {} }) {
  if (!db) await initSupabase(); 
  // FIX #25: guard explícito — si el script de Cloudflare Storage no cargó
  // (bloqueador, CDN caído), window.CloudflareStorage es undefined y el
  // TypeError llegaba crudo al usuario. Aquí lo interceptamos con mensaje claro.
  if (typeof window === 'undefined' || !window.CloudflareStorage) {
    console.error("CloudflareStorage no está disponible (script no cargado o bloqueado).");
    return { ok: false, error: "El servicio de almacenamiento en la nube (Cloudflare R2) no está disponible. Recarga la página o revisa la conexión." };
  }

  const mimeType = blob.type || "application/octet-stream";
  
  // 1. Obtener extensión correcta basada en el MIME Type
  const extension = mimeType.includes("wav") ? "wav" 
    : mimeType.includes("mpeg") || mimeType.includes("mp3") ? "mp3" 
    : mimeType.includes("webm") ? "webm" 
    : mimeType.includes("ogg") ? "ogg" 
    : mimeType.includes("mp4") || mimeType.includes("m4a") ? "m4a" 
    : "bin"; 

  // 2. Quitar la extensión original si el nombre ya la incluye (ej: "pista.mp3" -> "pista")
  let baseName = name;
  if (name.toLowerCase().endsWith(`.${extension}`)) {
    baseName = name.substring(0, name.length - (extension.length + 1));
  } else if (name.match(/\.[a-zA-Z0-9]{3,4}$/)) {
    // Por si trae otra extensión diferente (ej: .mpeg o .txt), se la removemos también
    baseName = name.substring(0, name.lastIndexOf('.'));
  }

  // 3. Limpiar solo el cuerpo del nombre de forma segura
  let cleanName = baseName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_]/g, "_") // Reemplazar caracteres inválidos por underscore
    .replace(/_+/g, "_"); 

  // 4. Unir el nombre limpio con la extensión final una sola vez
  const fileName = `${cleanName}.${extension}`;
  console.log(`Generando archivo seguro: ${fileName}`);

  const { filePath, fileUrl } = await window.CloudflareStorage.uploadFileToCloudflare(blob, fileName, mimeType, type); 

  // Si el insert falla tras subir a R2, compensar borrando el binario para
  // no dejar huerfanos (mismo patron que saveLibraryItemToCloudflare).
  try {
  const { data, error } = await db
    .from("library")
    .insert([
      {
        name: baseName, // Guardamos el nombre limpio sin extensión en la BD
        type,
        file_path: filePath,
        file_url: fileUrl,
        transcription,
        metadata,
        date: new Date().toISOString()
      }
    ])
    .select(); 

  if (error) throw error;
  invalidateLibraryCache();
  return data?.[0]; // Retornar el registro insertado con su ID
  } catch (insertErr) {
    try {
      await window.CloudflareStorage.deleteFileFromCloudflare(filePath);
      console.log("Binario huerfano compensado en R2 tras fallo de insert.");
    } catch (_) {}
    throw insertErr;
  }
}

// FIX #10: contrato explícito { ok, item, error }. Antes retornaba undefined
// en fallo y el llamador (mezcla karaoke) mostraba "✅ Guardado" igual, con el
// botón clavado en deshabilitado. También se valida `result.ok` para no
// declarar éxito cuando `saveLibraryItemToSupabase()` devolvió { ok:false }.
export async function saveToLibrary(blob, options = {}) {
  if (!blob) {
    console.error("No hay audio para guardar");
    return { ok: false, error: "No hay audio para guardar" };
  } 

  try {
        const result = await saveLibraryItemToSupabase({
      name: options.name || "Archivo",
        type: options.type === "audio" || !options.type ? "pista" : options.type,
      blob: blob,
      transcription: options.transcription || [],
      metadata: { textoPlano: options.textoPlano || null }
    }); 

    if (!result || result.ok === false) {
      const mensaje = result?.error || "No se pudo guardar el archivo en la biblioteca.";
      console.error("No se pudo guardar en biblioteca:", mensaje);
      toast("No se pudo guardar en la nube: " + mensaje, "error");
      return { ok: false, error: mensaje };
    }

    console.log("Guardado en biblioteca correctamente (Supabase + Cloudflare R2)");

    const filtroActual = options.type || 'todos';
    await renderLibrary(filtroActual);
    return { ok: true, item: result };

  } catch (error) {
    console.error("Error detallado:", error);
    toast("No se pudo guardar en la nube: " + error.message, "error");
    return { ok: false, error };
  }
} 

// ============================================
// 🎨 RENDERIZADO Dinámico de la Interfaz
// ============================================ 

export async function renderLibrary(filter = "todos") {
  const container = $("libraryList");
  if (!container) return;
  libraryCurrentFilter = filter;
  const turno = ++libraryRenderSeq;

  // 1. Manejo visual de botones de carpeta activos (los botones usan
  // data-filter + addEventListener, no onclick: comparar el dataset).
  document.querySelectorAll(".folder-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.filter === filter);
  });

  // Si ya hay cache (completo o ligero), no borrar la lista actual: se
  // reemplaza cuando llega el resultado, evitando parpadeos al teclear.
  if (!libraryCache && !libraryListCache) container.innerHTML = "Archivos de la biblioteca";

  try {
    const library = await getLibraryListItemsFromSupabase();
    // Si arrancó otro render mientras esperábamos la red, este ya es viejo:
    // se descarta para no duplicar la lista.
    if (turno !== libraryRenderSeq) return;
    // Limpiar aquí (no antes del fetch) para que un render viejo que termine
    // tarde no agregue sus tarjetas sobre las del render nuevo.
    container.innerHTML = "";
    // ✅ CORRECCIÓN DE FILTRO: Mapeamos los filtros visuales con los datos reales
    const filteredItems = library.filter(item => {
      if (filter === "todos") return true;
  
      // Si el usuario da clic en la carpeta "KARAOKE", mostramos cualquier archivo 
      // que tenga la bandera 'isSincronizada' en verdadero o cuyo tipo sea 'karaoke'
      if (filter === "karaoke") {
        return item.isSincronizada === true || item.type === "karaoke";
      }
  
      if (filter === "letras" || filter === "letra") {
        return item.type === "texto" || item.type === "letra" || item.type === "texto_plano" || item.type === "ultrastar_txt";
      }
  
      if (filter === "voz" || filter === "voces") {
        return item.type === "voz";
      }

      // Filtro por defecto para carpetas exactas (pistas, etc.)
      return item.type === filter;
    });

    // 🔍 Buscador por nombre (insensible a mayúsculas y tildes).
    const consulta = normalizarBusqueda(librarySearchText).trim();
    const searchedItems = consulta
      ? filteredItems.filter(item => normalizarBusqueda(item.name).includes(consulta))
      : filteredItems;

    // ✅ CONTADOR: Refleja el número de archivos según la carpeta activa
    const countEl = document.getElementById("libraryCount");
    if (countEl) countEl.textContent = String(searchedItems.length);

    if (searchedItems.length === 0) {
      container.innerHTML = consulta
        ? `<p style="color: var(--text-muted);">Sin resultados para "${escapeHTML(librarySearchText.trim())}".</p>`
        : "<p style=\"color: var(--text-muted);\">No hay archivos en esta carpeta.</p>";
    }
    
    searchedItems.forEach(item => {
      const div = document.createElement("div");
      div.className = "library-item"; // Conserva tus estilos neón oscuros
  
      // 1. Selección visual del icono según el tipo de archivo
      let iconoVisual = "🎵";
      if (item.type === "letra" || item.type === "texto" || item.type === "texto_plano" || item.type === "ultrastar_txt") {
        iconoVisual = "📝";
      } else if (item.type === "pista") {
        iconoVisual = "🎸";
      } else if (item.type === "voz") {
        iconoVisual = "🎤";
      } else if (item.type === "grabacion" || item.type === "grabaciones") {
        iconoVisual = "🎙️";
      } else if (item.type === "karaoke" || item.isSincronizada) {
        iconoVisual = "🎧";
      }

      // 2. ✅ COMPROBACIÓN CRÍTICA: Si el archivo ya está sincronizado por Taps, 
      // preparamos el botón rosa de exportación al monitor de canto
      let botonCantarHTML = "";
        if (item.isSincronizada || item.type === "karaoke" || filter === "karaoke") {
          botonCantarHTML = `
          <button class="send-to-monitor-btn" data-id="${item.id}">Cantar</button>
        `;
      }

      // 3. Inyectamos la estructura combinando los botones
      const tieneAudio = item.file_url || item.audioBlob || item.file_path;
      const esGrabacion = item.type === "grabacion" || item.type === "grabaciones";
      const isPlaying = libraryPlayingItemId === item.id && !libraryAudioPlayer?.paused;
      const controlesAudioHTML = tieneAudio
        ? `
          <button class="play-library-btn" data-id="${item.id}" title="Reproducir">▶</button>
          <button class="pause-library-btn" data-id="${item.id}" title="Pausar" ${isPlaying ? "" : "disabled"}>⏸</button>
          <button class="stop-library-btn" data-id="${item.id}" title="Detener" ${isPlaying ? "" : "disabled"}>⏹</button>
          ${esGrabacion ? `<button class="download-library-btn" data-id="${item.id}" title="Descargar">⬇</button>` : ""}
        `
        : "";

      div.innerHTML = `
        <div class="item-info">
          <span class="item-icon">${iconoVisual}</span>
          <span class="item-name">${escapeHTML(item.name)}</span>
        </div>
        <div class="item-actions">
          ${botonCantarHTML}
          ${controlesAudioHTML}
          <button class="delete-library-btn" data-id="${item.id}" title="Eliminar">🗑</button>
        </div>
      `;

      // 4. ✅ CAPTURAR EL CLIC DEL BOTÓN ROSA DE EXPORTACIÓN
      if (item.isSincronizada || item.type === "karaoke" || filter === "karaoke") {
        const btnCantar = div.querySelector(".send-to-monitor-btn");
        if (btnCantar) {
          btnCantar.addEventListener("click", async (e) => {
            e.stopPropagation(); // Evita interferencias con otros clics de la tarjeta
            console.log(`[Biblioteca] Exportando al Monitor Karaoke: ${item.name}`);
        
            try {
              // LLAMAMOS AL PROCESO DE REDIRECCIÓN AUTOMÁTICA
              await enviarAlMonitorKaraoke(item);
            } catch (err) {
              console.error("Error al exportar:", err);
            }
          });
        }
      }

      // ✅ NUEVO: Botón Reproducir para ítems con audio (grabaciones, pistas, voces, etc.)
      if (tieneAudio) {
        const btnPlay = div.querySelector(".play-library-btn");
        if (btnPlay) {
          btnPlay.addEventListener("click", (e) => {
            e.stopPropagation();
            console.log(`[Biblioteca] Reproduciendo: ${item.name}`);
            playLibraryItem(item);
          });
        }

        const btnPause = div.querySelector(".pause-library-btn");
        if (btnPause) {
          btnPause.addEventListener("click", (e) => {
            e.stopPropagation();
            console.log(`[Biblioteca] Pausando: ${item.name}`);
            pauseLibraryAudio();
          });
        }

        const btnStop = div.querySelector(".stop-library-btn");
        if (btnStop) {
          btnStop.addEventListener("click", (e) => {
            e.stopPropagation();
            console.log(`[Biblioteca] Deteniendo: ${item.name}`);
            stopLibraryAudio();
          });
        }

        const btnDownload = div.querySelector(".download-library-btn");
        if (btnDownload) {
          btnDownload.addEventListener("click", (e) => {
            e.stopPropagation();
            console.log(`[Biblioteca] Descargando: ${item.name}`);
            downloadLibraryItem(item);
          });
        }
      }

      container.appendChild(div);
    });

    // Volver a enlazar los eventos de eliminación a los nuevos botones creados
    asignarEventosBiblioteca(filter);
    
  } catch (err) {
    console.error("Error al renderizar biblioteca:", err);
    if (turno !== libraryRenderSeq) return;
    container.innerHTML = "Error al cargar los elementos de la biblioteca.";
  }
}

export function asignarEventosBiblioteca(filter) {
  document.querySelectorAll(".delete-library-btn").forEach((btn) => {
    btn.removeEventListener("click", btn._handler);
    btn._handler = async () => {
      const ok = await confirmDialog(
        "¿Seguro que quieres eliminar este archivo?\n\nSi ningún otro elemento usa el mismo audio, también se borrará de R2.",
        { okText: "Eliminar", cancelText: "Cancelar", danger: true }
      );
      if (ok) {
        const id = btn.dataset.id;
        await deleteLibraryItem(id, filter);
      }
    };
    btn.addEventListener("click", btn._handler);
  });
}

export async function deleteLibraryItem(id, currentFilter = 'todos') {
  try {
    await deleteLibraryItemsFromSupabase(id);
    await renderLibrary(currentFilter);
    console.log(`Archivo ${id} eliminado correctamente.`);
  } catch (error) {
    console.error("Error al eliminar:", error);
    toast("No se pudo eliminar el archivo: " + (error?.message || "inténtalo de nuevo."), "error");
  }
}

/**
 * Reproduce el audio de un ítem de la biblioteca (grabación, pista, voz, etc.).
 * Usa file_url o file_path; si es un blob, crea una URL de objeto.
 * Solo se reproduce uno a la vez: si hay otro sonando, se detiene primero.
 */
export async function playLibraryItem(item) {
  const audioUrl = item.file_url || item.file_path;
  if (!audioUrl) {
    toast("Este archivo no tiene audio para reproducir.", "warn");
    return;
  }

  let audio = null;

  try {
    // Si hay otro audio sonando, lo detenemos antes de iniciar este.
    if (libraryAudioPlayer) {
      const anterior = libraryAudioPlayer;
      anterior._ignoreNextError = true;
      unregisterAudio(anterior);
      anterior.pause();
      anterior.src = "";
      libraryAudioPlayer = null;
      libraryPlayingItemId = null;
    }

    audio = new Audio(audioUrl);
    registerAudio(audio);
    libraryAudioPlayer = audio;
    libraryPlayingItemId = item.id;

    audio.addEventListener("ended", () => {
      unregisterAudio(audio);
      if (libraryAudioPlayer === audio) {
        libraryAudioPlayer = null;
        libraryPlayingItemId = null;
      }
      // Solo al terminar por sí solo refrescamos para deshabilitar pausa/stop.
      refreshAudioButtons();
    });

    audio.addEventListener("error", (err) => {
      // El navegador dispara un error falso al vaciar el src para detener.
      // La marca vive en ESTE elemento, no en un flag global compartido.
      if (audio._ignoreNextError) {
        audio._ignoreNextError = false;
        unregisterAudio(audio);
        return;
      }
      console.error("Error de reproducción:", err);
      unregisterAudio(audio);
      if (libraryAudioPlayer === audio) {
        libraryAudioPlayer = null;
        libraryPlayingItemId = null;
      }
      toast("Error al reproducir el audio.", "error");
      refreshAudioButtons();
    });

    await audio.play();
    console.log(`[Biblioteca] Reproduciendo: ${item.name} (${audioUrl})`);
    refreshAudioButtons();
  } catch (err) {
    // Si play() se rechaza (autoplay, archivo ilegible), no dejar el Audio
    // registrado ni el estado de reproducción "fantasma".
    if (audio) {
      // Marcar antes de vaciar el src: el error falso de la limpieza no debe
      // sumar un segundo toast al error real que ya se muestra abajo.
      audio._ignoreNextError = true;
      unregisterAudio(audio);
      try { audio.pause(); } catch (e) {}
      try { audio.src = ""; } catch (e) {}
      if (libraryAudioPlayer === audio) {
        libraryAudioPlayer = null;
        libraryPlayingItemId = null;
      }
      refreshAudioButtons();
    }
    console.error("Error reproduciendo audio:", err);
    toast("No se pudo reproducir el audio: " + (err?.message || "inténtalo de nuevo."), "error");
  }
}

/**
 * Pausa el audio actualmente en reproducción en Biblioteca.
 */
export function pauseLibraryAudio(options = {}) {
  const silent = typeof options === "boolean" ? options : options?.silent === true;
  if (!libraryAudioPlayer) {
    if (!silent) toast("No hay audio reproduciéndose.", "info");
    return;
  }
  libraryAudioPlayer.pause();
  console.log("[Biblioteca] Audio pausado.");
  refreshAudioButtons();
}

/**
 * Detiene el audio actualmente en reproducción en Biblioteca.
 */
export function stopLibraryAudio(options = {}) {
  const silent = typeof options === "boolean" ? options : options?.silent === true;
  const audio = libraryAudioPlayer;
  if (!audio) {
    if (!silent) toast("No hay audio reproduciéndose.", "info");
    return;
  }
  audio._ignoreNextError = true;
  unregisterAudio(audio);
  audio.pause();
  audio.src = "";
  libraryAudioPlayer = null;
  libraryPlayingItemId = null;
  console.log("[Biblioteca] Audio detenido.");
  refreshAudioButtons();
}

/**
 * Descarga el audio de un ítem de la biblioteca (solo grabaciones).
 * Crea un enlace temporal y simula un clic para iniciar la descarga del navegador.
 */
export function downloadLibraryItem(item) {
  const audioUrl = item.file_url || item.file_path || (typeof item.audioBlob === "string" ? item.audioBlob : null);
  if (!audioUrl) {
    toast("Este archivo no tiene audio para descargar.", "warn");
    return;
  }
  try {
    const a = document.createElement("a");
    a.href = audioUrl;
    a.download = item.name || "audio";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    console.log(`[Biblioteca] Descargando: ${item.name}`);
  } catch (err) {
    console.error("Error descargando audio:", err);
    toast("No se pudo descargar el archivo: " + (err?.message || "inténtalo de nuevo."), "error");
  }
}

export async function saveManualFileToLibrary() {
  const fileInput = $("libraryFileInput");
  const typeSelect = $("libraryFileType");
  const files = fileInput?.files;
  const rawType = typeSelect?.value || "pista";
  // Unificar: el tipo legacy "audio" se guarda como "pista" para que el filtro lo encuentre.
  const type = rawType === "audio" ? "pista" : rawType;

  if (!files || files.length === 0) {
    toast(type === "texto" || type === "texto_plano" || type === "ultrastar_txt" ? "Selecciona un .txt" : "Selecciona al menos un archivo", "warn");
    return;
  }

  // ✅ CORRECCIÓN 1: Homologar los tipos de texto para que coincidan con la validación
  const validation = validateFilesForUpload(files, type);
  if (!validation.valid) {
    toast("⚠️ " + validation.error, "warn");
    return;
  }

  // Pre-cargar estudio.js para exponer segmentarTextoPlano en window (sin dependencia circular)
  try {
    if (typeof window.segmentarTextoPlano !== "function") {
      await import("./estudio.js");
    }
  } catch (e) {
    console.warn("No se pudo pre-cargar estudio.js:", e);
  }

  if (!window.CloudflareStorage?.getCloudflareConfig) {
    showStatus("Cloudflare R2 no está disponible. El script de almacenamiento no cargó; recarga la página o revisa la conexión.", "error");
    return;
  }

  const r2Config = window.CloudflareStorage.getCloudflareConfig();
  if (!r2Config) {
    showStatus("Cloudflare R2 no está configurado en el servidor. Contacta al administrador.", "error");
    return;
  }

  const uploadProgressContainer = $("uploadProgressContainer");
  const uploadFilesList = $("uploadFilesList");
  const saveBtn = $("saveLibraryFileBtn");
  const clearBtn = $("clearUploadBtn");

  if (uploadProgressContainer) uploadProgressContainer.style.display = "block";
  const textoBotonOriginal = saveBtn ? saveBtn.textContent : "";
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "⏳ Subiendo... no cierres la página";
  }
  if (clearBtn) clearBtn.style.display = "inline-block";
  showStatus("⏳ Enviando archivos a la nube, puede tardar con archivos grandes...", "info");

  // Cronómetro visible: demuestra que sigue trabajando aunque la red vaya lenta.
  const inicioSubida = Date.now();
  const temporizador = setInterval(() => {
    const s = Math.round((Date.now() - inicioSubida) / 1000);
    const text = document.getElementById("uploadProgressText");
    if (text && text.dataset.subiendo === "1") {
      text.textContent = `${text.dataset.base || "Subiendo..."} (${s}s)`;
    }
  }, 1000);

  try {
    let uploadedCount = 0;
    const totalFiles = files.length;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const tamMB = (file.size / 1024 / 1024).toFixed(1);
      const base = `⏳ Subiendo ${i + 1}/${totalFiles}: ${file.name} (${tamMB} MB)`;
      // ✅ CORRECCIÓN 2: Pasar el índice 'i' para evitar conflictos de ID duplicados
      updateUploadProgress(uploadedCount, totalFiles, base);
      const text = document.getElementById("uploadProgressText");
      if (text) {
        text.dataset.subiendo = "1";
        text.dataset.base = base;
      }
      setBarraIndeterminada(true);
      addFileToUploadList(uploadFilesList, file.name, "pending", i);
      updateFileStatus(file.name, "uploading", "", i);

      try {
        const isTextType = ["texto", "texto_plano", "letra", "ultrastar_txt"].includes(type);
        let saveResult = null;
        if (isTextType) {
          const text = await file.text();
          console.log(`Guardando archivo de texto: ${file.name}`);
          saveResult = await window.CloudflareStorage.saveLibraryItemToCloudflare({
            name: file.name,
            type,
            blob: file,
            textoPlano: text,
            transcription: [],
            metadata: {}
          });
        } else {
          console.log(`Subiendo audio: ${file.name} (${(file.size / 1024 / 1024).toFixed(2)} MB)`);
          saveResult = await window.CloudflareStorage.saveLibraryItemToCloudflare({
            name: file.name,
            type,
            blob: file,
            transcription: [],
            metadata: {}
          });
        }

        // La subida manual inserta directo en Supabase (cloudflare-storage.js),
        // sin pasar por las funciones de mutación de este módulo: invalidar
        // para que autoLoadSelectedInEstudio y el render final vean el ítem.
        invalidateLibraryCache();
        updateFileStatus(file.name, "success", "", i);
        uploadedCount++;
        setBarraIndeterminada(false);
        const textOk = document.getElementById("uploadProgressText");
        if (textOk) textOk.dataset.subiendo = "0";
        updateUploadProgress(uploadedCount, totalFiles, `✅ ${uploadedCount}/${totalFiles} enviados`);

        // 🔄 AUTO-CARGA EN ESTUDIO: refrescar y cargar el ítem recién guardado
        try {
          const estudio = await import("./estudio.js");
          if (typeof estudio.autoLoadSelectedInEstudio === "function") {
            await estudio.autoLoadSelectedInEstudio(type, saveResult?.id);
          }
        } catch (autoErr) {
          console.warn("No se pudo auto-cargar en Estudio:", autoErr);
        }

        await new Promise(r => setTimeout(r, 200));
      } catch (err) {
        console.error(`Error subiendo ${file.name}:`, err);
        updateFileStatus(file.name, "error", err.message, i);
        setBarraIndeterminada(false);
        const textErr = document.getElementById("uploadProgressText");
        if (textErr) textErr.dataset.subiendo = "0";
        updateUploadProgress(uploadedCount, totalFiles, `⚠️ Falló ${file.name}, sigo con el siguiente...`);
      }
    }

    setBarraIndeterminada(false);
    const textFin = document.getElementById("uploadProgressText");
    if (textFin) textFin.dataset.subiendo = "0";
    updateUploadProgress(uploadedCount, totalFiles, "✅ Completado");
    await renderLibrary("todos");

    if (uploadedCount > 0) {
      showStatus(`✅ ${uploadedCount}/${totalFiles} archivo(s) guardado(s) correctamente`, "success");
    }
    if (uploadedCount < totalFiles) {
      showStatus(`⚠️ ${totalFiles - uploadedCount} archivo(s) fallaron`, "warning");
    }
  } catch (error) {
    console.error("Error general:", error);
    showStatus("❌ Error: " + error.message, "error");
  } finally {
    clearInterval(temporizador);
    setBarraIndeterminada(false);
    const textReset = document.getElementById("uploadProgressText");
    if (textReset) textReset.dataset.subiendo = "0";
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = textoBotonOriginal || "Guardar en la nube";
    }
    if (clearBtn) clearBtn.style.display = "none";
    if (fileInput) fileInput.value = "";
    setTimeout(() => {
      if (uploadProgressContainer) uploadProgressContainer.style.display = "none";
      if (uploadFilesList) uploadFilesList.innerHTML = "";
    }, 4000);
  }
}
  
function validateFilesForUpload(files, type) {
  const isTextType = ["texto", "texto_plano", "letra", "ultrastar_txt"].includes(type);
  const audioTypes = ["audio/mpeg", "audio/wav", "audio/ogg", "audio/webm", "audio/mp4", "audio/m4a", "audio/mp3", "audio/x-wav"];
  const textTypes = ["text/plain"];
  // Tope alineado con el Worker (cloudflare-worker.js rechaza con 413 a
  // partir de 100 MB): validar aquí para no hacer esperar la subida.
  const maxSize = 100 * 1024 * 1024; // 100 MB

  for (const file of files) {
    // 1. Validar tamaño máximo
    if (file.size > maxSize) {
      return {
        valid: false,
        error: `${file.name}: excede 100 MB (límite de subida)`
      };
    }

    // 2. Validar archivos de texto
    if (isTextType) {
      const isValidText = textTypes.includes(file.type) || file.name.toLowerCase().endsWith(".txt");
      if (!isValidText) {
        return {
          valid: false,
          error: `${file.name}: debe ser .txt`
        };
      }
    }

    // 3. Validar archivos de audio
    if (!isTextType) {
      const hasValidMime = audioTypes.includes(file.type);
      const hasValidExtension = file.name.match(/\.(mp3|wav|ogg|webm|m4a|mp4)$/i);

      if (!hasValidMime && !hasValidExtension) {
        return {
          valid: false,
          error: `${file.name}: formato de audio no soportado`
        };
      }
    }
  }

  return { valid: true };
}


// ============================================
// DRAG & DROP HANDLERS PARA UPLOAD DE BIBLIOTECA
// ============================================ 

function handleFileSelection(e) {
  const files = e.target.files;
  if (!files || files.length === 0) return;

  const uploadOptions = $("uploadOptions");
  const typeSelect = $("libraryFileType");
  const uploadProgressContainer = $("uploadProgressContainer");
  const uploadFilesList = $("uploadFilesList");
  const clearBtn = $("clearUploadBtn");
  const chosenText = $("libraryFileChosenText");

  if (chosenText) {
    chosenText.textContent = files.length === 1
      ? files[0].name
      : `${files.length} archivos seleccionados`;
  }

  if (uploadOptions) {
    uploadOptions.style.display = "block";
  }

  if (typeSelect && !typeSelect.value) {
    typeSelect.value = "pista";
  }

  if (uploadProgressContainer) uploadProgressContainer.style.display = "block";
  if (clearBtn) clearBtn.style.display = "inline-block";

  if (uploadFilesList) {
    uploadFilesList.innerHTML = "";

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const div = document.createElement("div");
      div.className = "upload-file-item";
      div.id = `file-${i}-${file.name.replace(/[^a-zA-Z0-9]/g, "-")}`;
      div.innerHTML = `
        <span class="file-name"> ${escapeHTML(file.name)} (${(file.size / 1024 / 1024).toFixed(2)} MB)</span>
        <span class="file-status status-pending"> Listo para subir</span>
      `;
      uploadFilesList.appendChild(div);
    }
  }

  const bar = document.getElementById("uploadProgressBar");
  const text = document.getElementById("uploadProgressText");
  if (bar) bar.style.width = "0%";
  if (text) text.textContent = `0/${files.length} archivos seleccionados`;
}

// ============================================
// 📊 COMPONENTES DE SEGUIMIENTO DE PROGRESO
// ============================================ 

export function addFileToUploadList(container, fileName, status, index = 0) {
  // Nota: Esta función ya no duplica elementos porque handleFileSelection limpia el contenedor al inicio
  if (!container) return;
  
  // Si por alguna razón el elemento no existe en la vista previa previa, lo añade de respaldo
  const existingEl = document.getElementById(`file-${index}-${fileName.replace(/[^a-zA-Z0-9]/g, "-")}`);
  if (!existingEl) {
    const div = document.createElement("div");
    div.className = "upload-file-item";
    div.id = `file-${index}-${fileName.replace(/[^a-zA-Z0-9]/g, "-")}`;
    div.innerHTML = `
      <span class="file-name">${escapeHTML(fileName)}</span>
      <span class="file-status status-${status}">Pendiente</span>
    `;
    container.appendChild(div);
  }
}

export function updateFileStatus(fileName, status, errorMsg = "", index = 0) {
  const el = document.getElementById(`file-${index}-${fileName.replace(/[^a-zA-Z0-9]/g, "-")}`);
  if (el) {
    const statusEl = el.querySelector(".file-status");
    if (statusEl) {
      statusEl.className = "file-status status-" + status;
      if (status === "success") statusEl.textContent = "✅ Listo";
      else if (status === "error") statusEl.textContent = "⚠️" + errorMsg;
      else if (status === "uploading") statusEl.textContent = "⏳ Subiendo...";
      else statusEl.textContent = "Pendiente";
    }
  }
}

// Marca la barra como indeterminada (animada) mientras fetch sube sin % por byte.
export function setBarraIndeterminada(activa) {
  const bar = document.getElementById("uploadProgressBar");
  if (bar) bar.classList.toggle("indeterminada", !!activa);
}

export function updateUploadProgress(uploaded, total, message) {
  const bar = document.getElementById("uploadProgressBar");
  const text = document.getElementById("uploadProgressText");
  if (bar && text) {
    const percent = total > 0 ? Math.round((uploaded / total) * 100) : 0;
    bar.style.width = percent + "%";
    text.textContent = message || (`${uploaded}/${total}`);
  }
}

export function showStatus(message, type) {
  const el = document.getElementById("uploadStatus");
  if (el) {
    el.textContent = message;
    el.className = "upload-status " + type;
    el.style.display = "block";
  }

  // ✅ Auto-ocultar la confirmación de éxito tras unos segundos
  clearTimeout(window.__uploadStatusTimer);
  if (type === "success") {
    window.__uploadStatusTimer = setTimeout(() => {
      if (el) {
        el.textContent = "";
        el.className = "upload-status";
        el.style.display = "none";
      }
    }, 4000);
  }
}

export async function enviarAlMonitorKaraoke(karaokeItem) {
  if (!karaokeItem) return;

  try {
    if (!karaokeItem.file_url) {
      toast("Este karaoke no tiene audio.", "warn");
      return;
    }
    // Flujo central de carga (no réplica manual): resuelve letra, tiempos
    // (re-timing en loadedmetadata), selector y dataset en un solo lugar.
    const { loadKaraokeSong } = await import("./karaoke.js?v=18");
    await loadKaraokeSong(karaokeItem.id);
    // Marcar como ya cargado: entrar al tab recargaría el mismo tema por red.
    const track = document.getElementById("karaokeTrack");
    if (track) track.dataset.loadedId = String(karaokeItem.id);
    const select = document.getElementById("karaokeTrackSelect");
    if (select) select.value = String(karaokeItem.id);

    // window.showTab evita importar ../script.js pelado (duplicaría el
    // módulo y sus listeners de DOMContentLoaded).
    if (typeof window.showTab === "function") window.showTab("karaoke");
  } catch (error) {
    console.error("Error al transferir datos al monitor:", error);
  }
}
export function clearUploadSelection() {
  const fileInput = document.getElementById("libraryFileInput");
  const uploadProgressContainer = document.getElementById("uploadProgressContainer");
  const uploadFilesList = document.getElementById("uploadFilesList");
  const saveBtn = document.getElementById("saveLibraryFileBtn");
  const clearBtn = document.getElementById("clearUploadBtn");
  const uploadProgressBar = document.getElementById("uploadProgressBar");
  const uploadProgressText = document.getElementById("uploadProgressText");
  const statusEl = document.getElementById("uploadStatus");
  const uploadOptions = document.getElementById("uploadOptions");
  const typeSelect = document.getElementById("libraryFileType");
  const chosenText = document.getElementById("libraryFileChosenText");

  if (fileInput) fileInput.value = "";
  if (uploadProgressContainer) uploadProgressContainer.style.display = "none";
  if (uploadFilesList) uploadFilesList.innerHTML = "";
  if (saveBtn) saveBtn.disabled = false;
  if (clearBtn) clearBtn.style.display = "none";
  if (uploadProgressBar) uploadProgressBar.style.width = "0%";
  if (uploadProgressText) uploadProgressText.textContent = "";
  if (uploadOptions) uploadOptions.style.display = "none";
  if (typeSelect) typeSelect.value = "pista";
  if (chosenText) chosenText.textContent = "Ningún archivo seleccionado";

  if (statusEl) {
    statusEl.style.display = "none";
    statusEl.className = "upload-status";
    statusEl.textContent = "";
  }

  console.log("🧼 Interfaz de carga reiniciada de forma segura.");
}

/**
 * Parsea un archivo sync.txt (formato UltraStar) a segmentos de letra con tiempos.
 * 
 * Formato esperado:
 *   # comentarios (se ignoran)
 *   P1 / P2 / DUO  → cambia la parte cantante actual
 *   : start dur pitch palabra  → palabra (tiempos en décimas de segundo)
 *   - tiempoFin                → separador de línea/renglón
 *   E                          → fin de archivo
 * 
 * Devuelve { segmentos, textoPlano } donde segmentos es un array compatible
 * con el campo `lyrics` de la tabla library (cada segmento tiene start, end,
 * text, parte, renglon y words[] con start/end/midi/parte).
 */
/**
 * Parsea un archivo sync.txt (formato UltraStar) a segmentos de letra con tiempos.
 * 
 * Formato esperado:
 *   # comentarios (se ignoran)
 *   P1 / P2 / DUO  → cambia la parte cantante actual
 *   : start dur pitch palabra  → palabra (tiempos en décimas de segundo)
 *   - tiempoFin                → separador de línea/renglón
 *   E                          → fin de archivo
 * 
 * Devuelve { segmentos, textoPlano, gapOffsetMs } donde segmentos es un array compatible
 * con el campo `lyrics` de la tabla library (cada segmento tiene start, end,
 * text, parte, renglon y words[] con start/end/midi/parte).
 * 
 * @param {string} texto - Contenido del archivo sync.txt
 * @param {Object} options - Opciones de parseo
 * @param {boolean} options.aplicarGap - Si true (default), aplica el #GAP del UltraStar.
 *   Para catálogo karaoke usar false (audios sin intro instrumental).
 */
/**
 * Parsea un archivo sync.txt (formato UltraStar) a segmentos de letra con tiempos.
 * 
 * Formato esperado:
 *   # comentarios (se ignoran)
 *   P1 / P2 / DUO  → cambia la parte cantante actual
 *   : start dur pitch palabra  → palabra (tiempos en décimas de segundo)
 *   - tiempoFin                → separador de línea/renglón
 *   E                          → fin de archivo
 * 
 * Devuelve { segmentos, textoPlano, gapOffsetMs } donde segmentos es un array compatible
 * con el campo `lyrics` de la tabla library (cada segmento tiene start, end,
 * text, parte, renglon y words[] con start/end/midi/parte).
 * 
 * @param {string} texto - Contenido del archivo sync.txt
 * @param {Object} options - Opciones de parseo
 * @param {boolean} options.aplicarGap - Si true (default), aplica el #GAP del UltraStar.
 *   Para catálogo karaoke usar false (audios sin intro instrumental).
 */
function parsearSyncTxt(texto, { aplicarGap = true } = {}) {
  const lineas = texto.split(/\r\n|\r|\n/);
  const segmentos = [];
  let palabrasLinea = [];
  let parteActual = "DUO";
  let renglon = 0;
  let textoLinea = "";
  let gapOffsetMs = 0;
  let gapOffsetS = 0;

  function aplicarGapFn(tiempoS) {
    return aplicarGap ? tiempoS + gapOffsetS : tiempoS;
  }

  function finalizarLinea() {
    if (palabrasLinea.length > 0) {
      renglon++;
      const primero = palabrasLinea[0];
      const ultimo = palabrasLinea[palabrasLinea.length - 1];
      segmentos.push({
        parte: parteActual,
        start: aplicarGapFn(primero.start),
        end: aplicarGapFn(ultimo.end),
        text: textoLinea.trim(),
        renglon: renglon,
        words: palabrasLinea.map((w, i) => ({
          ...w,
          start: aplicarGapFn(w.start),
          end: aplicarGapFn(w.end),
          id: renglon * 1000 + i,
          renglon: renglon
        }))
      });
    }
    palabrasLinea = [];
    textoLinea = "";
  }

  for (const lineaRaw of lineas) {
    const linea = lineaRaw.trim();
    if (!linea) continue;
    if (linea.startsWith("#")) {
      const gapMatch = linea.match(/^#GAP:\s*(\d+)/i);
      if (gapMatch) {
        gapOffsetMs = Number(gapMatch[1]) || 0;
        gapOffsetS = gapOffsetMs / 1000;
        console.log(`🎵 GAP detectado: ${gapOffsetMs} ms = ${gapOffsetS.toFixed(2)} s (aplicarGap=${aplicarGap})`);
      }
      continue;
    }
    if (linea === "E") {
      finalizarLinea();
      break;
    }
    if (linea === "P1" || linea === "P2" || linea === "DUO") {
      finalizarLinea();
      parteActual = linea;
      continue;
    }
    if (linea.startsWith("-")) {
      finalizarLinea();
      continue;
    }
    if (linea.startsWith(":")) {
      const partes = linea.slice(1).trim().split(/\s+/);
      const startDec = Number(partes[0]) || 0;
      const durDec = Number(partes[1]) || 0;
      const pitch = Number(partes[2]) || 0;
      const textoPalabra = partes.slice(3).join(" ").trim();
      const start = startDec / 10;
      const end = (startDec + durDec) / 10;
      const midi = Number.isFinite(pitch) ? Math.round(pitch + 60) : null;
      palabrasLinea.push({
        word: textoPalabra,
        start: start,
        end: end,
        midi: midi,
        parte: parteActual
      });
      textoLinea += textoPalabra + " ";
    }
  }
  finalizarLinea();

  const textoPlano = segmentos.map((s) => s.text).join("\n");
  return { segmentos, textoPlano, gapOffsetMs };
}

/**
 * Importa las canciones del catálogo integrado en karaoke-catalog/
 * en la biblioteca de Supabase + Cloudflare R2.
 * 
 * Lee catalog.json y los archivos de audio (.mp3, .wav, .ogg, .webm, .m4a) de cada canción,
 * los sube a Cloudflare R2 y crea registros en la tabla `library` de Supabase.
 * También lee el sync.txt de cada canción (formato UltraStar), lo sube a R2 y guarda la letra
 * sincronizada (lyrics + textoPlano) en Supabase.
 * Después, las canciones aparecen en la pestaña Biblioteca y pueden seleccionarse
 * en la vista Karaoke.
 * 
 * @returns {Promise<Array>} Array de resultados {success, id, error, title, skip} por cada canción
 */
export async function importCatalog() {
  return new Promise(async (resolve) => {
    try {
      // Configuración desde index.html (window VITE_*)
      const r2BaseUrl = window.VITE_CLOUDFLARE_R2_BASE_URL;
      const supabaseUrl = window.VITE_SUPABASE_URL;
      const supabaseAnonKey = window.VITE_SUPABASE_ANON_KEY;

      if (!r2BaseUrl || !supabaseUrl || !supabaseAnonKey) {
        toast("Configuración de Cloudflare R2 o Supabase no encontrada en index.html", "error");
        resolve([]);
        return;
      }

      // Leer catálogo local
      let catalog;
      try {
        const resp = await fetch("karaoke-catalog/catalog.json");
        catalog = await resp.json();
      } catch (e) {
        toast("No se pudo leer catalog.json", "error");
        console.error("Error reading catalog.json:", e);
        resolve([]);
        return;
      }

      // Helper: obtener Supabase client
      function getSupabase() {
        if (typeof window.getSupabaseClient === "function") {
          return window.getSupabaseClient();
        }
        if (typeof window.supabase !== "undefined" && window.supabase) {
          return window.supabase;
        }
        return null;
      }

      const supa = getSupabase();
      if (!supa) {
        toast("No se pudo inicializar Supabase client", "error");
        resolve([]);
        return;
      }

      // Mapear tipo de archivo en Supabase
      function mapType(songType) {
        if (songType === "karaoke" || songType === "pista") return "karaoke";
        return "karaoke";
      }

      const songs = catalog.songs || [];

      // Obtener canciones ya existentes en la biblioteca para evitar duplicados
      let existingSongs = [];
      try {
        const { data: existing } = await supa
          .from("library")
          .select('id, name, file_path, file_url, metadata, type');
        if (existing && existing.length) {
          existingSongs = existing;
          console.log(`📚 Ya hay ${existing.length} canciones en la biblioteca, se evitarán duplicados`);
        }
      } catch (e) {
        console.warn("No se pudieron verificar canciones existentes:", e);
      }

      // Función para verificar si canción ya existe (por file_path o file_url)
      function cancionYaExiste(songId, filePath, fileUrl) {
        const porPath = existingSongs.find(s => s.file_path === filePath);
        if (porPath) {
          console.log(`   ⚠️ "${songId}" ya existe (por file_path: ${filePath})`);
          return true;
        }
        const porUrl = existingSongs.find(s => s.file_url === fileUrl);
        if (porUrl) {
          console.log(`   ⚠️ "${songId}" ya existe (por file_url)`);
          return true;
        }
        const porId = existingSongs.find(s => s.metadata && s.metadata.id === songId);
        if (porId) {
          console.log(`   ⚠️ "${songId}" ya existe (por metadata.id)`);
          return true;
        }
        return false;
      }

      // === NUEVA INTERFASE: Preview y selección de catálogo ===
      function mostrarPreviewSeleccion() {
        const modalAnterior = document.getElementById("import-catalog-preview-modal");
        if (modalAnterior) modalAnterior.remove();

        const modal = document.createElement("div");
        modal.id = "import-catalog-preview-modal";
        modal.style.position = "fixed";
        modal.style.top = "0";
        modal.style.left = "0";
        modal.style.width = "100%";
        modal.style.height = "100%";
        modal.style.background = "rgba(0,0,0,0.85)";
        modal.style.zIndex = "9999";
        modal.style.display = "flex";
        modal.style.flexDirection = "column";
        modal.style.color = "#fff";
        modal.style.fontFamily = "sans-serif";

        const header = document.createElement("div");
        header.style.padding = "1rem 1.5rem";
        header.style.borderBottom = "1px solid #555";
        header.style.display = "flex";
        header.style.justifyContent = "space-between";
        header.style.alignItems = "center";
        header.innerHTML = `
          <div>
            <h2 style="margin:0; font-size:1.2rem;">Importar catálogo de canciones</h2>
            <span style="font-size:0.8rem; color:#aaa;">Seleccione qué canciones importar</span>
          </div>
          <button id="close-preview-modal" style="background:none; border:none; color:#fff; font-size:1.5rem; cursor:pointer;">×</button>
        `;
        modal.appendChild(header);

        const body = document.createElement("div");
        body.style.flex = "1";
        body.style.overflowY = "auto";
        body.style.padding = "1rem 1.5rem";
        body.style.maxHeight = "calc(100vh - 150px)";

        const songItemsHtml = songs.map((s, i) => {
          const r2Key = `audio_${s.folder}/audio.mp3`;
          const fileUrlPreview = `${window.VITE_CLOUDFLARE_R2_BASE_URL}/${r2Key}`;
          const yaExiste = cancionYaExiste(s.id, r2Key, fileUrlPreview);
          const audioUrl = `karaoke-catalog/${s.folder}/audio.mp3`;
          return `
            <div class="catalog-song-item" style="margin-bottom:1rem; padding:0.75rem; border:1px solid #444; border-radius:4px; background:#222;">
              <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.5rem;">
                <span style="font-weight:bold; font-size:0.9rem;">${s.title}</span>
                <span style="font-size:0.7rem; color:#888;">${s.artist}</span>
              </div>
              <div style="font-size:0.75rem; color:#aaa; margin-bottom:0.5rem;">
                ${yaExiste ? '⚠️ Ya existe en la biblioteca (se omite al importar)' : '▶ Click para preview'}
              </div>
              <audio class="catalog-song-preview" data-index="${i}" style="width:100%; margin:0.5rem 0;">
                <source src="${audioUrl}" type="audio/mpeg">
              </audio>
              <label style="display:flex; align-items:center; font-size:0.8rem; color:#ccc;">
                <input type="checkbox" class="song-select-checkbox" data-index="${i}" ${yaExiste ? 'disabled' : ''} style="margin-right:0.5rem; cursor:${yaExiste ? 'not-allowed' : 'pointer'};">
                Seleccionar
              </label>
            </div>
          `;
        }).join("");

        body.innerHTML = `
          <div style="flex:1; min-width:0;">
            ${songItemsHtml}
            <div style="margin-top:1rem; padding-top:1rem; border-top:1px solid #444;">
              <div style="font-size:0.8rem; color:#aaa;">
                ${songs.length} canción(es) en el catálogo
              </div>
              <div style="font-size:0.75rem; color:#888; margin-top:0.25rem;">
                ${existingSongs.length > 0 ? `• ${existingSongs.length} ya en biblioteca` : ''}
              </div>
            </div>
          </div>
        `;
        modal.appendChild(body);

        const footer = document.createElement("div");
        footer.style.padding = "1rem 1.5rem";
        footer.style.borderTop = "1px solid #555";
        footer.style.display = "flex";
        footer.style.justifyContent = "flex-end";
        footer.style.gap = "0.5rem";
        footer.innerHTML = `
          <button id="cancel-import-btn" style="flex:1; padding:0.5rem 1rem; background:#555; border:none; color:#fff; border-radius:4px; cursor:pointer;">Cancelar</button>
          <div style="display:flex; align-items:center; gap:0.5rem;">
            <span id="import-count-badge" style="font-size:0.75rem; color:#888; min-width:110px; text-align:right;">0 seleccionadas</span>
            <button id="confirm-import-btn" style="padding:0.5rem 1rem; background:#00d4b1; border:none; color:#000; font-weight:bold; border-radius:4px; cursor:pointer;">Importar</button>
          </div>
        `;
        modal.appendChild(footer);

        const cerrarYCancelar = () => {
          modal.remove();
          window.removeEventListener("keydown", onKeyDown);
          resolve([]);
        };

        const onKeyDown = (e) => {
          if (e.key === "Escape") cerrarYCancelar();
        };
        window.addEventListener("keydown", onKeyDown);

        const closeBtn = modal.querySelector("#close-preview-modal");
        closeBtn.addEventListener("click", cerrarYCancelar);

        const cancelBtn = modal.querySelector("#cancel-import-btn");
        cancelBtn.addEventListener("click", cerrarYCancelar);

        const confirmBtn = modal.querySelector("#confirm-import-btn");
        confirmBtn.addEventListener("click", async () => {
          const selectedIndices = Array.from(document.querySelectorAll('.song-select-checkbox:checked'))
            .map(cb => parseInt(cb.dataset.index));
          const selectedSongs = songs.filter((_s, i) => selectedIndices.includes(i));

          if (selectedSongs.length === 0) {
            toast("Ninguna canción seleccionada para importar", "warn");
            cerrarYCancelar();
            return;
          }

          modal.remove();
          window.removeEventListener("keydown", onKeyDown);
          const results = await importarCancionesSeleccionadas(selectedSongs);
          resolve(results);
        });

        modal.addEventListener("click", (e) => {
          if (e.target.classList.contains("catalog-song-preview")) {
            e.target.play().catch(() => {});
          }
          if (e.target === modal) cerrarYCancelar();
        });

        document.body.appendChild(modal);

        const countBadge = modal.querySelector("#import-count-badge");
        const updateCount = () => {
          const checked = modal.querySelectorAll('.song-select-checkbox:checked').length;
          countBadge.textContent = checked === 1 ? "1 seleccionada" : `${checked} seleccionadas`;
          const confirmBtn = modal.querySelector("#confirm-import-btn");
          if (confirmBtn) {
            confirmBtn.disabled = checked === 0;
            confirmBtn.style.opacity = checked === 0 ? "0.5" : "1";
            confirmBtn.style.cursor = checked === 0 ? "not-allowed" : "pointer";
          }
        };
        modal.addEventListener("change", (e) => {
          if (e.target.classList.contains("song-select-checkbox")) updateCount();
        });
        updateCount();
      }

      // === NUEVA FUNCIÓN: Importar solo canciones seleccionadas ===
      async function importarCancionesSeleccionadas(selectedSongs) {
        console.log("🎯 Importando canciones seleccionadas:", selectedSongs.length);

        const results = [];
        const songs = selectedSongs;

        const progressPanel = document.createElement("div");
        progressPanel.id = "import-progress-panel";
        progressPanel.style.position = "fixed";
        progressPanel.style.bottom = "10px";
        progressPanel.style.right = "10px";
        progressPanel.style.width = "340px";
        progressPanel.style.maxHeight = "240px";
        progressPanel.style.background = "rgba(20,20,20,0.95)";
        progressPanel.style.border = "1px solid #444";
        progressPanel.style.borderRadius = "8px";
        progressPanel.style.padding = "10px";
        progressPanel.style.color = "#fff";
        progressPanel.style.fontFamily = "sans-serif";
        progressPanel.style.fontSize = "0.85rem";
        progressPanel.style.zIndex = "10000";
        progressPanel.style.overflowY = "auto";
        progressPanel.style.display = "none";
        progressPanel.innerHTML = `
          <div style="font-weight:bold; margin-bottom:6px; border-bottom:1px solid #444; padding-bottom:6px;">
            Importando canciones…
          </div>
          <div id="import-progress-list"></div>
        `;
        document.body.appendChild(progressPanel);
        const progressList = progressPanel.querySelector("#import-progress-list");

        const progressRows = [];
        songs.forEach((s, idx) => {
          const row = document.createElement("div");
          row.style.display = "flex";
          row.style.alignItems = "center";
          row.style.gap = "6px";
          row.style.padding = "4px 0";
          row.style.borderBottom = "1px solid #333";
          row.innerHTML = `
            <span style="width:20px; color:#888;">⏳</span>
            <span style="flex:1; font-size:0.8rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHTML(s.title || s.id)}</span>
            <span style="font-size:0.7rem; color:#888;">pendiente</span>
          `;
          progressList.appendChild(row);
          progressRows.push(row);
        });

        const setProgreso = (idx, estado, mensaje) => {
          const row = progressRows[idx];
          if (!row) return;
          const icon = estado === "ok" ? "✅" : estado === "error" ? "❌" : "⏳";
          const color = estado === "ok" ? "#22c55e" : estado === "error" ? "#ef4444" : "#888";
          const textoEstado = estado === "ok" ? "listo" : estado === "error" ? "error" : "procesando…";
          row.children[0].textContent = icon;
          row.children[0].style.color = color;
          row.children[2].textContent = textoEstado;
          row.children[2].style.color = color;
          if (mensaje && estado !== "procesando") {
            row.children[1].title = mensaje;
          }
          progressPanel.style.display = "block";
        };

        for (let i = 0; i < songs.length; i++) {
          const song = songs[i];
          const folder = song.folder;
          setProgreso(i, "procesando", song.title || song.id);
          if (!folder) {
            results.push({ success: false, error: `Canción sin folder: ${song.id}`, title: song.title });
            setProgreso(i, "error", "Sin folder");
            continue;
          }

  let gapOffsetMs = 0;
  let gapOffsetS = 0;

  function aplicarGap(tiempoS) {
    return aplicarGap ? tiempoS + gapOffsetS : tiempoS;
  }

          // PRIMER CHECK: Verificar que el archivo de audio existe (detectar extensión real)
          const audioExtensions = ['mp3', 'wav', 'ogg', 'webm', 'm4a'];
          let audioResp = null;
          let audioFile = null;
          let mimeType = 'audio/mpeg';

          for (const ext of audioExtensions) {
            const testUrl = `karaoke-catalog/${folder}/audio.${ext}`;
            console.log(`
📁 Verificando archivo de audio: ${testUrl}`);
            audioResp = await fetch(testUrl);
            if (audioResp.ok) {
              audioFile = `audio.${ext}`;
              mimeType = ext === 'wav' ? 'audio/wav'
                          : ext === 'ogg' ? 'audio/ogg'
                          : ext === 'webm' ? 'audio/webm'
                          : ext === 'm4a' ? 'audio/mp4'
                          : 'audio/mpeg';
              console.log(`✅ Archivo de audio encontrado: ${audioFile} (${mimeType})`);
              break;
            }
          }

          if (!audioResp?.ok) {
            const tried = audioExtensions.map(e => `audio.${e}`).join(', ');
            console.error(`❌ Archivo de audio NO encontrado en: ${tried}`);
            results.push({ success: false, error: `Archivo de audio no encontrado en ${folder} (probado: ${tried})`, title: song.title });
            setProgreso(i, "error", "Audio no encontrado");
            continue;
          }

          const safeName = song.id.replace(/[^a-zA-Z0-9]/g, "_");
          const fileExt = audioFile.split('.').pop();
          const fileName = `${safeName}.${fileExt}`;
          const r2Key = `audio_${folder}/${audioFile}`;
          const audioBuffer = await audioResp.arrayBuffer();

          // Leer info.json para enriquecer metadata del registro
          let infoMeta = {};
          try {
            const infoResp = await fetch(`karaoke-catalog/${folder}/info.json`);
            if (infoResp.ok) {
              infoMeta = await infoResp.json();
              console.log(`📄 ${song.title}: info.json leído (${Object.keys(infoMeta).length} campos)`);
            }
          } catch (infoErr) {
            console.warn(`⚠️ ${song.title}: no se pudo leer info.json:`, infoErr);
          }

          // Validar tamaño antes de subir (límite del worker de Cloudflare: 100 MB)
          const MAX_BYTES = 100 * 1024 * 1024;
          if (audioBuffer.byteLength > MAX_BYTES) {
            const mb = Math.round(audioBuffer.byteLength / 1024 / 1024);
            results.push({ success: false, error: `Archivo demasiado grande (${mb} MB, límite 100 MB)`, title: song.title });
            setProgreso(i, "error", `Demasiado grande (${mb} MB)`);
            continue;
          }

          // 1. Subir a Cloudflare R2 usando el worker API
          try {
            const uploadUrl = `${r2BaseUrl}/api/upload?fileName=${encodeURIComponent(r2Key)}&mimeType=${encodeURIComponent(mimeType)}`;
            const fetchResp = await fetch(uploadUrl, {
              method: "POST",
              body: audioBuffer
            });

            if (!fetchResp.ok) {
              const errTxt = await fetchResp.text();
              results.push({ success: false, error: `R2 upload failed for ${song.title}: ${errTxt}` });
              console.error(`R2 upload error for ${song.title}:`, errTxt);
              console.error(`   Upload URL: ${uploadUrl}`);
              console.error(`   Audio fetch status: ${fetchResp.status}`);
              setProgreso(i, "error", "Error subiendo a R2");
              continue;
            }

            const uploadData = await fetchResp.json();
            if (!uploadData || !uploadData.fileUrl) {
              results.push({ success: false, error: `R2 upload no retornó fileUrl para ${song.title}` });
              console.error(`❌ R2 upload sin fileUrl para ${song.title}`);
              setProgreso(i, "error", "Sin fileUrl de R2");
              continue;
            }

            const fileUrl = uploadData.fileUrl;
            console.log(`✅ ${song.title} subido a R2: ${fileUrl}`);

            // Leer y subir sync.txt (letra sincronizada)
            let syncFileUrl = null;
            let syncFilePath = null;
            let lyricsSegments = [];
            let textoPlano = "";
            try {
              const syncResp = await fetch(`karaoke-catalog/${folder}/sync.txt`);
              if (syncResp.ok) {
                const syncTexto = await syncResp.text();
                const syncKey = `sync_${folder}/sync.txt`;
                const syncUploadResp = await fetch(
                  `${r2BaseUrl}/api/upload?fileName=${encodeURIComponent(syncKey)}&mimeType=${encodeURIComponent("text/plain")}`,
                  {
                    method: "POST",
                    body: new TextEncoder().encode(syncTexto).buffer
                  }
                );
                if (syncUploadResp.ok) {
                  const syncData = await syncUploadResp.json();
                  if (syncData && syncData.fileUrl) {
                    syncFileUrl = syncData.fileUrl;
                    syncFilePath = syncKey;
                    console.log(`✅ ${song.title} sync subido a R2: ${syncFileUrl}`);
                  }
                } else {
                  const errTxt = await syncUploadResp.text().catch(() => "Sin respuesta");
                  console.warn(`⚠️ ${song.title}: error subiendo sync.txt a R2: ${errTxt}`);
                }
                // Parsear sincronización (incluye GAP offset de la intro)
                const parseado = parsearSyncTxt(syncTexto, { aplicarGap: false });
                lyricsSegments = parseado.segmentos;
                textoPlano = parseado.textoPlano;
                // FIX: Catálogo usa audios karaoke SIN intro instrumental,
                // por eso NO se aplica el GAP del UltraStar (evita silencio inicial).
                gapOffsetMs = 0; // parseado.gapOffsetMs || 0;
                console.log(`📝 ${song.title}: ${lyricsSegments.length} renglón(es) parseado(s) del sync.txt (GAP ignorado para catálogo)`);
              } else {
                console.warn(`⚠️ ${song.title}: no se encontró sync.txt (estado ${syncResp.status})`);
              }
            } catch (syncErr) {
              console.warn(`⚠️ ${song.title}: error leyendo sync.txt:`, syncErr);
            }

            // 2. Verificar si ya existe antes de insertar
            if (cancionYaExiste(song.id, r2Key, fileUrl)) {
              console.log(`   ⏭️ ${song.title} ya estaba en la biblioteca, se omite inserción`);
              results.push({ success: true, id: null, title: song.title, skip: true });
              setProgreso(i, "ok", "Ya existía");
              continue;
            }

            // 3. Insertar registro en Supabase library
            try {
              let baseName = `${song.title} - ${song.artist}`;
              if (baseName.toLowerCase().endsWith(".mp3")) {
                baseName = baseName.substring(0, baseName.length - 4);
              }

              const { data, error } = await supa.from("library").insert({
                name: baseName,
                type: "karaoke",
                file_url: fileUrl,
                file_path: r2Key,
                isSincronizada: true,
                tapModeStyle: "linea",
                lyrics: lyricsSegments,
                textoPlano: textoPlano,
                metadata: {
                  artist: song.artist,
                  id: song.id,
                  folder: folder,
                  syncFileUrl: syncFileUrl,
                  syncFilePath: syncFilePath,
                  gapOffsetMs: gapOffsetMs,
                  ...infoMeta
                },
                date: new Date().toISOString()
              }).select();

              if (error) throw error;

              const recordId = data?.[0]?.id;
              console.log(`✅ ${song.title} guardado en Supabase ID: ${recordId}`);

              results.push({ success: true, id: recordId, title: song.title });
              setProgreso(i, "ok", "Importada");

              existingSongs.push({
                id: recordId,
                name: baseName,
                file_path: r2Key,
                file_url: fileUrl,
                metadata: { id: song.id }
              });

              await new Promise(r => setTimeout(r, 200));

            } catch (supaErr) {
              console.error(`❌ Error guardando ${song.title} en Supabase:`, supaErr);
              if (window.CloudflareStorage && typeof window.CloudflareStorage.deleteFileFromCloudflare === "function") {
                try {
                  if (r2Key) {
                    await window.CloudflareStorage.deleteFileFromCloudflare(r2Key);
                    console.log(`🗑️ ${song.title}: audio huérfano borrado de R2 (${r2Key})`);
                  }
                  if (syncFilePath) {
                    await window.CloudflareStorage.deleteFileFromCloudflare(syncFilePath);
                    console.log(`🗑️ ${song.title}: sync huérfano borrado de R2 (${syncFilePath})`);
                  }
                } catch (delErr) {
                  console.warn(`⚠️ ${song.title}: no se pudo borrar el huérfano de R2:`, delErr);
                }
              }
              results.push({ success: false, error: supaErr.message || "Error desconocido", title: song.title });
              setProgreso(i, "error", supaErr.message || "Error de Supabase");
            }

          } catch (fetchErr) {
            console.error(`❌ Error subiendo ${song.title} a R2:`, fetchErr);
            results.push({ success: false, error: fetchErr.message || "Error desconocido", title: song.title });
            setProgreso(i, "error", "Error de subida");
          }
        }

        progressPanel.style.display = "none";

        // Después de importar, invalidar el caché real del módulo y re-renderizar
        try {
          invalidateLibraryCache();
          const { renderLibrary } = await import("./biblioteca.js?v=4");
          await renderLibrary("todos");
          console.log("✅ Biblioteca re-renderizada tras la importación.");
        } catch (renderErr) {
          console.error("Error re-renderizando biblioteca:", renderErr);
        }

        // Resumen final
        const successful = results.filter(r => r.success && !r.skip).length;
        const total = results.length;
        const skipped = results.filter(r => r.skip).length;
        console.log(`
📊 Importación completada: ${successful}/${total} canción(es) nuevas importadas`);
        if (skipped > 0) {
          console.log(`   ${skipped} canción(es) ya estaban en la biblioteca (duplicados omitidos)`);
        }
        console.log("Resultados detallados:");
        results.forEach(r => {
          if (r.skip) {
            console.log(`   ⏭️ ${r.title}: ya existía (omitida)`);
          } else if (r.success) {
            console.log(`   ✅ ${r.title}: éxito (ID: ${r.id})`);
          } else {
            console.log(`   ❌ ${r.title}: ${r.error}`);
          }
        });

        if (successful > 0) {
          toast(`${successful} canción(es) importada(s) correctamente`, "success");
        }
        if (skipped > 0) {
          toast(`${skipped} canción(es) ya estaban en la biblioteca`, "warn");
        }
        if (successful === 0 && skipped === 0 && total > 0) {
          toast("No se pudieron importar las canciones", "error");
        }

        return results;
      }

      // Mostrar preview de selección
      mostrarPreviewSeleccion();

    } finally {
      // Garantizar que la Promise se resuelve incluso si hay error inesperado
    }
  });
}