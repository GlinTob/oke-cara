import { $, toast, confirmDialog } from "./utils.js"; 

/** 
 * MÃ“DULO BIBLIOTECA â€” Gestor de Almacenamiento Remoto, SincronizaciÃ³n Supabase y Cargas R2
 */

let db = null;

// Buscador de biblioteca: texto actual y carpeta activa para re-render.
let librarySearchText = "";
let libraryCurrentFilter = "todos";
let librarySearchTimer = null;
// Turno de render: si dos renderLibrary se solapan (tecleo rÃ¡pido + red
// lenta), el viejo se descarta y no duplica la lista.
let libraryRenderSeq = 0;

// Columnas necesarias para pintar la Biblioteca y llenar los selectores.
// Deja fuera lyrics/transcription/textoPlano, que son el 98 % del peso y solo
// se necesitan al abrir o cantar un Ã­tem concreto.
const LIBRARY_LIST_FIELDS = [
  "id", "name", "type", "file_path", "file_url", "mimeType", "date",
  "metadata", "isSincronizada", "isReadyKaraoke", "tapModeStyle"
];
const LIBRARY_LIST_COLUMNS = LIBRARY_LIST_FIELDS.join(",");

// Cache completo (incluye letras y transcripciones). Solo lo usan las
// operaciones pesadas: reprocesar, backup, auditar y abrir un Ã­tem.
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
  // Invalida tambiÃ©n las peticiones en vuelo: si una respuesta vieja llega
  // despuÃ©s de una mutaciÃ³n, no debe volver a llenar el cache.
  libraryFetchSeq++;

  libraryListCache = null;
  libraryListPromise = null;
  libraryListFetchSeq++;
}

// Audio en reproducciÃ³n (solo uno a la vez en Biblioteca).
let libraryAudioPlayer = null;
let libraryPlayingItemId = null;
// Flag para ignorar el evento 'error' cuando detenemos intencionalmente el audio
// (cambiar src a "" dispara un error falso en el navegador).
let libraryStoppingIntencionalmente = false;

/**
 * Actualiza el estado disabled de los botones de audio (play/pausa/stop) en
 * el DOM, sin recargar toda la lista de la biblioteca. Solo toca los botones
 * de los Ã­tems con audio.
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

// Normaliza para buscar sin importar mayÃºsculas ni tildes.
function normalizarBusqueda(texto) {
  return String(texto ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// Escapa texto para interpolar en innerHTML (nombres de archivo vienen del
// usuario o de la nube y podrÃ­an inyectar HTML/JS).
export function escapeHTML(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
} 

export function initBiblioteca() {
  console.log("[biblioteca.js] Inicializado con Ã‰xito");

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
// â˜ï¸ INTERACCIONES DIRECTAS CON SUPABASE Y R2
// ============================================ 

export async function initSupabase() {
  if (typeof window.supabaseApp !== "undefined" || typeof window.getSupabaseClient === "function") {
    // FIX #5: el arranque de la app YA no espera al retry de Supabase, asÃ­ que
    // una acciÃ³n del usuario puede llegar antes de que el CDN (defer) cargue.
    // Esperamos hasta 4 s antes de reventar con el error de "CDN no cargado".
    for (let i = 0; i < 40 && typeof window.supabase === "undefined"; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    db = window.getSupabaseClient ? window.getSupabaseClient() : window.supabaseApp;
    console.log("Base de datos Supabase conectada en Biblioteca");
    return db;
  } else {
    console.error("Error: No se encontrÃ³ la configuraciÃ³n de Supabase.");
    throw new Error("Supabase configuration missing");
  }
} 

/**
 * Tabla COMPLETA (incluye lyrics, transcription y textoPlano). Reservada para
 * reprocesar, backups, auditorÃ­a y operaciones que necesitan el contenido.
 * Para listar o llenar selectores usar getLibraryListItemsFromSupabase().
 */
export async function getAllLibraryItemsFromSupabase() {
  if (!db) await initSupabase();

  // Cache caliente: el buscador y los cambios de carpeta ya no van a la red.
  if (libraryCache) return libraryCache;

  // Si ya hay una descarga en curso, todos los llamadores esperan la misma
  // promesa (evita duplicar la peticiÃ³n al teclear rÃ¡pido o cambiar filtros).
  if (libraryCachePromise) return libraryCachePromise;

  const fetchSeq = ++libraryFetchSeq;
  const fetchPromise = (async () => {
    try {
      // Sin tope: con mÃ¡s de 200 filas, el .range(0, 199) escondÃ­a los registros
      // viejos en Biblioteca (pero sÃ­ salÃ­an en Karaoke, que no pagina). Se pagina.
      const PAGE = 500;
      let desde = 0;
      let todos = [];
      for (;;) {
        const { data, error } = await db.from('library').select('*').order('date', { ascending: false }).range(desde, desde + PAGE - 1);
        if (error) throw new Error(`âŒ Error al leer la Biblioteca: ${error.message}`);
        todos = todos.concat(data || []);
        if (!data || data.length < PAGE) break;
        desde += PAGE;
      }
      // Solo la Ãºltima peticiÃ³n escribe el cache: una respuesta vieja que
      // llegue tarde tras invalidar no debe pisar datos mÃ¡s recientes.
      if (fetchSeq === libraryFetchSeq) {
        libraryCache = todos;
        console.log(`âœ… Se recuperaron ${todos.length} elementos desde Supabase.`);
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
  // audioBlob no viene de Supabase, pero puede existir en un Ã­tem ya cargado.
  if (item.audioBlob !== undefined) salida.audioBlob = item.audioBlob;
  return salida;
}

function proyectarListaBiblioteca(items) {
  return (items || []).map(proyectarItemListaBiblioteca);
}

/**
 * Lista ligera para pintar tarjetas y llenar selectores. No incluye lyrics,
 * transcription ni textoPlano: esos campos solo se piden al abrir un Ã­tem.
 * Si el cache completo ya estÃ¡ cargado, se proyecta desde ahÃ­ sin red.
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
        if (error) throw new Error(`âŒ Error al leer la Biblioteca: ${error.message}`);
        todos = todos.concat(data || []);
        if (!data || data.length < PAGE) break;
        desde += PAGE;
      }
      if (fetchSeq === libraryListFetchSeq) {
        libraryListCache = todos;
        console.log(`âœ… Se recuperaron ${todos.length} elementos (lista ligera) desde Supabase.`);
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
    if (!data || data.length === 0) throw new Error(`No se encontrÃ³ el Item con ID: ${id}`);

    invalidateLibraryCache();
    console.log("Registro actualizado con Ã‰xito en Supabase");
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
 * de su pista, asÃ­ que borrar uno NO debe borrar el audio del otro.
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
    if (error) throw new Error(`No se pudo comprobar si el audio estÃ¡ compartido: ${error.message}`);
    if (data && data.length) return true;
  }

  if (fileUrl) {
    const { data, error } = await db
      .from('library')
      .select('id')
      .eq('file_url', fileUrl)
      .neq('id', id)
      .limit(1);
    if (error) throw new Error(`No se pudo comprobar si el audio estÃ¡ compartido: ${error.message}`);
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

    // 1. Si otra fila usa el mismo audio (karaoke â†” pista), conservar el
    // binario y borrar solo este registro. Si la comprobaciÃ³n falla, abortar
    // para no dejar a la otra fila sin audio.
    const compartido = await tieneAudioCompartidoEnBiblioteca(id, item);
    if (compartido) {
      const { error } = await db.from('library').delete().eq('id', id);
      if (error) throw new Error(error.message + " (el audio compartido se conservÃ³)");
      invalidateLibraryCache();
      console.log(`Registro con ID ${id} eliminado. Audio compartido conservado en R2: ${r2Key}`);
      return;
    }

    // 2. Sin otras referencias: borrar PRIMERO el binario en R2. Si falla, se
    // conserva el registro para reintentar y no queda un binario huÃ©rfano.
    if (typeof window === 'undefined' || !window.CloudflareStorage) {
      throw new Error("Sin acceso a R2: no se borra el registro para no dejar huÃ©rfano.");
    }
    {
      const ok = await window.CloudflareStorage.deleteFileFromCloudflare(r2Key);
      if (!ok) throw new Error("No se pudo eliminar el binario de R2; el registro se conserva para reintentar.");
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
 * Ãtems de un tipo en forma de LISTA (sin lyrics/transcription/textoPlano).
 * Para el detalle completo usar getLibraryItemsByIdFromSupabase(id).
 */
export async function getLibraryItemsByTypeFromSupabase(type) {
  if (!db) await initSupabase();

  // Si la tabla completa o la lista ligera ya estÃ¡n en memoria, filtrar aquÃ­
  // evita otra consulta a Supabase al cambiar de pestaÃ±a. El cache se invalida
  // tras cualquier mutaciÃ³n. Se devuelve siempre forma de LISTA (sin letras ni
  // transcripciones), aunque el cache completo estÃ© cargado.
  const fuente = libraryCache ? proyectarListaBiblioteca(libraryCache) : libraryListCache;
  if (fuente) {
    const desdeCache = filtrarItemsPorTipo(fuente, type);
    console.log(`Buscando '${type}': se encontraron ${desdeCache.length} coincidencias (cache).`);
    return desdeCache;
  }

  try {
    // âœ… PERMISOS FLEXIBLES: Si el frontend pide "texto", buscamos tanto "texto" como "letra" en Supabase.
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

  // Si el cache COMPLETO ya estÃ¡ en memoria, el detalle tambiÃ©n estÃ¡ ahÃ­.
  // Si el ID no aparece (registro nuevo o cache invalidado), se consulta.
  // El cache ligero no se usa aquÃ­: el detalle necesita letras/transcripciones.
  if (id && libraryCache) {
    const cacheado = libraryCache.find((item) => item && String(item.id) === String(id));
    if (cacheado) return cacheado;
  }

  try {
    // maybeSingle (no single): si el ID ya fue borrado de la tabla, single()
    // lanzaba "Cannot coerce the result to a single JSON object" y rompÃ­a la
    // carga (p.ej. un karaoke que apuntaba a un track eliminado). maybeSingle
    // devuelve null y el llamador decide.
    const { data, error } = await db.from('library').select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) {
      console.warn(`getLibraryItemsByIdFromSupabase: no existe ningÃºn elemento con el ID ${id} (Â¿fue eliminado?).`);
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
  // FIX #25: guard explÃ­cito â€” si el script de Cloudflare Storage no cargÃ³
  // (bloqueador, CDN caÃ­do), window.CloudflareStorage es undefined y el
  // TypeError llegaba crudo al usuario. AquÃ­ lo interceptamos con mensaje claro.
  if (typeof window === 'undefined' || !window.CloudflareStorage) {
    console.error("CloudflareStorage no estÃ¡ disponible (script no cargado o bloqueado).");
    return { ok: false, error: "El servicio de almacenamiento en la nube (Cloudflare R2) no estÃ¡ disponible. Recarga la pÃ¡gina o revisa la conexiÃ³n." };
  }

  const mimeType = blob.type || "application/octet-stream";
  
  // 1. Obtener extensiÃ³n correcta basada en el MIME Type
  const extension = mimeType.includes("wav") ? "wav" 
    : mimeType.includes("mpeg") || mimeType.includes("mp3") ? "mp3" 
    : mimeType.includes("webm") ? "webm" 
    : mimeType.includes("ogg") ? "ogg" 
    : mimeType.includes("mp4") || mimeType.includes("m4a") ? "m4a" 
    : "bin"; 

  // 2. Quitar la extensiÃ³n original si el nombre ya la incluye (ej: "pista.mp3" -> "pista")
  let baseName = name;
  if (name.toLowerCase().endsWith(`.${extension}`)) {
    baseName = name.substring(0, name.length - (extension.length + 1));
  } else if (name.match(/\.[a-zA-Z0-9]{3,4}$/)) {
    // Por si trae otra extensiÃ³n diferente (ej: .mpeg o .txt), se la removemos tambiÃ©n
    baseName = name.substring(0, name.lastIndexOf('.'));
  }

  // 3. Limpiar solo el cuerpo del nombre de forma segura
  let cleanName = baseName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9_]/g, "_") // Reemplazar caracteres invÃ¡lidos por underscore
    .replace(/_+/g, "_"); 

  // 4. Unir el nombre limpio con la extensiÃ³n final una sola vez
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
        name: baseName, // Guardamos el nombre limpio sin extensiÃ³n en la BD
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

// FIX #10: contrato explÃ­cito { ok, item, error }. Antes retornaba undefined
// en fallo y el llamador (mezcla karaoke) mostraba "âœ… Guardado" igual, con el
// botÃ³n clavado en deshabilitado.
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
// ðŸŽ¨ RENDERIZADO DinÃ¡mico de la Interfaz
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
    // Si arrancÃ³ otro render mientras esperÃ¡bamos la red, este ya es viejo:
    // se descarta para no duplicar la lista.
    if (turno !== libraryRenderSeq) return;
    // Limpiar aquÃ­ (no antes del fetch) para que un render viejo que termine
    // tarde no agregue sus tarjetas sobre las del render nuevo.
    container.innerHTML = "";
    // âœ… CORRECCIÃ“N DE FILTRO: Mapeamos los filtros visuales con los datos reales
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

    // ðŸ” Buscador por nombre (insensible a mayÃºsculas y tildes).
    const consulta = normalizarBusqueda(librarySearchText).trim();
    const searchedItems = consulta
      ? filteredItems.filter(item => normalizarBusqueda(item.name).includes(consulta))
      : filteredItems;

    // âœ… CONTADOR: Refleja el nÃºmero de archivos segÃºn la carpeta activa
    const countEl = document.getElementById("libraryCount");
    if (countEl) countEl.textContent = String(searchedItems.length);

    if (searchedItems.length === 0) {
      container.innerHTML = consulta
        ? `<p style="color: var(--text-muted);">Sin resultados para "${escapeHTML(librarySearchText.trim())}".</p>`
        : "<p style=\"color: var(--text-muted);\">No hay archivos en esta carpeta.</p>";
    }
    
    searchedItems.forEach(item => {
      const div = document.createElement("div");
      div.className = "library-item"; // Conserva tus estilos neÃ³n oscuros
  
      // 1. SelecciÃ³n visual del icono segÃºn el tipo de archivo
      let iconoVisual = "ðŸŽµ";
      if (item.type === "letra" || item.type === "texto" || item.type === "texto_plano" || item.type === "ultrastar_txt") {
        iconoVisual = "ðŸ“";
      } else if (item.type === "pista") {
        iconoVisual = "ðŸŽ¸";
      } else if (item.type === "voz") {
        iconoVisual = "ðŸŽ¤";
      } else if (item.type === "grabacion" || item.type === "grabaciones") {
        iconoVisual = "ðŸŽ™ï¸";
      } else if (item.type === "karaoke" || item.isSincronizada) {
        iconoVisual = "ðŸŽ§";
      }

      // 2. âœ… COMPROBACIÃ“N CRÃTICA: Si el archivo ya estÃ¡ sincronizado por Taps, 
      // preparamos el botÃ³n rosa de exportaciÃ³n al monitor de canto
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
          <button class="play-library-btn" data-id="${item.id}" title="Reproducir">â–¶</button>
          <button class="pause-library-btn" data-id="${item.id}" title="Pausar" ${isPlaying ? "" : "disabled"}>â¸</button>
          <button class="stop-library-btn" data-id="${item.id}" title="Detener" ${isPlaying ? "" : "disabled"}>â¹</button>
          ${esGrabacion ? `<button class="download-library-btn" data-id="${item.id}" title="Descargar">â¬‡</button>` : ""}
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
          <button class="delete-library-btn" data-id="${item.id}" title="Eliminar">ðŸ—‘</button>
        </div>
      `;

      // 4. âœ… CAPTURAR EL CLIC DEL BOTÃ“N ROSA DE EXPORTACIÃ“N
      if (item.isSincronizada || item.type === "karaoke" || filter === "karaoke") {
        const btnCantar = div.querySelector(".send-to-monitor-btn");
        if (btnCantar) {
          btnCantar.addEventListener("click", async (e) => {
            e.stopPropagation(); // Evita interferencias con otros clics de la tarjeta
            console.log(`[Biblioteca] Exportando al Monitor Karaoke: ${item.name}`);
        
            try {
              // LLAMAMOS AL PROCESO DE REDIRECCIÃ“N AUTOMÃTICA
              await enviarAlMonitorKaraoke(item);
            } catch (err) {
              console.error("Error al exportar:", err);
            }
          });
        }
      }

      // âœ… NUEVO: BotÃ³n Reproducir para Ã­tems con audio (grabaciones, pistas, voces, etc.)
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

    // Volver a enlazar los eventos de eliminaciÃ³n a los nuevos botones creados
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
        "Â¿Seguro que quieres eliminar este archivo?\n\nSi ningÃºn otro elemento usa el mismo audio, tambiÃ©n se borrarÃ¡ de R2.",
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
    toast("No se pudo eliminar el archivo: " + (error?.message || "intÃ©ntalo de nuevo."), "error");
  }
}

/**
 * Reproduce el audio de un Ã­tem de la biblioteca (grabaciÃ³n, pista, voz, etc.).
 * Usa file_url o file_path; si es un blob, crea una URL de objeto.
 * Solo se reproduce uno a la vez: si hay otro sonando, se detiene primero.
 */
export async function playLibraryItem(item) {
  const audioUrl = item.file_url || item.file_path;
  if (!audioUrl) {
    toast("Este archivo no tiene audio para reproducir.", "warn");
    return;
  }
  try {
    // Si hay otro audio sonando, lo detenemos antes de iniciar este.
    if (libraryAudioPlayer) {
      libraryStoppingIntencionalmente = true;
      libraryAudioPlayer.pause();
      libraryAudioPlayer.src = "";
      libraryAudioPlayer = null;
      libraryPlayingItemId = null;
    }

    const audio = new Audio(audioUrl);
    libraryAudioPlayer = audio;
    libraryPlayingItemId = item.id;

    audio.addEventListener("ended", () => {
      libraryAudioPlayer = null;
      libraryPlayingItemId = null;
      // Solo al terminar por sÃ­ solo refrescamos para deshabilitar pausa/stop.
      refreshAudioButtons();
    });

    audio.addEventListener("error", (err) => {
      // Si estamos deteniendo intencionalmente, ignorar el error falso que
      // dispara el navegador al vaciar el src.
      if (libraryStoppingIntencionalmente) {
        libraryStoppingIntencionalmente = false;
        return;
      }
      console.error("Error de reproducciÃ³n:", err);
      libraryAudioPlayer = null;
      libraryPlayingItemId = null;
      toast("Error al reproducir el audio.", "error");
      refreshAudioButtons();
    });

    await audio.play();
    console.log(`[Biblioteca] Reproduciendo: ${item.name} (${audioUrl})`);
    refreshAudioButtons();
  } catch (err) {
    console.error("Error reproduciendo audio:", err);
    toast("No se pudo reproducir el audio: " + (err?.message || "intÃ©ntalo de nuevo."), "error");
  }
}

/**
 * Pausa el audio actualmente en reproducciÃ³n en Biblioteca.
 */
export function pauseLibraryAudio() {
  if (!libraryAudioPlayer) {
    toast("No hay audio reproduciÃ©ndose.", "info");
    return;
  }
  libraryAudioPlayer.pause();
  console.log("[Biblioteca] Audio pausado.");
  refreshAudioButtons();
}

/**
 * Detiene el audio actualmente en reproducciÃ³n en Biblioteca.
 */
export function stopLibraryAudio() {
  if (!libraryAudioPlayer) {
    toast("No hay audio reproduciÃ©ndose.", "info");
    return;
  }
  libraryStoppingIntencionalmente = true;
  libraryAudioPlayer.pause();
  libraryAudioPlayer.src = "";
  libraryAudioPlayer = null;
  libraryPlayingItemId = null;
  console.log("[Biblioteca] Audio detenido.");
  refreshAudioButtons();
}

/**
 * Descarga el audio de un Ã­tem de la biblioteca (solo grabaciones).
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
    toast("No se pudo descargar el archivo: " + (err?.message || "intÃ©ntalo de nuevo."), "error");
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

  // âœ… CORRECCIÃ“N 1: Homologar los tipos de texto para que coincidan con la validaciÃ³n
  const validation = validateFilesForUpload(files, type);
  if (!validation.valid) {
    toast("âš ï¸ " + validation.error, "warn");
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
    showStatus("Cloudflare R2 no estÃ¡ disponible. El script de almacenamiento no cargÃ³; recarga la pÃ¡gina o revisa la conexiÃ³n.", "error");
    return;
  }

  const r2Config = window.CloudflareStorage.getCloudflareConfig();
  if (!r2Config) {
    showStatus("Cloudflare R2 no estÃ¡ configurado en el servidor. Contacta al administrador.", "error");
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
    saveBtn.textContent = "â³ Subiendo... no cierres la pÃ¡gina";
  }
  if (clearBtn) clearBtn.style.display = "inline-block";
  showStatus("â³ Enviando archivos a la nube, puede tardar con archivos grandes...", "info");

  // CronÃ³metro visible: demuestra que sigue trabajando aunque la red vaya lenta.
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
      const base = `â³ Subiendo ${i + 1}/${totalFiles}: ${file.name} (${tamMB} MB)`;
      // âœ… CORRECCIÃ“N 2: Pasar el Ã­ndice 'i' para evitar conflictos de ID duplicados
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
        // sin pasar por las funciones de mutaciÃ³n de este mÃ³dulo: invalidar
        // para que autoLoadSelectedInEstudio y el render final vean el Ã­tem.
        invalidateLibraryCache();
        updateFileStatus(file.name, "success", "", i);
        uploadedCount++;
        setBarraIndeterminada(false);
        const textOk = document.getElementById("uploadProgressText");
        if (textOk) textOk.dataset.subiendo = "0";
        updateUploadProgress(uploadedCount, totalFiles, `âœ… ${uploadedCount}/${totalFiles} enviados`);

        // ðŸ”„ AUTO-CARGA EN ESTUDIO: refrescar y cargar el Ã­tem reciÃ©n guardado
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
        updateUploadProgress(uploadedCount, totalFiles, `âš ï¸ FallÃ³ ${file.name}, sigo con el siguiente...`);
      }
    }

    setBarraIndeterminada(false);
    const textFin = document.getElementById("uploadProgressText");
    if (textFin) textFin.dataset.subiendo = "0";
    updateUploadProgress(uploadedCount, totalFiles, "âœ… Completado");
    await renderLibrary("todos");

    if (uploadedCount > 0) {
      showStatus(`âœ… ${uploadedCount}/${totalFiles} archivo(s) guardado(s) correctamente`, "success");
    }
    if (uploadedCount < totalFiles) {
      showStatus(`âš ï¸ ${totalFiles - uploadedCount} archivo(s) fallaron`, "warning");
    }
  } catch (error) {
    console.error("Error general:", error);
    showStatus("âŒ Error: " + error.message, "error");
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
  // partir de 100 MB): validar aquÃ­ para no hacer esperar la subida.
  const maxSize = 100 * 1024 * 1024; // 100 MB

  for (const file of files) {
    // 1. Validar tamaÃ±o mÃ¡ximo
    if (file.size > maxSize) {
      return {
        valid: false,
        error: `${file.name}: excede 100 MB (lÃ­mite de subida)`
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
// ðŸ“Š COMPONENTES DE SEGUIMIENTO DE PROGRESO
// ============================================ 

export function addFileToUploadList(container, fileName, status, index = 0) {
  // Nota: Esta funciÃ³n ya no duplica elementos porque handleFileSelection limpia el contenedor al inicio
  if (!container) return;
  
  // Si por alguna razÃ³n el elemento no existe en la vista previa previa, lo aÃ±ade de respaldo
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
      if (status === "success") statusEl.textContent = "âœ… Listo";
      else if (status === "error") statusEl.textContent = "âš ï¸" + errorMsg;
      else if (status === "uploading") statusEl.textContent = "â³ Subiendo...";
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

  // âœ… Auto-ocultar la confirmaciÃ³n de Ã©xito tras unos segundos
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
    // Flujo central de carga (no rÃ©plica manual): resuelve letra, tiempos
    // (re-timing en loadedmetadata), selector y dataset en un solo lugar.
    const { loadKaraokeSong } = await import("./karaoke.js?v=18");
    await loadKaraokeSong(karaokeItem.id);
    // Marcar como ya cargado: entrar al tab recargarÃ­a el mismo tema por red.
    const track = document.getElementById("karaokeTrack");
    if (track) track.dataset.loadedId = String(karaokeItem.id);
    const select = document.getElementById("karaokeTrackSelect");
    if (select) select.value = String(karaokeItem.id);

    // window.showTab evita importar ../script.js pelado (duplicarÃ­a el
    // mÃ³dulo y sus listeners de DOMContentLoaded).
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
  if (chosenText) chosenText.textContent = "NingÃºn archivo seleccionado";

  if (statusEl) {
    statusEl.style.display = "none";
    statusEl.className = "upload-status";
    statusEl.textContent = "";
  }

  console.log("ðŸ§¼ Interfaz de carga reiniciada de forma segura.");
}

/**
 * Importa las canciones del catÃ¡logo integrado al catÃ¡logo/karaoke-catalog/
 * en la biblioteca de Supabase + Cloudflare R2.
 * 
 * Este mÃ³dulo lee catalog.json y los archivos de audio (.mp3) de cada canciÃ³n,
 * los sube a Cloudflare R2 y crea registros en la tabla `library` de Supabase.
 * DespuÃ©s, las canciones aparecen en la pestaÃ±a Biblioteca y pueden seleccionarse
 * en la vista Karaoke.
 * 
 * @returns {Promise<Array>} Array de resultados {success, id, error} por cada canciÃ³n
 */
export async function importCatalog() {
  // ConfiguraciÃ³n desde index.html (window VITE_*)
  const r2BaseUrl = window.VITE_CLOUDFLARE_R2_BASE_URL;
  const supabaseUrl = window.VITE_SUPABASE_URL;
  const supabaseAnonKey = window.VITE_SUPABASE_ANON_KEY;

  if (!r2BaseUrl || !supabaseUrl || !supabaseAnonKey) {
    toast("ConfiguraciÃ³n de Cloudflare R2 o Supabase no encontrada en index.html", "error");
    return [];
  }

  // Leer catÃ¡logo local
  let catalog;
  try {
    const resp = await fetch("karaoke-catalog/catalog.json");
    catalog = await resp.json();
  } catch (e) {
    toast("No se pudo leer catalog.json", "error");
    console.error("Error reading catalog.json:", e);
    return [];
  }

  // Helper: obtener Supabase client
  function getSupabase() {
    if (typeof window.getSupabaseClient === "function") {
      return window.getSupabaseClient();
    }
    // Si ya vino cargado como objeto global
    if (typeof window.supabase !== "undefined" && window.supabase) {
      return window.supabase;
    }
    return null;
  }

  const supa = getSupabase();
  if (!supa) {
    toast("No se pudo inicializar Supabase client", "error");
    return [];
  }

  // Mapear tipo de archivo en Supabase
  function mapType(songType) {
    if (songType === "karaoke" || songType === "pista") return "karaoke";
    return "karaoke"; // por defecto todos los del catÃ¡logo son karaoke
  }

  const results = [];
  const songs = catalog.songs || [];

  // Obtener canciones ya existentes en la biblioteca para evitar duplicados
  let existingSongs = [];
  try {
    const { data: existing } = await supa.from("library").select('id, name, file_path, metadata').eq('type', 'karaoke');
    if (existing && existing.length) {
      existingSongs = existing;
      console.log(`ðŸ“š Ya hay ${existing.length} canciones en la biblioteca, se evitarÃ¡n duplicados`);
    }
  } catch (e) {
    console.warn("No se pudieron verificar canciones existentes:", e);
  }

  // Construir set de IDs existentes para filtrado rÃ¡pido
  const existingMetadataIds = new Set(existingSongs.flatMap(s => s.metadata?.id || []));

  // FunciÃ³n para verificar si canciÃ³n ya existe (por file_path o file_url)
  // como respaldo en caso de que el filtro rÃ¡pido no haya detectado el duplicado.
  function cancionYaExiste(songId, filePath, fileUrl) {
    // Buscar por file_path exacto
    const porPath = existingSongs.find(s => s.file_path === filePath);
    if (porPath) {
      // console.log(`   âš ï¸ "${songId}" ya existe (por file_path: ${filePath})`);
      return true;
    }
    // Buscar por file_url exacto
    const porUrl = existingSongs.find(s => s.file_url === fileUrl);
    if (porUrl) {
      // console.log(`   âš ï¸ "${songId}" ya existe (por file_url)`);
      return true;
    }
    // Buscar por ID en metadata
    const porId = existingSongs.find(s => s.metadata && s.metadata.id === songId);
    if (porId) {
      // console.log(`   âš ï¸ "${songId}" ya existe (por metadata.id)`);
      return true;
    }
    return false;
  }

  // Filtrar solo canciones nuevas antes de procesar (evita iterar sobre todas si ya estaban)
  const songsNuevas = songs.filter((song) => {
    // Cheque rÃ¡pido: si ya hay un registro con ese metadata.id, es duplicado seguro
    if (existingMetadataIds.has(song.id)) {
      console.log(`   â­ï¸ "${song.title}" (${song.id}) ya estÃ¡ en la biblioteca (por metadata.id), se omite`);
      return false;
    }
    // Si no hay metadata.id aÃºn, podrÃ­a ser un registro nuevo o vieja entrada sin ID;
    // dejaremos que el loop interno con cancionYaExiste() decida al final.
    return true;
  });

  console.log("ðŸ” Importando", songsNuevas.length, "canciones NUEVAS del catÃ¡logo (de", songs.length, "totales):");
  songsNuevas.forEach((s, i) => {
    console.log(`   ${i + 1}. "${s.title}" (${s.id}) -> folder: "${s.folder}"`);
  });

  // Contador para secuencia de render
  const renderSeqBefore = window.libraryRenderSeq || 0;

  for (const song of songsNuevas) {
    const folder = song.folder;
    if (!folder) {
      results.push({ success: false, error: `CanciÃ³n sin folder: ${song.id}`, title: song.title });
      continue;
    }

    // PRIMER CHECK: Verificar que el archivo de audio existe
    console.log(`\nðŸ“ Verificando archivo de audio: karaoke-catalog/${folder}/audio.mp3`);
    const audioCheckResp = await fetch(`karaoke-catalog/${folder}/audio.mp3`);
    if (!audioCheckResp.ok) {
      const errTxt = await audioCheckResp.text().catch(() => "Sin respuesta");
      console.error(`âŒ Archivo de audio NO encontrado o inaccesible:`);
      console.error(`   URL: karaoke-catalog/${folder}/audio.mp3`);
      console.error(`   Status: ${audioCheckResp.status}`);
      console.error(`   Response: ${errTxt.substring(0, 200)}`);
      results.push({ success: false, error: `Archivo de audio no encontrado: ${folder}/audio.mp3 (${audioCheckResp.status})`, title: song.title });
      continue;
    }
    console.log(`âœ… Archivo de audio encontrado y accesible`);

    const audioFile = `${folder}/audio.mp3`;
    const safeName = song.id.replace(/[^a-zA-Z0-9]/g, "_");
    const fileName = `${safeName}.mp3`;
    const r2Key = `audio_${audioFile}`; // prefijo que espera el worker
    const mimeType = "audio/mpeg";

    // 1. Subir a Cloudflare R2 usando el worker API
    try {
      const uploadUrl = `${r2BaseUrl}/api/upload?fileName=${encodeURIComponent(r2Key)}&mimeType=${encodeURIComponent(mimeType)}`;
      const fetchResp = await fetch(uploadUrl, {
        method: "POST",
        body: await (async () => {
          // Fetch the audio file from the local folder
          const audioResp = await fetch(`karaoke-catalog/${audioFile}`);
          return await audioResp.arrayBuffer();
        })()
      });

      if (!fetchResp.ok) {
        const errTxt = await fetchResp.text();
        results.push({ success: false, error: `R2 upload failed for ${song.title}: ${errTxt}` });
        console.error(`R2 upload error for ${song.title}:`, errTxt);
        console.error(`   Upload URL: ${uploadUrl}`);
        console.error(`   Audio fetch status: ${fetchResp.status}`);
        continue;
      }

      const uploadData = await fetchResp.json();
      if (!uploadData || !uploadData.fileUrl) {
        results.push({ success: false, error: `R2 upload no retornÃ³ fileUrl para ${song.title}` });
        console.error(`âŒ R2 upload sin fileUrl para ${song.title}`);
        continue;
      }

      const fileUrl = uploadData.fileUrl;
      console.log(`âœ… ${song.title} subido a R2: ${fileUrl}`);

      // 2. Verificar si ya existe antes de insertar
      if (cancionYaExiste(song.id, r2Key, fileUrl)) {
        console.log(`   â­ï¸ ${song.title} ya estaba en la biblioteca, se omite inserciÃ³n`);
        results.push({ success: true, id: null, title: song.title, skip: true });
        continue;
      }

      // 3. IMPORTAR LETRA DESDE sync.txt DEL CATÃLOGO
      let letrasImportadas = [];
      const syncPath = `karaoke-catalog/${song.folder}/sync.txt`;
      try {
        const syncResp = await fetch(syncPath);
        if (syncResp.ok) {
          const syncText = await syncResp.text();
          letrasImportadas = parsearSyncTxt(syncText);
          console.log(`   ðŸ“ ${song.title}: ${letrasImportadas.length} segmentos de letra importados de sync.txt`);
        } else {
          console.log(`   â„¹ï¸ ${song.title}: sync.txt no encontrado, se importarÃ¡ sin letras`);
        }
      } catch (syncErr) {
        console.warn(`   âš ï¸ ${song.title}: error leyendo sync.txt:`, syncErr);
      }

      // 3. Insertar registro en Supabase library
      try {
        // Normalizar nombre para la BD (quitar extensiÃ³n si ya la tiene)
        let baseName = song.title;
        if (baseName.toLowerCase().endsWith(".mp3")) {
          baseName = baseName.substring(0, baseName.length - 4);
        }

        const { data, error } = await supa.from("library").insert({
          name: baseName,
          type: "karaoke",
          file_url: fileUrl,
          file_path: r2Key,
          isSincronizada: true, // catÃ¡logo pre-sincronizado
          metadata: {
            artist: song.artist,
            id: song.id,
            folder: folder
          },
          // Guardar la letra sincronizada importada desde el catÃ¡logo
          lyrics: letrasImportadas.length > 0 ? letrasImportadas : [],
          textoPlano: letrasImportadas.length > 0 ? letrasImportadas.map(s => s.text).join(" ") : "",
          date: new Date().toISOString()
        }).select();

        if (error) throw error;

        const recordId = data?.[0]?.id;
        console.log(`âœ… ${song.title} guardado en Supabase ID: ${recordId}`);

        // 4. Marcar como listo para karaoke
        results.push({ success: true, id: recordId, title: song.title });

        // PequeÃ±a pausa para no saturar la red seguidas
        await new Promise(r => setTimeout(r, 200));

      } catch (supaErr) {
        console.error(`âŒ Error guardando ${song.title} en Supabase:`, supaErr);
        results.push({ success: false, error: supaErr.message || "Error desconocido", title: song.title });
      }

    } catch (fetchErr) {
      console.error(`âŒ Error subiendo ${song.title} a R2:`, fetchErr);
      results.push({ success: false, error: fetchErr.message || "Error desconocido", title: song.title });
    }
  }

  // DespuÃ©s de importar, invalidar cache y re-renderizar biblioteca
  try {
    // Invalidar caches de biblioteca (incrementar secuencia para forzar re-render)
    window.libraryRenderSeq = (window.libraryRenderSeq || 0) + 1;
    const nuevoSeq = window.libraryRenderSeq;
    window.libraryCache = null;
    window.libraryListCache = null;
    window.libraryListPromise = null;
    window.libraryFetchSeq = (window.libraryFetchSeq || 0) + 1;

    // Re-renderizar la biblioteca para que aparezcan los nuevos Ã­tems (solo si la secuencia cambiÃ³)
    if (typeof renderLibrary === "function") {
      // Solo renderizar si no hay una sesiÃ³n de render mÃ¡s reciente corriendo
      if (window.libraryRenderSeq >= nuevoSeq) {
        renderLibrary("todos");
      }
    }
    console.log(`âœ… Biblioteca re-renderizada (secuencia: ${window.libraryRenderSeq})`);
  } catch (renderErr) {
    console.error("Error re-renderizando biblioteca:", renderErr);
  }

  // Resumen final
  const successful = results.filter(r => r.success && !r.skip).length;
  const total = songs.length;
  const skipped = results.filter(r => r.skip).length;
  console.log(`\nðŸ“Š ImportaciÃ³n completada: ${successful}/${total} canciÃ³n(es) nuevas importadas`);
  if (skipped > 0) {
    console.log(`   ${skipped} canciÃ³n(es) ya estaban en la biblioteca (duplicados omitidos)`);
  }
  console.log("Resultados detallados:");
  results.forEach(r => {
    if (r.success && !r.skip) {
      console.log(`   âœ… ${r.title} (ID: ${r.id})`);
    } else if (r.skip) {
      console.log(`   â­ï¸ ${r.title} (ya existÃ­a)`);
    } else {
      console.log(`   âŒ ${r.title}: ${r.error}`);
    }
  });

  // Mostrar toast resumen
  let msg = "";
  let type = "ok";
  if (successful === total) {
    msg = `${successful}/${total} canciÃ³n(es) importada(s) correctamente`;
    type = "success";
  } else if (successful > 0) {
    msg = `${successful}/${total} canciÃ³n(es) importada(s)`;
    type = "ok";
  } else if (skipped === total) {
    msg = "Todas las canciones ya estaban en la biblioteca";
    type = "info";
  } else {
    msg = "No se pudieron importar las canciones";
    type = "error";
  }
  if (total > 0) toast(msg, type);

  return results;
}

// FunciÃ³n para parsear el formato sync.txt del catÃ¡logo
// Formato del archivo: : start_time end_time duration word
// TambiÃ©n soporta marcadores: P1, P2, DUO (para cambiar de cantante)
// Los timestamps en sync.txt ya vienen sincronizados con el audio.
// Usamos los valores enteros tal cual - el archivo sync.txt ya tiene la
// sincronizaciÃ³n calculada correctamente. No aplicamos ningÃºn ajuste de GAP.
function parsearSyncTxt(syncText) {
  // Extraer el GAP (intro instrumental) si estÃ¡ definido
  const gapMatch = syncText.match(/#GAP:(\d+)/);
  let gapSec = 0;
  if (gapMatch) {
    gapSec = parseInt(gapMatch[1], 10); // Ya está en segundos
    console.log("   ðŸ“Š GAP detectado: " + gapSec + " s de intro\ instrumental");
  }
  
  const lineas = syncText.split('\n');
  const segments = [];
  let currentPart = 'P1';
  let lineNumber = 0;
  
  lineas.forEach((linea, index) => {
    // Detectar marcadores de cantante: P1, P2, DUO
    const partMarker = linea.match(/^\s*(P1|P2|DUO)\s*$/);
    if (partMarker) {
      currentPart = partMarker[1];
      lineNumber = index + 1;
      return;
    }
    
    // Parsear lÃ­neas de palabras con formato: : start end duration word
    const wordMatch = linea.match(/^\s*:\s+(\d+)\s+(\d+)\s+(\d+)\s+(.+)/);
    if (wordMatch) {
      // Los timestamps en sync.txt son en segundos relativos al inicio del archivo de audio
      // El GAP es el intro instrumental, asÃ­ que SUMAMOS el GAP para alinear con el cantante
      let start = parseInt(wordMatch[1], 10) + gapSec; // sumar GAP en segundos
      let end = parseInt(wordMatch[2], 10) + gapSec;
      let duration = parseInt(wordMatch[3], 10) + gapSec;
      
      // Ajustar sumando el GAP (los timestamps empiezan desde el inicio del archivo,
      // pero el cantante entra despuÃ©s del intro instrumental de GAP_s)
      // Ej: if GAP=17990 (17.990s) and start=0, then start=17990 (segundos) - cantante entra a los 18s
      
      const text = wordMatch[4].trim();
      
      lineNumber = index + 1;
      
      segments.push({
        id: segments.length + 1,
        text: text,
        start: start,
        end: end,
        duration: duration,
        renglon: lineNumber,
        parte: currentPart
      });
    }
  });
  
  return segments;
}
