# ARQUITECTURA (Base Automática)

## cloudflare-storage.js
- **Propósito:** Capa de alto nivel para subir, eliminar y guardar metadatos de archivos en Cloudflare R2 e integrar con Supabase. Cada canción, letra o pista se almacena como un blob en R2 con una key segura y su URL pública se registra en la tabla `library` de Supabase. Las funciones principales coordinan la subida, la validación de tipos de archivo y la sincronización con la base de datos.

- **Funciones principales:**
  - `getCloudflareConfig()`: Obtiene la URL base del bucket R2 desde variables de entorno (`window.CLOUDFLARE_R2_BASE_URL` o `import.meta.env.VITE_CLOUDFLARE_R2_BASE_URL`). Valida queUse HTTPS y devuelve `{ baseUrl }`.
  - `formatBytes(bytes)`: Formatea un número de bytes a cadena legible (B, KB, MB).
  - `readResponseSafely(response)`: Lee el texto de una respuesta `fetch` y la intenta parsear a JSON, retornando ambos (`rawText`, `json`) para un manejo seguro de errores.
  - `uploadFileToCloudflare(fileOrBlob, fileName, mimeType, tipo)`: Sube un archivo o blob a Cloudflare R2 mediante una URL de worker (`/api/upload`). El nombre del archivo lleva prefijo `tipo_` (ej. `pista_`, `voz_`, `karaoke_`). Retorna `{ filePath, fileUrl, fileName }`. Si la subida falla, compensa borrando el binario de R2 para evitar huérfanos.
  - `saveLibraryItemToCloudflare({name, type, blob, transcription, metadata, textoPlano})`: Función principal para guardar un item en la biblioteca. Detecta si el tipo es texto o audio. Para texto, segmenta el plano con `window.segmentarTextoPlano` y guarda solo el texto en Supabase (sin subir a R2). Para audio, sube el blob a R2 con nombre seguro (NFD, sin tildes, conserva espacios y guiones y elimina `[^a-zA-Z0-9_\s-]`, extensión por MIME), luego inserta el registro en la tabla `library` con `file_path` y `file_url`. Si la inserción a Supabase falla después de haber subido a R2, compensa borrando el binario de R2.
  - `deleteFileFromCloudflare(filePath)`: Envía una solicitud `DELETE` al worker de Cloudflare en `/api/delete/${filePath}`. Retorna `true` si el archivo fue eliminado o ya no existía (404). Idempotente: no bloquea la eliminación de la fila de Supabase si el objeto ya se fue.

- **Cómo guarda/carga canciones:** Cuando un usuario sube un archivo en la pestaña Biblioteca, `biblioteca.js` llama a `saveLibraryItemToCloudflare()`. Para archivos de audio, el blob se sube a R2 y su key (`file_path`) y URL pública (`file_url`) se guardan en Supabase. La canción luego aparece en el catálogo y puede reproducirse mediante `file_url`. Al eliminar, `deleteLibraryItem` verifica si el audio se comparte con otros registros; si no, llama a `deleteFileFromCloudflare` para borrar el binario de R2 antes de suprimir el registro. El flujo inverso (cargar canciones) usa `window.getSupabaseClient()` (proporcionado por `supabase-config.js`) para leer los registros y reconstruir la interfaz.

## cloudflare-worker.js
- **Propósito:** Worker de Cloudflare que expone una API HTTP para operaciones de almacenamiento R2: subida, eliminación y recuperación de archivos con soporte de rangos (HTTP byte ranges) para seek en el reproductor de karaoke. Ejecuta en el entorno de Cloudflare Workers y se comunica desde el navegador mediante fetch. Todas las rutas están protegidas con CORS (`Access-Control-Allow-Origin: *`) y validan tipos de archivo y tamaños máximos (100 MB).

- **Rutas y funciones principales:**
  - `POST /api/upload`: Recibe un `body` (archivo) y query params `fileName`, `mimeType`, `tipo`. Aplica un límite de 100 MB (`MAX_BYTES`) antes de consumir el stream, permite tipos `audio/*`, `text/plain`, `application/octet-stream`. Genera una path segura `${tipo}/${Date.now()}-${UUID}_${cleanName}` y guarda el archivo en el bucket `VOCAL_APP_STORAGE` con metadatos HTTP (contentType). Responde con `success: true`, `filePath`, `fileUrl` (URL pública) y `fileName`. Si el archivo excede el límite, responde 413.
  - `DELETE /api/delete/:key`: Elimina un archivo del bucket R2 por su clave. La clave se decodifica URI y se valida que no contenga `..`. Responde `success: true`. Idempotente: si el archivo no existe, aún responde 200.
  - `GET /api/file/:key`: Sirve un archivo del bucket R2. Soporta encabezado `Range` para solicitudes de bytes (206 Partial Content), lo que permite al elemento `<audio>` hacer seek sin cargar todo el archivo. Si no hay range, responde con el archivo completo. Todas las respuestas incluyen cabeceras CORS y `ETag`/`Accept-Ranges`.
  - `sanitizeFileName(fileName):` Limpia un nombre de archivo aplicando NFD, eliminando tildes (`\u0300-\u036f`), reemplazando caracteres no alfanuméricos por `_`, colapsando espacios y sequencias de `_`. Devuelve un nombre seguro para usar como parte de la key en R2.
  - `jsonResponse(data, status = 200):` Genera una respuesta `Response` JSON con cabeceras CORS predefinidas (`Access-Control-Allow-Origin: *`, etc.) y `Content-Type: application/json`. Usada por todas las rutas para respuestas estructuradas.

- **Cómo guarda/carga canciones:** Cuando `cloudflare-storage.js` sube un archivo, `window.CloudflareStorage.uploadFileToCloudflare()` construye una URL `/api/upload?fileName=...&mimeType=...` y hace fetch `POST`. El worker (`cloudflare-worker.js`) recibe la solicitud en `handleUpload`, valida tamaño y tipo, almacena el archivo en R2 bajo la key `${tipo}/${Date.now()}-${uuid}_${cleanName}`, y devuelve `filePath` (la key) y `fileUrl` (URL pública `https://.../api/file/${key}`). Este `file_path` y `file_url` se guardan luego en Supabase mediante `supabase-config.js`. Para la reproducción, el módulo de karaoke o biblioteca usa la `file_url` para crear un `<audio>` element; el rango `GET /api/file/:key?range=bytes=...` permite seek eficiente sin cargar todo el archivo. La eliminación usa `DELETE /api/delete/${key}` para borrar el binario de R2 cuando ya nadie lo referencia.

- **Variables de entorno esperadas en el worker:** `VOCAL_APP_STORAGE` (bucket R2), `R2_PUBLIC_URL` (URL base pública para construir `fileUrl`). Estas se proveen por la configuración de despliegue en Vercel o el dashboard de Cloudflare.

## index.html
- **Propósito:** Estructura HTML5 de la Single Page Application (SPA). Aloja la interfaz completa del sistema (bienvenida modal, navegación y las 6 pestañas de la app), inyecta estilos CSS versionados (`style.css?v=6`), tipografías de Google Fonts, variables de entorno globales en `window`, librerías de CDN y la carga ordenada de los módulos JavaScript.
- **Variables Globales Inyectadas en `<head>` y `<script>`:**
  - `window.VITE_SUPABASE_URL`: Endpoint HTTPS de la instancia de Supabase.
  - `window.VITE_SUPABASE_ANON_KEY`: Token anónimo JWT para consultas y autenticación en Supabase.
  - `window.VITE_CLOUDFLARE_R2_BASE_URL`: URL base del Cloudflare Worker conectado al bucket R2 (`https://vocal-app-storage-worker.jodatomx.workers.dev`).
  - `window.CLOUDFLARE_R2_CONFIG`: Objeto `{ uploadUrl: window.VITE_CLOUDFLARE_R2_BASE_URL }`.
  - `window.__PITCH_WORKLET_URL__`: Ruta absoluta/versionada hacia el procesador de cambio de tono (`"/modules/pitch-shifter-processor.js?v=11"`).
- **Scripts y Módulos Cargados:**
  - `<script src="cloudflare-storage.js?v=3" type="module">`: Capa de subida/eliminación en Cloudflare R2 e inserción de metadatos en Supabase. Expone `window.CloudflareStorage`.
  - `<script src="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.44.4/dist/umd/supabase.js" ... defer>`: Cliente UMD oficial de Supabase.
  - `<script type="module" src="supabase-config.js?v=3">`: Configuración y proxy perezoso (`window.supabaseApp`, `window.getSupabaseClient`).
  - `<script type="module" src="modules/worklets.js?v=5">`: Cargador idempotente de AudioWorklets.
  - `<script src="script.js?v=17" type="module">`: Enrutador, ciclo de vida e inicializador central de la app.
- **Estructura del DOM e IDs por Sección:**
  - **Tour de Bienvenida (`#welcomeOverlay`):** `#welcomeTitle`, `#welcomeContador`, `.welcome-step[data-paso="0..4"]`, `.welcome-dots span`, `#welcomePrevBtn`, `#welcomeOmitirBtn`, `#welcomeNextBtn`, `#welcomeStartBtn`.
  - **Sidebar de Navegación (`.sidebar`):** `#btnConfig`, `#btnBiblioteca`, `#btnEstudio`, `#btnAfinador`, `#btnCambiarTono`, `#btnKaraoke`.
  - **Pestaña Afinador (`#afinador`):** `#afinadorHero`, `#agujaCanvas`, `#targetNote`, `#currentNoteDisplay`, `#centsDisplay`, `#guideText`, `#repeatGuideBtn`, `#recordBtn`.
  - **Pestaña Estudio (`#estudio`):**
    - Checklist de estado: `#studioChecklistCard`, `#checkPista`, `#checkVoz`, `#checkLetra`.
    - Selectores y reproductores: `#studioTrackSelect`, `#loadStudioTrackBtn`, `#player`, `#studioStatus`, `#voiceLibrarySelect`, `#loadSelectedVoiceBtn`, `#selectedVoicePlayer`, `#selectedVoiceStatus`, `#textLibrarySelect`, `#loadSelectedTextBtn`, `#selectedTextContainer`, `#selectedTextStatus`.
    - Editor y Tap Sync: `#lyricsText`, `#applyCorrectedLyricsBtn`, `#tapSyncSection`, `#toggleAutoScrollBtn`, `#tapSyncMethodSelect`, `#tapSyncSourceSelect`, `#tapSyncStatus`, `#startTapSyncBtn`, `#cancelTapSyncBtn`, `#tapSyncActive`, `#tapPartP1Btn`, `#tapPartP2Btn`, `#tapPartDuoBtn`, `#tapCurrentLine`, `#tapProgress`, `#tapBeatBtn`, `#editarTiempoInput`, `#aplicarEditarTiempoBtn`, `#deshacerTapBtn`, `#editarTiempoHint`, `#tapSyncResult`, `#applyTapSyncBtn`, `#convertirALineaAPalabraBtn`, `#redoTapSyncBtn`.
    - Batch conversor y auditoría: `#convertirKaraokesLineaAPalabraBtn`, `#convertirKaraokesStats`, `#convertirKaraokesSinVozList`, `#auditarKaraokesExistentesBtn`, `#auditarKaraokesStats`.
  - **Pestaña Biblioteca (`#biblioteca`):**
    - Cabecera y filtros: `#bibliotecaStats`, `#importCatalogBtn`, `.folder-btn[data-filter]`, `#librarySearchInput`, `#clearLibrarySearchBtn`.
    - Subida de archivos: `#selectLibraryFileBtn`, `#libraryFileChosenText`, `#libraryFileInput`, `#uploadProgressContainer`, `#uploadProgressBar`, `#uploadProgressText`, `#uploadFilesList`, `#uploadOptions`, `#libraryFileType`, `#saveLibraryFileBtn`, `#clearUploadBtn`, `#uploadStatus`.
    - Lista de archivos: `#libraryCount`, `#libraryList`.
  - **Pestaña Karaoke (`#karaoke`):**
    - Monitor y visualización: `#karaokeTrackSelect`, `#karaokeDuoSplitToggleBtn`, `#karaokeDuoSplitHint`, `#karaokeStartBtn`, `#karaokeStopBtn`, `#karaokeRestartBtn`, `#karaokeCanvas`.
    - Grabación y vúmetros: `#karaokeStatus`, `#karaokeScore`, `#karaokeMonitorChk`, `#karaokeMonitorVol`, `#karaokeTrack`, `#karaokeSoloMicIndicator`, `#karaokeMic1Level`, `#karaokeDuoIndicator`, `#karaokeDuoMic1Level`, `#karaokeDuoMic2Level`.
    - Resultados y mezcla: `#karaokeVoicePlayer`, `#karaokeMixBtn`, `#karaokeMixResult`.
  - **Pestaña Configuración (`#config`):**
    - Rutas rápidas: `[data-go="biblioteca|estudio|afinador|karaoke"]`, `#verBienvenidaBtn`.
    - Avatares: `.avatar-user-tab[data-avatar-user]`, `.avatar-user-input[data-user]`, `#avatarUserPanelP1`, `#avatarCategoryTabsP1`, `#avatarGridP1`, `#avatarUserPanelP2`, `#avatarCategoryTabsP2`, `#avatarGridP2`.
    - Micrófonos: `#micCount`, `#refreshMicsBtn`, `#mic1Select`, `#mic1LevelFill`, `#mic1Status`, `#testMic1Btn`, `#stopMic1TestBtn`, `#mic2Group`, `#mic2Select`, `#mic2LevelFill`, `#mic2Status`, `#testMic2Btn`, `#stopMic2TestBtn`.
    - Temas: `#themeGrid`, `#karaokeThemeGrid`.
  - **Pestaña Cambiar Tono (`#cambiar-tono`):**
    - Carga de karaoke: `#pitchKaraokeSelect`, `#loadPitchKaraokeBtn`, `#pitchLoadStatus`.
    - Modulación: `#pitchSemitones`, `#pitchCurrentDisplay`, `#pitchPlayBtn`, `#pitchStopBtn`, `#pitchPlayStatus`.
    - Guardado y envío: `#pitchSaveName`, `#pitchSaveBtn`, `#pitchSendToKaraokeBtn`, `#pitchSaveStatus`.
## modules/afinador.js
- **Propósito:** Afinador vocal interactivo en tiempo real con detección de tono, aguja de precisión, pentagrama visual, tonos guía sintéticos (AudioContext) y puerta de sostenimiento anti-ruido.
- **Imports:** `./audio-controller.js`, `./utils.js`, `./config.js?v=9`
- **Funciones y Lógica:**
  - `resetHPF()`, `aplicarPasoAlto(buffer, sampleRate, corteHz)`: Filtro IIR de paso-alto de primer orden (corte a 80 Hz) para eliminar zumbidos eléctricos, viento y ruido grave antes de la detección de pitch.
  - `resetSustain()`: Reinicia el estado de la puerta de sostenimiento de notas.
  - `getSfxCtx()`: Obtiene o inicializa un `AudioContext` dedicado para efectos de sonido e hilos guía.
  - `stopGuideTone()`: Detiene cualquier oscilador de tono guía sonando actualmente.
  - `playGuideTone(freq, seconds)`: Reproduce un tono guía de referencia (onda seno + triángulo en octava superior con envolvente de ataque y liberación) durante la duración especificada (4.5s).
  - `playCheckSound()`: Reproduce un acorde/blip ascendente de confirmación cuando se acierta la nota objetivo.
  - `getTargetNoteLabel()`: Obtiene la etiqueta textual de la nota seleccionada en `#targetNote`.
  - `setGuideMessage(text)`: Muestra mensajes de guía interactivos en `#guideText`.
  - `cancelGuideFlow()`: Cancela timeouts activos del flujo de guía.
  - `repeatGuideSound()`: Dispara el flujo secuencial de sonido guía con retardo para permitir leer la indicación.
  - `frequencyToCentsOff(freq, targetFreq)`: Calcula la desviación en céntimos (cents) respecto a la frecuencia objetivo.
  - `noteToFrequency(noteName)`: Convierte notación de notas musicales (ej. `"E2"`, `"A4"`) a frecuencia en Hz basada en A4 = 440 Hz.
  - `frequencyToMidi(freq)`: Convierte frecuencia en Hz a número de nota MIDI.
  - `midiToNoteName(midi)`: Convierte número MIDI a nombre de nota con su octava.
  - `frequencyToNoteName(freq)`: Convierte frecuencia en Hz a nombre de nota musical.
  - `toggleRecording()`: Inicia o detiene la captura de micrófono y el bucle de detección de tono (`runPitchDetectionLoop`).
  - `resetAfinadorUI()`: Restaura los elementos visuales del afinador a estado por defecto.
  - `startAfinador()`: Solicita acceso a micrófono (`getUserMedia`), crea `AudioContext` y `AnalyserNode`, inicializa el buffer de análisis y arranca el bucle de renderizado y detección.
  - `onTargetNoteChanged()`: Actualiza la nota objetivo y repite el tono guía si corresponde.
  - `bindAfinadorSelectors()`: Enlaza eventos de control UI del afinador.
  - `initAfinadorUI()`: Inicializa la interfaz y selectores del afinador.
  - `destroyAfinador()`: Detiene el micrófono, cancela animaciones y apaga sonidos al salir de la pestaña.
  - `stopAfinador()`: Detiene la grabación y libera recursos de audio.
  - `runPitchDetectionLoop(pitchBuffer)`: Bucle principal por frame que procesa el buffer de audio (aplicando HPF), calcula pitch, evalúa la puerta de sostenimiento (`PITCH_SUSTAIN`: requiere hits consecutivos dentro de tolerancia para confirmar nota y evita falsos positivos por ruido ambiente), y actualiza la aguja del canvas y la interfaz.
- **DOM IDs:** `#targetNote`, `#afinadorDifficulty`, `#agujaCanvas`, `#currentNoteDisplay`, `#centsDisplay`, `#guideText`, `#repeatGuideBtn`, `#recordBtn`, `#afinadorHero`

## modules/audio-controller.js
- **Propósito:** Controlador principal de procesamiento de audio compartido. Provee una singleton `AudioProcessorController` que se comunica con un Web Worker (`audio-processor-worker.js`) para mezclar buffers, detectar pitch, aplicar ganancia y filtros, y codificar a WAV PCM — todo fuera del hilo principal para evitar bloqueos UI. También maneja la creación, terminación y recuperación segura del worker, con mecanismo de tiempo de espera (timeout 60s por comando) y recuperación ante timeouts múltiples (terminación del worker y rechazo de peticiones pendientes). Es el puente único que usa karaoke.js, biblioteca.js y cambiar-tono.js para todas las operaciones de audio.

- **Imports:** Ninguno (módulo standalone; usa URL relativa para el worker).

- **Exports y Clase Principal:**
  - `class AudioProcessorController`: Constructor que crea el worker clásico (sin `{ type: "module" }` para compatibilidad total con Firefox, Safari, WebViews, Electron antiguos). Administra `pendingRequests` (Map por ID para emparejar respuestas), `requestId` contador, y bandera `isTerminated`. Escucha `onmessage` para resolver/rechazar promesas por ID, `onerror`/`onmessageerror` para terminar el worker y rechazar todas las peticiones pendientes. Provee métodos async:
    - `execute(command, data, transferables, timeoutMs)`: Envía un comando al worker con soporte para Transferable Objects (zero-copy). Incluye timeout, manejo de dos timeouts consecutivos (termina worker), y rechazo automático si el worker fue terminado. Retorna `Promise<T>`.
    - `mixAudio(buffers, gains)`: Normaliza buffers, prepara transferibles (ArrayBuffers deduplicados), y ejecuta el comando `"mix"`. Requiere array no vacío; lanza error si algún buffer es inválido.
    - `detectPitch(buffer, sampleRate)`: Detecta la frecuencia fundamental usando autocorrelación con interpolación parabólica en el worker. Incluye filtros de umbral RMS, detección de octava incorrecta, y validación de rango de frecuencia (55–1100 Hz). Retorna frecuencia en Hz o -1 si no detectable.
    - `encodeWavToBlob(audioBuffer)`: Codifica un AudioBuffer a Blob WAV PCM16. Copia los canales para no detachar el original. Transfiere los buffers de canales al worker zero-copy. Retorna `Blob` con type `"audio/wav"`.
    - `applyGain(buffer, gain)`: Aplica un ganancia simple al buffer por medio del worker.
    - `applyLowPassFilter(buffer, cutoffFrequency, sampleRate)`: Aplica filtro pasa-bajos RC first-order en el worker.
    - `detectSilence(buffer, threshold)`: Detecta si el silencio supera un umbral RMS en el worker.
    - `normalizeAudio(buffer, targetLevel)`: Normaliza el nivel de un buffer al objetivo especificado (default 0.9).
    - `processInChunks(buffer, chunkSize)`: Procesa un buffer en chunks para evitar problemas de memoria; ejecuta `"processChunks"` en el worker y devuelve array de Float32Arrays.

  - `interleave(inputL, inputR)`: (export function, no class) Interleaves left and right Float32Array buffers en un Float32Array alternado (L,R,L,R...). Lanza error si falta algún buffer. Usado por `exportStereoWav`.

  - `exportStereoWav(audioBuffer)`: (export function, no class) Codifica un AudioBuffer a Blob WAV estéreo (o mono si solo hay un canal). Construye el header RIFF/WAVE manual con DataView (44 bytes), interleva los canales usando `interleave()`, y convierte cada muestra a entero PCM16 (rango ±32768). Retorna `Blob` tipo `"audio/wav"`.

- **IDs DOM utilizados:** Ninguno directamente (es un módulo de lógica pura); la UI que consume sus resultados gestiona sus propios IDs.

- **Variables Globales y Estado Interno:**
  - `audioController`: Singleton `AudioProcessorController` instanciado vía `getAudioController()`. Puede ser terminate()ado vía `destroyAudioController()`, quedando `null` para que la próxima llamada cree uno sano.
  - `isTerminated`: Bandera dentro de la clase `AudioProcessorController` que impide nuevos comandos y dispara recuperación automática.

- **Mecanismo de Timeout y Recuperación:**
  - Cada llamado async al worker tiene un timeout por defecto de 60,000 ms (60 s), suficiente para encoded WAV de canciones largas.
  - Contador `_timeoutStrikes` incrementa si se cumplen los timeouts. A 2 strikes consecutivos, el worker se termina automáticamente y se rechazan todas las peticiones pendientes con error `"El audio worker fue terminado por timeout."`.
  - Esto evita que la UI se congele indefinidamente esperando un worker roto o silencioso.
  - `getAudioController()` verifica `audioController.isTerminated` y recrea el singleton si es necesario.

- **Interacción con otros módulos:** Es el proveedor único de audio para `modules/karaoke.js` (mezcla 2 micrófonos, pitch detection, grabación, encodeWav), `modules/biblioteca.js` (upload, validación, encodeWav para blobs), y `modules/cambiar-tono.js` (pitch shifting en tiempo real y offline).

## modules/audio-processor-worker.js
- **Propósito:** Web Worker optimizado para procesamiento de audio fuera del hilo principal. Evita que la UI se congele durante operaciones intensivas de DSP como mezclar buffers, detectar pitch, aplicar ganancia y filtros, y codificar a WAV. El worker implementa la clase `AudioProcessor` con métodos para mixing, pitch detection (autocorrelación con interpolación parabólica y validación de octava), gain, low-pass filter, silencio detection, normalización, y procesamiento en chunks. Todos los métodos reciben comandos via `postMessage` con ID de solicitud para emparejar respuestas asíncronas. El worker usa buffers temporales reutilizables (`_tempClipped`, `_tempCorr`) para reducir presión de GC. Soporta transferencia zero-copy de ArrayBuffers para máxima eficiencia.

- **Imports:** Ninguno (módulo standalone que se ejecuta como Worker clásico sin `"type": "module"`).

- **Clase `AudioProcessor` y sus métodos:**

  - `constructor()`: Inicializa buffers temporales reutilizables: `_tempClipped` (Float32Array, 4096 samples para detectPitch) y `_tempCorr` (Float32Array para correlaciones parciales). Estos buffers se reutilizan entre llamadas para minimizar asignaciones de memoria.

  - `mixAudioBuffers(buffers, gains)`: Mezcla múltiples buffers de audio sumando muestras por canal con ganancias opcionales. Optimizado en 2 pasadas: primera pasada mezcla todas las fuentes, segunda pasada encuentra el pico máximo para luego normalizar si es necesario. Valida que ningún gain sea NaN/Infinito (fallback a 1). Retorna `Float32Array` con el mix mezclado y normalizado para evitar clipping (si max > 1, divide por max). Comentario clave: "Pico del MIX (no por fuente): dos voces a 0.6 suman 1.2 y clipean aunque cada una mida 0.6".

  - `detectPitch(buffer, sampleRate)`: Detecta la frecuencia fundamental usando autocorrelación con interpolación parabólica para precisión sub-sample. Flujo:
    1. Validación: buffer ≥ 256 muestras, sampleRate > 0.
    2. Pasada única: calcula RMS y valor máximo (ignora non-finitos).
    3. Umbral RMS: si rms < 0.006 retorna -1 (ruido de fondo/silencio).
    4. Clipping: threshold = maxVal * 0.3; clips la muestra si absV > threshold (resta/ajusta threshold para mantener la forma de onda).
    5. Correlación: calcula correlación para todos los offsets de `minOffset` (floor(sampleRate/1000) = 1000 Hz) a `maxOff` (ceil(sampleRate/60) = ~60 Hz, o bufferSize/2). Usa `_tempCorr` reutilizable.
    6. Selección de offset ganador: elige el offset con mayor correlación.
    7. Corrección de octava: si chosenOffset < sampleRate/630, exige que el 2do múltiplo (2x) y 3er múltiplo (3x) también correlacionen fuerte (para distinguir tono real de ruido rosa 1/f). Si no pasa, retorna -1.
    8. Interpolación parabólica: usa muestra anterior, central y siguiente para afinar el offset final (`delta` fórmula corregida: `(cMinus - cPlus) / (2*(cMinus - 2*corr + cPlus))` — el denominador tenía un signo incorrecto que fue fijado).
    9. Validación final: frecuencia = sampleRate / finalOffset; debe estar en [55, 1100] Hz, sino retorna -1.
    10. Retorna la frecuencia detectada o -1 si no detectable.

    Comentarios clave: umbral RMS 0.006 para voz suave (0.0015 solo respondía a voces fuertes); validación de octava para descartar ruido rosa; fórmula de la parábola corregida.

  - `processAudioInChunks(audioBuffer, chunkSize)`: Divide un buffer en chunks más pequeños (default 4096) y devuelve array de chunks (slices del buffer original). No copia los datos, solo crea vistas.

  - `applyGain(buffer, gain = 1)`: Aplica ganancia simple muestra a muestra. Si gain es NaN/Infinito, fallback a 1. Retorna nuevo Float32Array.

  - `applyLowPassFilter(buffer, cutoffFrequency, sampleRate)`: Filtro pasa-bajos first-order RC: `alpha = dt / (rc + dt)` donde `rc = 1/(2πfc)` y `dt = 1/sampleRate`. Sanear NaN muestra a muestra: `result[0] = buffer[0]` (finito ? : 0), `result[i] = result[i-1] + alpha * (v - result[i-1])`. Un NaN a la entrada se propaga por recursión pero se sanan muestra a muestra.

  - `detectSilence(buffer, threshold = 0.01)`: Calcula RMS del buffer y retorna `true` si rms < threshold, `false` en caso contrario. Si buffer vacío, retorna `true`. Si rms no es finito, retorna `true`.

  - `normalizeAudio(buffer, targetLevel = 0.9)`: Encuentra el valor absoluto máximo en el buffer, calcula gain = targetLevel / max, y aplica gain a todas las muestras. Si max === 0, retorna el buffer original. Lanza error si targetLevel no es finito o ≤ 0.

  - `encodeWav(channels, sampleRate, numberOfChannels)`: Codifica canales (Float32Array[]) a ArrayBuffer WAV PCM16. Valida que channels existan y tengan longitud > 0 y sampleRate > 0. Exige que todos los canales tengan la misma longitud y lanza error si difieren (no iguala longitudes). Soporta mono (1 canal) o estéreo (2 canales). Construye header RIFF/WAVE manual (44 bytes) y escribe datos de muestra como enteros signed 16-bit (±32768). Retorna `ArrayBuffer`.

- **Mecanismo de Mensajería (self.onmessage):**
  - Recibe `{ command, data, id }` desde el hilo principal.
  - Usa switch por `command` para delegar a la clase `AudioProcessor`.
  - Cada respuesta incluye `id`, `result`, y `success: true`. En error, incluye `error` y `success: false`.
  - Comandos soportados: `"mix"`, `"detectPitch"`, `"applyGain"`, `"encodeWav"`, `"lowPassFilter"`, `"detectSilence"`, `"normalize"`, `"processChunks"`.
  - Para comandos que retornan ArrayBuffers (encodeWav, lowPassFilter), los transfiere zero-copy en el `postMessage` second argument `[result.buffer]`.
  - Si falta el id, responde con error `"Missing message id"`.
  - Wrappeado en try/catch: cualquier error se envía de vuelta con `success: false` y mensaje descriptivo.

- **Variables Globales:**
  - `processor = new AudioProcessor()`: Instancia única de la clase AudioProcessor que maneja toda la lógica.
  - `self.onmessage`: Handler principal que recibe mensajes del hilo principal y dispatchea comandos.

- **Interacción con otros módulos:** Consumido por `modules/audio-controller.js` el cual provee la interfaz async `execute()` con timeout, promesas, y manejo de estado. `audio-controller.js` es el único punto de entrada principal; el worker en sí no es llamado directamente por otros módulos.

- **IDs DOM utilizados:** Ninguno (trabaja exclusivamente en el hilo secundario/off-main-thread); el worker no toca el DOM.

## modules/biblioteca.js
- **Propósito:** Módulo completo de gestión de biblioteca. Coordina el almacenamiento remoto en Supabase, la capa de subida/eliminación en Cloudflare R2, la renderización dinámica de la interfaz y el ciclo de vida de los recursos de audio. Provee funciones para importar catálogos, validar y auditar karaokes, y gestionar la carga manual de archivos. Documentación actualizada con lógica, caché, flujos de trabajo y DOM IDs.
- **Imports:** `import { $, toast, confirmDialog } from "./utils.js"`; cargas dinámicas de `./estudio.js` y `./karaoke.js?v=18` (no hay auto-import).
- **Exports y Funciones Principales:**
  - `invalidateLibraryCache()`: Invalida ambos caches (completo y ligero) y reinicia las secuencias de fetch para forzar actualizaciones en la siguiente navegación.
  - `refreshAudioButtons()`: Actualiza el estado `disabled` de los botones de play/pausa/stop en la biblioteca, considerando cuál está sonando actualmente.
  - `normalizarBusqueda(texto)`: Normaliza texto para búsquedas insensibles a mayúsculas, tildes y caracteres especiales (usa NFD + eliminación de tilde `.normalize("NFD").replace(/[\u0300-\u036f]/g, "")`). Deja el texto en minúsculas sin acentos para comparaciones flexibles.
  - `escapeHTML(text)`: Escapa texto para evitar inyección HTML/JS al insertar en innerHTML. Reemplaza `&`, `<`, `>`, `"`, `'` por sus entidades HTML (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`).
  - `initBiblioteca()`: Inicializa la pestaña Biblioteca: enlaza eventos de selectores de archivo, tipos, búsqueda y limpieza. Configura listeners `change` con `data-bound` para evitar duplicados. Ajusta el atributo `accept` del input de archivo según el tipo seleccionado (`texto`/`texto_plano`/`letra`/`ultrastar_txt` → `.txt`; otro tipo → `audio/*,.mp3,.wav,.ogg,.webm,.m4a,.mp4`).
  - `getAllLibraryItemsFromSupabase()`: Obtiene TODO el catálogo desde Supabase (paginación de 500 items por página). Usa cache caliente (`libraryCache`); si hay una petición en vuelo, todas las llamadas esperan la misma promesa (`libraryCachePromise`). Una respuesta vieja que llegue tarde se descarta si su secuencia no coincide con la actual (`libraryFetchSeq`), evitando que datos obsoletos reemplacen al UI actual.
  - `proyectarItemListaBiblioteca(item)`: Proyecta un item completo traído de Supabase a solo las columnas necesarias para la lista (id, name, type, file_path, file_url, metadata, fechas, flags). Si el item tiene `audioBlob`, lo incluye en la salida.
  - `proyectarListaBiblioteca(items)`: Mapea un array de items completos al formato de lista ligera (solo columnas de lista, sin lyrics/transcripción/textoPlano). Usa `proyectarItemListaBiblioteca` internamente.
  - `getLibraryListItemsFromSupabase()`: Obtiene solo la lista ligera (sin lyrics/transcripción/textoPlano). Usa cache propio (`libraryListCache`). Si no hay cache, consulta a Supabase y almacena en `libraryListPromise` con secuencia `libraryListFetchSeq` para evitar carreras. El cache ligero no incluye campos pesados, solo columnas de lista. Se usa para llenar selectores y renderizar la cuadrícula.
  - `updateLibraryItemsFromSupabase(id, changes)`: Actualiza un registro en Supabase y después invalida los caches (`invalidateLibraryCache()`) para que el UI se refresque. Retorna el registro actualizado.
  - `insertLibraryItemInSupabase(payload = {})`: Inserta un nuevo registro en `library` sin volver a subir audio a R2 ni tocar el binario existente. Pensado para el karaoke generado en Estudio: reutiliza el `file_url/file_path` de la pista y deja intactas las filas originales de pista/voz/texto. No sanitiza el nombre ni compensa R2; solo arma la fila, inserta y devuelve el registro (o lanza error si Supabase falla).
  - `tieneAudioCompartidoEnBiblioteca(id, item)`: Verifica si otro registro en la biblioteca usa el mismo `file_path` o `file_url`. Si el audio está compartido, solo se borra el registro y se conserva el binario en R2. Si no hay audio (`file_path` nulo o `"null"`), retorna false.
  - `deleteLibraryItemsFromSupabase(id)`: Elimina un registro. Si el item tiene `file_path` (audio), primero verifica si otros lo comparten mediante `tieneAudioCompartidoEnBiblioteca`; si no, borra el binario de Cloudflare R2 primero para no dejar huérfanos. Si no tiene `file_path` (solo texto), solo borra el registro. Siempre invalida cache y re-renderiza la biblioteca.
  - `filtrarItemsPorTipo(items, type)`: Filtra items por tipo (`texto`, `letra`, `karaoke`, `pista`, `voz`, `grabacion`). Si type es `"texto"`/`"letra"`/`"letras"`, incluye `texto`, `letra` y `texto_plano` (no incluye `ultrastar_txt`). Otro tipo hace filtro exacto por `item.type === type`.
  - `getLibraryItemsByTypeFromSupabase(type)`: Obtiene items de un tipo específico. Soporta permisos flexibles: si type es `"texto"`/`"letra"`/`"letras"`, busca `type.eq.texto,type.eq.letra,type.eq.texto_plano` en una sola query. Devuelve siempre forma de LISTA (sin lyrics/transcripción/textoPlano). Si hay cache completo o ligero disponible, usa esos en lugar de consultar a Supabase.
  - `getLibraryItemsByIdFromSupabase(id)`: Obtiene un item completo por su ID. Primero busca en `libraryCache`; si no está, consulta a Supabase con `maybeSingle()` (para manejar IDs borrados con grace, lanzando error controlado en lugar de crashear). Retorna `null` si el ID no existe (registro fue eliminado).
  - `saveLibraryItemToSupabase({ name, type, blob, transcription = [], metadata = {} })`: Sube un blob a Cloudflare R2 mediante `window.CloudflareStorage.uploadFileToCloudflare()` y después inserta el registro en Supabase. Maneja el nombre de archivo seguro (quita extensiones previas, normaliza NFD, quita tilde, reemplaza caracteres inválidos por `_`). Si el insert falla después de subir a R2, compensa borrando el binario de R2 para evitar huérfanos. Valida que `window.CloudflareStorage` esté disponible; si no lo está, devuelve `{ ok: false, error }` (no lanza) y `saveToLibrary()` debe propagar el fallo. Retorna el registro insertado en el caso exitoso.
  - `saveToLibrary(blob, options = {})`: Envoltorio superior que llama a `saveLibraryItemToSupabase` y, tras éxito, llama a `renderLibrary` y retorna `{ ok: true, item }`; si el blob no existe, falta `window.CloudflareStorage` o falla Supabase/R2, retorna `{ ok: false, error }` y muestra toast de error. Nunca declara éxito con un resultado `{ ok: false }` del nivel inferior.
  - `renderLibrary(filter = "todos")`: Renderiza la cuadrícula de la biblioteca en `#libraryList`. Aplica el filtro activo, muestra el contador `#libraryCount`, y gestiona el buscador (`#librarySearchInput`). Cada tarjeta incluye botones de acción (play, pause, stop, download, delete, y botón rosa "Cantar" para karaokes sincronizados). Vuelve a enlazar eventos tras renderizar (`asignarEventosBiblioteca`). Gestiona visualmente los botones activos de carpeta (`folder-btn` activo/inactivo).
  - `asignarEventosBiblioteca(filter)`: Vuelve a enlazar los event listeners de los botones recién creados (eliminar, play, pause, stop, download, y el botón rosa "Cantar"). Cada listener usa `e.stopPropagation()` y llama a la función correspondiente. Los handlers de delete se conectan a `confirmDialog` para confirmación segura con mensaje "¿Seguro que quieres eliminar este archivo? Si ningún otro elemento usa el mismo audio, también se borrará de R2."
  - `deleteLibraryItem(id, currentFilter = 'todos')`: Elimina un item pasando por el flujo completo: llama a `deleteLibraryItemsFromSupabase(id)`, luego a `renderLibrary(currentFilter)`. Muestra toast con error si falla.
  - `playLibraryItem(item)`: Reproduce el audio de un item con `new Audio()` (fuera del DOM) y lo registra con `registerAudio()`. Si ya hay otro sonando, lo detiene primero y marca ESE elemento con `_ignoreNextError = true` antes de pausar y limpiar `src` (así el error falso del navegador no se confunde con un fallo real ni afecta a otros reproductores). Añade listeners `ended` y `error`; ambos dan de baja el elemento con `unregisterAudio()`. Si `play()` se rechaza, limpia el audio y el estado `libraryAudioPlayer` / `libraryPlayingItemId`.
  - `pauseLibraryAudio(options)`: Pausa el audio actualmente en reproducción. Acepta `{ silent: true }` (o un booleano) para no mostrar el toast cuando la llama `cleanupTab()`.
  - `stopLibraryAudio(options)`: Detiene y resetea el audio en reproducción, lo da de baja del registro y limpia `libraryAudioPlayer` / `libraryPlayingItemId`. Usa la marca por instancia `_ignoreNextError` en lugar de un flag global y acepta `{ silent: true }` para la limpieza silenciosa al salir de la pestaña.
  - `downloadLibraryItem(item)`: Crea un `<a>` temporal con `href` al audio URL y simula un clic para descargar el audio del item. Usa `item.name` o `"audio"` como nombre de archivo por defecto.
  - `saveManualFileToLibrary()`: Maneja el upload manual desde el input `<file>` en la pestaña Biblioteca. Agrupa archivos por tipo (texto vs audio), valida tamaño (< 100 MB) y extensión (texto: `.txt`; audio: `mp3`, `wav`, `ogg`, `webm`, `m4a`, `mp4`). Muestra la lista de archivos seleccionados, habilita el selector de tipo y la barra de progreso. Sube cada archivo a Cloudflare R2 mediante `window.CloudflareStorage.saveLibraryItemToCloudflare()`, inserta el registro en Supabase, invalida el cache, y realiza auto-carga en Estudio si procede (`autoLoadSelectedInEstudio` desde `estudio.js`). Muestra progreso en pantalla (`uploadProgressContainer`, `uploadProgressBar`, `uploadProgressText`). Al terminar, re-renderiza la biblioteca y muestra toast de éxito o warning por archivo fallido.
  - `validateFilesForUpload(files, type)`: Valida archivos antes de subirlos. Para texto: debe ser `.txt`. Para audio: formatos soportados (`audio/mpeg`, `audio/wav`, `audio/ogg`, `audio/webm`, `audio/mp4`, `audio/m4a`, `audio/mp3`, `audio/x-wav`). Tope de 100 MB (`100 * 1024 * 1024` bytes). Retorna `{ valid, error }` o `{ valid: true }`.
  - `handleFileSelection(e)`: Maneja el cambio en el input `libraryFileInput`. Muestra la lista de archivos seleccionados, habilita el selector de tipo (`libraryFileType`) y la barra de progreso. Limpia la lista anterior y crea elementos visuales para cada archivo.
  - `addFileToUploadList(container, fileName, status, index)`: Añade un elemento visual a `#uploadFilesList` para cada archivo en upload manual. Si por alguna razón el elemento no existe en la vista previa previa, lo añade de respaldo. No duplica elementos porque `handleFileSelection` ya limpia el contenedor al inicio.
  - `updateFileStatus(fileName, status, errorMsg, index)`: Actualiza el texto del estado (`✅ Listo`, `⏳ Subiendo...`, `⚠️ error`) de un archivo específico en la lista de upload. Busca el elemento por `id = file-${index}-${nombreSanitizado}` y actualiza la clase CSS y el texto.
  - `setBarraIndeterminada(activa)`: Alterna la clase `.indeterminada` en `#uploadProgressBar` para mostrar una animación indeterminada durante uploads largos (cuando no se conoce el porcentaje por byte). La clase CSS tiene animación `animation: barra-indeterminada 1s infinite`.
  - `updateUploadProgress(uploaded, total, message)`: Actualiza la barra y el texto de progreso (`${uploaded}/${total}` o mensaje personalizado). Calcula el porcentaje `Math.round((uploaded / total) * 100)` y fija el ancho de la barra.
  - `showStatus(message, type)`: Muestra/oculta el mensaje en `#uploadStatus` con auto-ocultado (4 s) para mensajes de tipo `"success"`. Limpia cualquier timer previo (`clearTimeout(window.__uploadStatusTimer)`) antes de establecer el nuevo. Para tipos `"ok"`/`"warning"`/`"error"`, no auto-oculta (solo para `"success"`).
  - `enviarAlMonitorKaraoke(karaokeItem)`: Importa y ejecuta `loadKaraokeSong` desde `karaoke.js?v=18`, pasando el ID del karaoke. Luego marca `dataset.loadedId` en el track y cambia el selector `#karaokeTrackSelect`. Finalmente invoca `window.showTab("karaoke")` para navegar a la pestaña karaoke. Este es el puente principal entre Biblioteca y Karaoke. Importa `loadKaraokeSong` dinámicamente (evita duplicar listeners que ocurrirían si se importara `script.js` pelado).
  - `clearUploadSelection()`: Reinicia totalmente la interfaz de upload manual: resetea el input de archivo (`fileInput.value = ""`), la barra de progreso (`width: 0%`, quita clase `.indeterminada`), la lista de archivos (`uploadFilesList.innerHTML = ""`), los botones (`saveBtn.disabled = false`, `clearBtn.style.display = "none"`), los estilos y los datos (`typeSelect.value = "pista"`, `chosenText.textContent = "Ningún archivo seleccionado"`). Oculta `#uploadProgressContainer` después de 4000 ms mediante `setTimeout`.
  - `parsearSyncTxt(texto)`: Parsea un archivo en formato UltraStar `.sync.txt`. Ignora comentarios (`#`), cambia de parte (`P1`, `P2`, `DUO`), gestiona separadores de línea (`-`) y lee marcas de tiempo en décimas de segundo (`: start dur pitch palabra`). Devuelve `{ segmentos, textoPlano, gapOffsetMs }`. El GAP (`#GAP:xxxxx`) se suma a todos los tiempos así las letras no empiezan en t=0. Cada segmento tiene `parte`, `start`, `end`, `text`, y `words[]` con `id` y `renglon`.
  - `aplicarGap(tiempoS)`: Suma `gapOffsetS` (en segundos) a un tiempo, usado internamente después de parsear `#GAP`. Cada tiempo devuelto por `parsearSyncTxt` ya incluye este offset sumado.
  - `finalizarLinea()`: Cierra el renglón actual: si hay palabras acumuladas, las empuja a `segmentos` con sus tiempos y IDs, y reinicia acumuladores. Llama al finalizar el bucle de parsing y al encontrar `E` (fin de archivo).
  - `importCatalog()`: Importa un catálogo local definido en `karaoke-catalog/catalog.json` mostrando un preview seleccional antes de subir. Muestra todas las canciones con preview de audio, indicador de duplicados y casillas de selección. El usuario elige qué canciones importar y confirma. Las canciones seleccionadas siguen el flujo habitual: subida a Cloudflare R2, inserción en Supabase con lyrics y sincronización, y re-renderizado de la biblioteca. Evita duplicados verificando `file_path`/`file_url`/`metadata.id` previos. Al terminar, llama a `invalidateLibraryCache()` (cachés de módulo, no `window.*`) y ejecuta `await renderLibrary("todos")` para que las canciones nuevas aparezcan sin recargar. Muestra un resumen con `toast`.
- **DOM IDs utilizados extensamente:** `#libraryCount`, `#uploadProgressText`, `#uploadProgressBar`, `#uploadStatus`, `#karaokeTrack`, `#karaokeTrackSelect`, `#libraryFileInput`, `#uploadProgressContainer`, `#uploadFilesList`, `#saveLibraryFileBtn`, `#clearUploadBtn`, `#uploadOptions`, `#libraryFileType`, `#libraryFileChosenText`, `.folder-btn`, `.library-item`, `.play-library-btn`, `.pause-library-btn`, `.stop-library-btn`, `.download-library-btn`, `.delete-library-btn`, `.send-to-monitor-btn`.
- **Variables Globales y Estado Interno:**
  - `db`: Instancia de Supabase (null hasta que `initSupabase()` la carga).
  - `librarySearchText`: Texto actual del buscador.
  - `libraryCurrentFilter`: Filtro activo (`"todos"`, `"karaoke"`, `"letras"`, `"voz"`, etc.).
  - `libraryRenderSeq`, `libraryFetchSeq`, `libraryListFetchSeq`: Tokens de secuencia para evitar carreras entre renders y fetches concurrentes. Cada operación incrementa su secuencia (`+1`). Almacena resultados en variables de módulo; una respuesta vieja que llegue tarde se descarta si su secuencia no coincide con la actual, evitando que datos obsoletos reemplacen al UI actual.
  - `libraryCache`, `libraryCachePromise`: Cache completo (items con lyrics/transcripción/textoPlano). Solo lo usan operaciones pesadas: reprocesar, backups, auditoría y operaciones que necesitan el contenido.
  - `libraryListCache`, `libraryListPromise`: Cache ligero (solo columnas de lista). Usado por `renderLibrary` y para llenar los selectores, sin descargar los campos pesados.
  - `libraryAudioPlayer`, `libraryPlayingItemId`: Control de reproducción en curso. `libraryAudioPlayer` es el elemento `<audio>` actual; `libraryPlayingItemId` su ID.
  - `_ignoreNextError` (propiedad de cada elemento): Marca por instancia para ignorar el error falso que lanza el navegador al vaciar `src`; sustituye al antiguo flag global `libraryStoppingIntencionalmente`.
- **Mecanismo de Cache y Secuencias:**
  - Cada operación de fetch (total, lista, detalle) incrementa su respectiva secuencia (`+1`). Almacena resultados en variables de módulo. Una respuesta vieja que llegue tarde se descarta si su secuencia no coincide con la actual, evitando que datos obsoletos reemplacen al UI actual. Esto afecta a `getAllLibraryItemsFromSupabase`, `getLibraryListItemsFromSupabase`, y `renderLibrary`. Los tokens previenen condiciones de carrera al teclear rápido o cambiar de pestaña.
- **Interacción con R2 y Supabase:**
  - Todo upload a Cloudflare R2 se hace mediante `window.CloudflareStorage.xxx()` (CDN inyectado en `index.html`). Los blobs se suben con nombre seguro (normalización, extensión por MIME).
  - Los registros en Supabase incluyen `file_path` (la key en R2) y `file_url` (URL pública). La función `saveToLibrary` es la fachada pública que combina ambas operaciones y retorna un objeto estructurado.
  - La validación de archivos (`validateFilesForUpload`) se hace en el cliente antes de subir, con tope de 100 MB alineado con el worker de Cloudflare (`cloudflare-worker.js` rechaza con 413 a partir de 100 MB).
  - En la ruta `saveToLibrary` → `saveLibraryItemToSupabase` los blobs se suben con nombre limpio (NFD, sin tildes, `[^a-zA-Z0-9_]` → `_`, `_+` → `_`) + extensión por MIME (`wav`, `mp3`, `webm`, `ogg`, `m4a`, `bin`). La subida manual (`saveManualFileToLibrary` → `saveLibraryItemToCloudflare`) usa otro sanitizador: `[^a-zA-Z0-9_\s-]`, que conserva espacios y guiones.

- **Flujo de Upload Manual:**
  1. Input `<file>` → `handleFileSelection` muestra la lista y habilita controles.
  2. Usuario selecciona tipo (`libraryFileType`), se ajusta el accept del input.
  3. Se pulsa "Guardar en la nube" → `saveManualFileToLibrary`.
  4. Se valida tipo y tamaño (`validateFilesForUpload`).
  5. Para cada archivo: se lee el contenido (texto con `file.text()` o se usa como-is para audio), se sube a R2 con nombre seguro.
  6. `updateFileStatus` muestra `⏳ Subiendo...` por archivo.
  7. Subida a R2 mediante `window.CloudflareStorage.saveLibraryItemToCloudflare()`.
  8. `invalidateLibraryCache()` para que el UI vea el nuevo ítem.
  9. `updateFileStatus` muestra `✅ Listo` por archivo.
  10. Auto-carga en Estudio si procede (`autoLoadSelectedInEstudio(type, id)`).
  11. Al finalizar todos los archivos: `renderLibrary("todos")` y toast resumen.
  12. Si algunos fallaron: muestra cuántos y cuáles (toast con warning).

- **Flujo de Eliminación:**
  1. `deleteLibraryItem(id, filter)` → `deleteLibraryItemsFromSupabase(id)`.
  2. Si el item tiene `file_path`: se verifica si otros lo comparten (`tieneAudioCompartidoEnBiblioteca`). Si lo comparten, solo se borra el registro y se conserva el binario en R2. Si no hay otros, se borra el binario de R2 primero.
  3. Si no tiene `file_path` (solo texto): solo se borra el registro en Supabase.
  4. Siempre: `invalidateLibraryCache()` y `renderLibrary(currentFilter)`.

- **Flujo de Auditoría y Reprocesado:**
  - `convertirKaraokesLineaAPalabraExistentes()` y `auditarYCorregirKaraokesExistentes()` están exportadas y se invocan desde `script.js` mediante `#convertirKaraokesLineaAPalabraBtn` y `#auditarKaraokesExistentesBtn`. `descargarBackupKaraokesExistentes()`, `reprocesarKaraokesExistentes()` y `restaurarBackupKaraokes()` también están exportadas, pero hoy no tienen botón en la UI: se consideran flujo legacy disponible para uso programático.
  - **Re-filtrado de karaokes antiguos:** la tarjeta "Convertir karaokes existentes" incluye la casilla `#reprocesarKaraokesPalabraChk`. Marcada, `convertirKaraokesLineaAPalabraExistentes()` añade al plan los karaokes que ya estaban en modo Palabra (`tapModeStyle: "palabra"`), que antes quedaban excluidos: sus palabras se vuelven a repartir sobre el tramo cantado con `segmentarLineaPorValles()` (el filtro actual), conservando texto, renglón y parte, y se vuelven a detectar los pitches con la voz. Sin marcar, el flujo se limita a los karaokes en modo Línea o sin modo definido. Los karaokes con tiempos inválidos (más del 50 % de palabras en `start = 0`) se siguen omitiendo con el aviso "requiere re-sincronizar", porque sin taps previos no se puede reconstruir dónde empieza cada línea.

- **Integración con Karaoke y Estudio:**
  - `enviarAlMonitorKaraoke` es el puente principal: carga la canción en el monitor, selecciona el track y navega a la pestaña karaoke. Importa `loadKaraokeSong` desde `karaoke.js` de forma dinámica (evita importar `script.js` pelado para duplicar listeners).

## modules/cambiar-tono.js
- **Propósito:** Módulo modulador de frecuencia por semitonos para archivos de audio decodificados. Permite al usuario cargar un archivo karaoke desde la biblioteca, cambiar su tono (pitch shifting) usando AudioWorklet (phase vocoder Laroche-Dolson validado), y reproducir el resultado en tiempo real o renderizarlo offline para guardarlo en la nube. El módulo tiene dos modos: reproducción en tiempo real mediante AudioWorkletNode conectado al destino de audio, y renderizado offline usando OfflineAudioContext para generar un nuevo buffer WAV que luego se sube a Cloudflare R2/Supabase. Incluye mecanismo de token de sesión (`pitchRenderSession`) para evitar condiciones de carrera cuando el usuario cambia de pestaña o cierra el módulo a mitad de operación. Todas las funciones asíncronas validan el token de sesión antes de proceder, abortando silenciosamente si el contexto fue destruido.

- **Imports:** `./utils.js` (función `$` para selector DOM), `./biblioteca.js?v=4` (funciones `getLibraryItemsByTypeFromSupabase`, `getLibraryItemsByIdFromSupabase`, `renderLibrary`, `invalidateLibraryCache`), `./karaoke.js?v=18` (función `loadKaraokeSong`), `./worklets.js?v=5` (función `loadPitchShifterProcessor` idempotente), `./audio-controller.js` (función `getAudioController` para encodeWav).

- **Exports y Funciones Principales:**
  - `initCambiarTono()`: Inicializa el módulo. Une event listeners a los selectores de tono (`pitchSemitones`, `pitchUpSelect`, `pitchDownSelect`) y ejecuta `onPitchSelectsChange()` al iniciar. Compatibilidad con UI anterior de dos selectores (ya retirada).
  - `destroyCambiarTono()`: Limpia todo el estado: cierra el `pitchAudioContext`, limpia todas las nodos y variables (`pitchAudioBuffer`, `pitchSelectedItem`, `pitchWorkletNode`, `pitchSourceNode`, `pitchGainNode`, `pitchIsPlaying`), y remueve handlers del DOM. Incrementa `pitchRenderSession` como token anti-zombi.
  - `getNetSemitones()`: Lee el selector único `pitchSemitones` (valor -12 a +12), o falla a los selectores viejos `pitchUpSelect`/`pitchDownSelect` por compatibilidad. Suma `up - down` y limita al rango [-12, 12].
  - `getPitchRatio()`: Retorna `Math.pow(2, netSemitones / 12)` — la razón de pitch para el phase vocoder.
  - `onPitchSelectsChange()`: Actualiza el display `pitchCurrentDisplay` con el cambio actual (ej. "+2 semitonos"). Si existe `pitchWorkletNode` y `pitchAudioContext`, actualiza el parámetro `pitchRatio` en tiempo real usando `setValueAtTime`.
  - `loadPitchKaraokeOptions()`: Llena el selector `pitchKaraokeSelect` con items traídos de Supabase (`type: "karaoke"`). Si no hay items, muestra opción "No hay archivos karaoke guardados".
  - `loadSelectedPitchKaraoke()`: Carga y decodifica el audio seleccionado en el selector. Flujo: obtiene item de Supabase → fetch del audioUrl → decodeAudioData → guarda en `pitchAudioBuffer`. Valida token de sesión en cada paso. Habilita botones de Play y Save tras carga exitosa. También precarga el pitch-shifter worklet (`loadPitchShifterProcessor`). Emite alertas en caso de error (archivo sin audio, decode fallido).
  - `audioWorkletNoSoportado()`: Chequea si el navegador soporta AudioWorklet (`typeof window.AudioWorkletNode !== "undefined"` y `"audioWorklet" in (window.AudioContext || window.webkitAudioContext).prototype`). Si no, muestra alerta explicando que se necesita Chrome/Edge/Firefox reciente. Retorna bool.
  - `playPitchShifted()`: Reproduce el audio cargado con pitch modificado en tiempo real. Flujo: crea/new AudioContext → `stopPitchShifted()` para limpiar estado anterior → `loadPitchShifterProcessor(pitchAudioContext)` → crea `BufferSource`, `AudioWorkletNode` "pitch-shifter-processor", parámetro `pitchRatio` establecido con `getPitchRatio()`, cadena de nodos: `source → worklet → gain → destination`. Reanuda el contexto si está suspended. Manejo de `pitchStartPending` para evitar doble arranque. Usa token de sesión. En `finally`, resetea `pitchStartPending`.
  - `stopPitchShifted()`: Detiene la reproducción: desconecta y nullifica `pitchSourceNode`, `pitchWorkletNode`, `pitchGainNode`. Suspende el `pitchAudioContext` si estaba running. Retoma `pitchIsPlaying = false`. Actualiza display `pitchPlayStatus`.
  - `audioBufferToWavBlob(buffer)`: Codifica un AudioBuffer a Blob WAV. Solo usa como máximo 2 canales (mono o estéreo). Construye header WAV manual (44 bytes) y convierte muesturas a enteros PCM16. Comentario T3: "el resto del pipeline (exportStereoWav/encodeWav) trabaja a 2 canales máximo. Un WAV 5.1 se guardaba con 6 canales y luego no encajaba".
  - `savePitchShiftedToLibrary()`: Guarda el audio con tono cambiado a la nube. Flujo: obtiene semitonos → valida que `pitchAudioBuffer` exista → valida `|semitones| < 0.5` (bypass: usa buffer original sin procesar) o valida duración mínima (`audioBuffer.length > latencySamples`, 2176 muestras) y aborta con mensaje claro si es demasiado corta antes de ejecutar el render → ejecuta `renderPitchShiftOffline(pitchAudioBuffer, semitones, onProgress)` con progreso real. Valida token de sesión después del render. Codifica a WAV usando `getAudioController().encodeWavToBlob()` (worker) o fallback local `audioBufferToWavBlob()`. Sube a Cloudflare R2 mediante `window.CloudflareStorage.saveLibraryItemToCloudflare()` con metadatos incluyendo `pitchShiftedSemitones` y `isModifiedTono`. Invalida library cache tras éxito. Muestra toast y alert de éxito. Vuelve a renderizar biblioteca y recargar opciones de pitch.
  - `sendPitchShiftedToKaraokeMonitor()`: Envía el último archivo guardado al monitor karaoke. Usa `loadKaraokeSong(pitchLastSavedId)`, marca `dataset.loadedId` en `#karaokeTrack` y selecciona el track en `#karaokeTrackSelect`. Muestra alert con instrucciones para ir a la pestaña karaoke y grabar.
  - `renderPitchShiftOffline(audioBuffer, semitones, onProgress)`: Renderizado offline usando OfflineAudioContext y el pitch-shifter worklet. Flujo: valida duración mínima (`audioBuffer.length > latencySamples`, 2176 muestras; si es menor o igual, muestra alerta en español y aborta con error controlado) → valida soporte AudioWorklet → calcula ratio = `Math.pow(2, semitones/12)` → `latencySamples = 2048 + 128` (tamaño FFT + margen) → crea `OfflineAudioContext` → carga `loadPitchShifterProcessor(offlineCtx)` → crea `BufferSource` con audioBuffer → crea `AudioWorkletNode` "pitch-shifter-processor" → setea `pitchRatio` → `source → worklet → offlineCtx.destination` → `source.start()` → programa `suspend()` en intervalos para reportar progreso vía `onProgress` (10 steps uniformes) → `offlineCtx.startRendering()` → `trimAudioBufferFront(rendered, latencySamples)` para recortar el prefijo de silencio causado por la latencia del STFT. Retorna el buffer recortado.
  - `trimAudioBufferFront(buffer, skip)`: Helper privado. Si `skip >= buffer.length`, lanza error "Audio demasiado corto para el cambio de tono". Crea un nuevo `AudioBuffer` con `length = buffer.length - skip`, copia canales saltando las primeras `skip` muestras. Retorna el buffer truncado.

- **Variables de Estado Interno:**
  - `pitchAudioContext`: `AudioContext` actual (o `webkitAudioContext`). Puede ser null/cerrado y se recrea según necesidad.
  - `pitchAudioBuffer`: AudioBuffer decodificado cargado desde Biblioteca. Es el source para pitch shifting.
  - `pitchSelectedItem`: Registro del item de Supabase correspondiente al audio cargado.
  - `pitchWorkletNode`: `AudioWorkletNode` "pitch-shifter-processor" instanciado en tiempo real o offline.
  - `pitchSourceNode`: `BufferSource` que reproduce `pitchAudioBuffer`.
  - `pitchGainNode`: `AudioGainNode` que termina la cadena antes del destination.
  - `pitchIsPlaying`: Bandera booleana si el audio está sonando actualmente.
  - `pitchStartPending`: Bandera para evitar doble arranque (dos clicks rápidos).
  - `pitchLastSavedId`: ID del último archivo guardado en nube (usado para `sendPitchShiftedToKaraokeMonitor`).
  - `pitchRenderSession`: Token anti-zombi incrementado en `destroyCambiarTono()`. Cada función asíncrona guarda una copia local (`sesion`, `sesionGuardado`) y la compara al final para abortar si el usuario cambió de pestaña.

- **Mecanismo de Token de Sesión (Anti-Zombi):**
  - Cada función asíncrona guarda `const sesion = pitchRenderSession` al inicio.
  - Antes de cualquier operación crítica (fetch, decode, render, encode, upload), compara `if (sesion !== pitchRenderSession) return; // abortar silenciosamente`.
  - `destroyCambiarTono()` incrementa `pitchRenderSession++` antes de limpiar contexto, por lo que cualquier operación pendiente que se ejecute después verá una secuencia distinta y abortará.
  - Esto previene que un contexto AudioContext destruido en una pestaña cause alertas o errores en otra pestaña, o que buffers zombi sigan sonando.

- **Integración con otros módulos:**
  - Usa `loadKaraokeSong` desde `karaoke.js` para enviar al monitor.
  - Usa `getAudioController().encodeWavToBlob()` para codificar WAV.
  - Usa `invalidateLibraryCache()` de biblioteca.js para refrescar UI tras guardar.
  - Usa `loadPitchShifterProcessor` desde `worklets.js` (mismo módulo idempotente que usa pitch-shifter-processor.js).
  - Usa funciones de Supabase desde `biblioteca.js` (getLibraryItemsByTypeFromSupabase, getLibraryItemsByIdFromSupabase).

- **IDs DOM utilizados extensamente:**
  - `#pitchSemitones`: selector de semitonos (-12 a +12).
  - `#pitchUpSelect`, `#pitchDownSelect`: selectores viejos (compatibilidad).
  - `#pitchCurrentDisplay`: display de texto del cambio actual.
  - `#pitchKaraokeSelect`: selector de lista de archivos karaoke de la biblioteca.
  - `#pitchLoadStatus`: texto de estado durante carga/decodificación.
  - `#pitchPlayBtn`: botón de reproducir/parar.
  - `#pitchPlayStatus`: texto de estado de reproducción.
  - `#pitchSaveBtn`: botón de guardar modificado en nube.
  - `#pitchSaveStatus`: texto de estado durante guardado.
  - `#pitchSaveName`: input de nombre para el archivo guardado.
  - `#pitchSendToKaraokeBtn`: botón de enviar al monitor karaoke.
  - `#pitchSaveError` / `#pitchLoadError`: elementos de error opcionales.

- **Flujo de Guardado (savePitchShiftedToLibrary):**
  1. Validar buffer y semitonos.
  2. Si `|semitones| < 0.5`: bypass, usa `pitchAudioBuffer` directo.
  3. Si no: `renderPitchShiftOffline()` con progreso en tiempo real.
  4. Token check post-render.
  5. `getAudioController().encodeWavToBlob(renderedBuffer)` → worker, fallback local.
  6. Token check post-encode.
  7. Subir a Cloudflare R2 con metadatos de pitchShiftedSemitones.
  8. Invalida cache y refrescar UI.
  9. Si cambió de pestaña, abortar silenciosamente sin refresh.

- **Flujo de Carga (loadSelectedPitchKaraoke):**
  1. Validar selección en selector.
  2. Fetch audioUrl desde Supabase.
  3. `decodeAudioData` del arrayBuffer.
  4. Guardar en `pitchAudioBuffer`, habilitar controles.
  5. Precargar worklet `loadPitchShifterProcessor`.
  6. Mostrar estado y habilitar Play/Save.


## modules/config.js
- **Propósito:** Gestor de preferencias de usuario, hardware de micrófonos y personalización visual. Administra la configuración de audio mono/dúo con vúmetros RMS en tiempo real, catálogo y carrusel 3D de avatares para los cantantes P1 y P2, persistencia en `localStorage`, temas globales de la app y escenarios de karaoke.
- **Imports:** `import { $, toast } from "./utils.js";`
- **Exports:**
  - `showSaveNotification()`: Notificación visual o toast de confirmación de guardado.
  - `applyAppTheme(theme)`: Aplica tema visual (`data-theme`) en `<html>` y `<body>`.
  - `saveSetting(key, element)`: Guarda un valor de input en `localStorage`.
  - `renderAppThemeGrid()`: Dibuja la cuadrícula de temas globales en `#themeGrid`.
  - `renderKaraokeThemeGrid()`: Dibuja la cuadrícula de escenarios en `#karaokeThemeGrid`.
  - `inicializarEscenarioDesdeMemoria()`: Carga y aplica el escenario guardado al monitor de karaoke.
  - `initSettings()`: Inicializa controles, selects de configuración, hardware de micrófonos y avatares.
  - `initializeAvatarSelector()`: Prepara pestañas y grillas de selección de avatares para P1 y P2.
  - `switchAvatarCategory(user, categoryKey)`: Cambia la categoría de avatares visible ("superheroes" o "personajes").
  - `renderAvatarGrid(user, categoryKey)`: Renderiza el carrusel/mazo 3D interactivo de avatares.
  - `selectAvatar(user, character)`: Persiste el avatar seleccionado y emite evento global.
  - `loadAvailableMics()`: Detecta y lista dispositivos de entrada de audio (`audioinput`).
  - `toggleMic2Visibility()`: Alterna la visibilidad del panel de Micrófono 2 según el modo (1 o 2 cantantes).
  - `getSelectedMicId(micNumber)`: Devuelve el deviceId seleccionado para Mic 1 o Mic 2.
  - `getMicCount()`: Devuelve `"1"` o `"2"` según la cantidad de cantantes configurada; karaoke lo usa para no abrir el mic 2 cuando Config está en 1 cantante.
  - `getPentagramTolerance()`: Retorna la tolerancia en semitonos para el pentagrama (fácil = ±3 semitonos).
  - `getDifficultyLevel()`: Retorna el nivel de tolerancia para el afinador (medio = 1).
  - `getDifficultyLevelLabel()`: Retorna la etiqueta de tolerancia del afinador ("Medio (±30¢)").
  - `saveMicSelection(micNumber)`: Guarda el micrófono seleccionado en `localStorage`.
  - `testMicrophone(micNumber)`: Inicia diagnóstico de nivel de micrófono en vivo mediante Web Audio API con vúmetro RMS.
  - `stopMicTest(micNumber, uiFeedback = false)`: Detiene la prueba de micrófono y libera AudioContext y MediaStream.
  - `destroyConfig()`: Limpia recursos y detiene pruebas de audio al salir de la pestaña Configuración.
  - `initConfig()`: Alias de compatibilidad que invoca `initSettings()`.
- **Globales y Eventos:**
  - `window.getAvatarForUser(user)`: Retorna `{ avatar, name, userName }` para el usuario indicado ("P1" o "P2").
  - Emite `CustomEvent("karaokeThemeChanged", { detail: { stageId } })`.
  - Emite `CustomEvent("avatarChanged", { detail: { user, avatar } })`.
- **Estructura Interna y Catálogos:**
  - `micTestState`: Estado por micrófono (1 y 2): `{ audioContext, stream, analyser, animationId, timeoutId }`.
  - `AVATAR_CATEGORIES`: 74 avatares divididos en:
    - `superheroes`: 27 avatares (Batman, Black Panther, Captain America, Cyclops, Deadpool, Flash, Gambit, Hulk, Iron Man, Jean Grey, Spider Man, Storm, Superman, Thor, Venom, Wonder Woman, Human Torch, Beast, Fantastic Four, Wolverine, Green Lantern, Grey, Magneto, Mysterio, Professor X, Avengers, X-Men).
    - `personajes`: 47 avatares (Anonymous, Baby Yoda, Bart, Brave, Brutus, Chucky, Cookie Monster, Darth Vader, Donald, Finn, Freddy, Genie, Groot, Harry, Hello Kitty, Homer, Jake, Jason, Joker, Lumpy Princess, Marceline, Money Dali, Morty, Neo, Pennywise, Popeye, Predator, R2-D2, Rick, Sonic, Stich, Stormtrooper, Super Mario, Walter, Bender, C-3PO, Cheburashka, Ice King, Knight Helmet, Martian, Mummy, Na'vi, Ninja Turtle, Olive Oyl, Princess Bubblegum, Woody Woodpecker, Yoda).
  - `APP_THEMES`: 4 temas de interfaz (`oscuro`, `claro`, `neon`, `otono`).
  - `KARAOKE_STAGES`: 6 escenarios (`theme-clasico`, `theme-moderno`, `theme-disco`, `theme-acustico`, `theme-fiesta`, `theme-retrowave`).
- **Funciones Internas y Detalle Técnico:**
  - `safeGetItem(key, fallback = null)` / `safeSetItem(key, value)`: Lectura y escritura segura en `localStorage` con captura de excepciones para modo incógnito.
  - `showSaveNotification()`: Busca el elemento `#saveNotification`; si no existe, emite `toast("Configuración guardada", "ok", 1600)`.
  - `applyAppTheme(theme)`: Aplica el tema seleccionado mediante `data-theme` en `<html>` y `<body>`, y actualiza el grid con `syncAppThemeCard()`.
  - `saveSetting(key, element)`: Guarda `element.value` en `localStorage` y muestra notificación.
  - `syncAppThemeCard(theme)`: Marca la tarjeta activa con `.active` y "✓ Activo" en `#themeGrid`.
  - `renderAppThemeGrid()`: Genera dinámicamente las tarjetas de `APP_THEMES` y sus previews en `#themeGrid` (idempotente mediante `data-rendered`).
  - `renderKaraokeThemeGrid()`: Genera las tarjetas de `KARAOKE_STAGES` en `#karaokeThemeGrid` con sus colores de fondo, línea y lírica.
  - `selectKaraokeStage(stageId)`: Guarda en `localStorage["karaokeTrain_stage"]`, actualiza tarjetas y emite `karaokeThemeChanged`.
  - `inicializarEscenarioDesdeMemoria()`: Recupera el escenario activo de `localStorage` y repinta la grid; el tema se aplica al canvas desde `karaoke.js` (no hay contenedor DOM de letras).
  - `initSettings()`: Inicializa selects (`#micCount`, `#difficultyLevel`, `#karaokeDifficultyLevel`, `#pentagramDifficulty`), carga micrófonos disponibles, temas, avatares y asocia eventos de navegación rápida `[data-go]` evitando duplicación.
  - `storageKeysForUser(user)`: Genera las claves `karaokeTrain_p1_avatar` / `name` o `p2`.
  - `getUserPrefix(user)`: Retorna `"P2"` o `"P1"`.
  - `initializeAvatarSelector()`: Construye los selectores de categorías y la grilla de avatares para P1 y P2.
  - `initializeAvatarUserTabs()`: Enlaza eventos de selección de pestañas de usuario e inputs de nombre con almacenamiento inmediato en `localStorage`.
  - `switchAvatarCategory(user, categoryKey)`: Cambia la pestaña de categoría y repinta el mazo de avatares del usuario.
  - `renderAvatarGrid(user, categoryKey)`: Construye un mazo/carrusel 3D interactivo (`.avatar-deck`) con tarjetas apiladas, escala/opacidad según distancia al índice activo y flechas de navegación izquierda/derecha.
  - `selectAvatar(user, character)`: Serializa el avatar en `localStorage` y llama a `notifyAvatarChange(user)`.
  - `loadAvatarFromStorage(user)`: Lee y valida el avatar guardado en `localStorage` contra las categorías disponibles.
  - `notifyAvatarChange(user)`: Emite el evento `CustomEvent("avatarChanged")` para refrescar los avatares en el monitor de karaoke.
  - `loadAvailableMics()`: Invoca `navigator.mediaDevices.enumerateDevices()`, filtra por `audioinput`, llena `#mic1Select` y `#mic2Select`, restaura la selección guardada y previene que Mic 1 y Mic 2 sean iguales por defecto si hay múltiples micrófonos.
  - `toggleMic2Visibility()`: Muestra u oculta `#mic2Group` según si el modo de cantantes es 1 o 2.
  - `getSelectedMicId(micNumber)`: Obtiene el `value` de `#mic1Select` o `#mic2Select`.
  - `getMicCount()`: Lee `#micCount` (o `karaokeTrain_micCount` como respaldo) y normaliza el resultado a `"1"` o `"2"`.
  - `getPentagramTolerance()`: Retorna 3 (semitonos de tolerancia del pentagrama).
  - `getDifficultyLevel()` / `getDifficultyLevelLabel()`: Retorna 1 / `"Medio (±30¢)"` (tolerancia del afinador).
  - `saveMicSelection(micNumber)`: Guarda el micrófono seleccionado en `localStorage` y avisa si se seleccionó el mismo dispositivo en ambos selectores.
  - `testMicrophone(micNumber)`: Detiene prueba previa, captura un token `micTestSeq[micNumber]` y solicita `getUserMedia` con las MISMAS constraints que karaoke `{ echoCancellation: false, noiseSuppression: false, autoGainControl: false }`. Tras cada `await` (permiso, re-enumeración y `resume()`) valida el token; si cambió (doble clic, Detener o salida de Config), detiene el stream local y cierra el contexto sin publicar nada. Con la sesión vigente re-enumera para obtener nombres reales, crea un `AudioContext`, aplica una ganancia ×3 de análisis (igual que la ruta de pitch de karaoke) y un `AnalyserNode` (`fftSize = 512`), y ejecuta un loop recursivo `draw()` con `requestAnimationFrame` que calcula el volumen RMS temporal (`rms * 220`, misma escala que el medidor de karaoke) y actualiza `#mic1LevelFill` o `#mic2LevelFill`. Se apaga automáticamente a los 5 segundos. `stopMicTest()` incrementa el token del micrófono y `destroyConfig()` invalida ambos al salir.
  - `stopMicTest(micNumber, uiFeedback = false)`: Cancela animación y timeout, detiene tracks del stream, cierra el `AudioContext`, resetea barras a 0% y texto a "Haz clic para probar".
  - `destroyConfig()`: Llama a `stopMicTest()` para cerrar micrófonos y contextos de audio al salir de la pestaña.
  - `initConfig()`: Reenvía a `initSettings()`.
- **Interacción con Audio / Storage / DOM:**
  - Audio: Crea `AudioContext` para análisis, `MediaStreamAudioSourceNode`, `GainNode` ×3 de calibración y `AnalyserNode` (`fftSize = 512`).
  - LocalStorage: Claves `karaokeTrain_theme`, `karaokeTrain_stage`, `karaokeTrain_micCount`, `karaokeTrain_difficulty`, `karaokeTrain_karaoke_difficulty`, `karaokeTrain_pentagram`, `karaokeTrain_mic1`, `karaokeTrain_mic2`, `karaokeTrain_p1_avatar`, `karaokeTrain_p1_name`, `karaokeTrain_p2_avatar`, `karaokeTrain_p2_name`.
  - DOM IDs: `#saveNotification`, `#themeGrid`, `#karaokeThemeGrid`, `#micCount`, `#difficultyLevel`, `#karaokeDifficultyLevel`, `#pentagramDifficulty`, `#refreshMicsBtn`, `#mic1Select`, `#mic2Select`, `#mic1LevelFill`, `#mic2LevelFill`, `#mic1Status`, `#mic2Status`, `#testMic1Btn`, `#testMic2Btn`, `#stopMic1TestBtn`, `#stopMic2TestBtn`, `#mic2Group`, `#avatarUserPanelP1`, `#avatarCategoryTabsP1`, `#avatarGridP1`, `#avatarUserPanelP2`, `#avatarCategoryTabsP2`, `#avatarGridP2`.

## modules/estudio.js
- **Propósito:** Módulo completo de sincronización de letras (Tap-Sync), segmentación de renglones e inyección a Supabase. Encapsula el estado del tap-sync en una clase `TapSyncManager` con persistencia en `localStorage`, y provee funciones para iniciar, grabar, deshacer, finalizar y convertir sesiones de línea a palabra. Además contiene todo el motor de procesamiento de audio: decodificación, detección de pitch por palabra, validación de tiempos, y generación de segmentos de karaoke con detección de partes (P1/P2/DUO).
- **Imports:** `./utils.js`, `./biblioteca.js?v=4`, `./afinador.js?v=1`, `./audio-controller.js`, `./karaoke.js?v=18`.
- **Estado y Variables Globales:**
  - `textSegments`: Array de segmentos de letra cargados/analizados.
  - `autoScrollEnabled`: Bandera para auto-desplazamiento del textarea al tap.
  - Carga de estudio: `studioTrackFileName`, `studioTrackBlob`, `studioTrackId`, `trackLoadSeq`, `selectedVoiceBlob`, `selectedVoiceId`, `selectedTextId`, `voiceLoadSeq`, `textLoadSeq`.
  - Variables del motor Tap-Sync: `tapSyncMode`, `tapSyncLines`, `tapSyncTimestamps`, `tapSyncCurrentIndex`, `currentTapPart`, `tapSyncParts`, `tapSyncSession`, `tapSyncModeType`, `tapSyncSource`.
  - `tapSyncManager`: Instancia de `TapSyncManager` que encapsula el estado y su persistencia en `localStorage` (clave `TAP_STORAGE_KEY = "karaokeTrain_tapSync"`).
  - `reprocesandoKaraokes`: Bandera para evitar reprocesos concurrentes del flujo legacy.
- **Clase TapSyncManager:** Encapsula todo el estado del tap-sync y su persistencia.
  - Constructor: inicializa todas las propiedades en falso/vacío.
  - `syncFromLegacy()` / `syncToLegacy()`: Sincroniza con las variables globales `tapSyncMode`, `tapSyncLines`, etc. para compatibilidad.
  - `saveToStorage()`: Ejecuta `syncFromLegacy()` y guarda en `localStorage` como JSON.
  - `loadFromStorage()`: Carga desde `localStorage`, actualiza variables legacy y devuelve `true` si hay datos y modo activo.
  - `clearStorage()`: Vacía `localStorage` y reinicia todas las variables a su estado inicial.
  - `undo()`: Quita el último timestamp y parte, decrementa el índice, y actualiza el player si hay uno activo.
  - `validateState()`: Devuelve `true` si hay sesión activa y timestamps.
  - `cancel()`: Cancela la sesión actual: marca `tapSyncMode = false`, incrementa `tapSyncSession`, para el player, remueve listeners de teclado y limpia `localStorage`.
  - `resume()`: Reanuda una sesión previa sin borrar progreso: activa `tapSyncMode`, muestra UI, reanuda el player y vuelve a agregar el listener de teclado.
  - `reattach()`: Vuelve a agregar el listener de teclado `handleTapSyncKeypress` en captura; si hay player pausado, lo reproduce.
  - `handleTapSyncKeypress(e)`: Fachada exportada del listener de teclado del Tap-Sync (`keydown` con `capture: true`). **Declarada como `export function handleTapSyncKeypress(e)`** (declaración de función con nombre), no como flecha reasignable: la referencia es estable de por vida, por lo que `document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true })` siempre limpia el listener previo antes de re-adjuntarlo en `resume()` / `reattach()` / `startTapSync()` / `cancelTapSync()`, garantizando que no se acumulen listeners duplicados al reanudar sesiones.
  - `recordTap()`: Si el modo está activo y no se han agotado las líneas, registra el tiempo actual del player, la parte (P1/P2/DUO) y avanza el índice. Si se completaron todas las líneas, llama automáticamente a `finish()`. Persiste en `localStorage` tras cada tap.
  - `updateTapSyncDisplay()`: Actualiza `#tapCurrentLine` y `#tapProgress` con el índice actual y el modo (líneas o palabras). Si `autoScrollEnabled`, scrollea el textarea `#lyricsText` para mantener la línea actual visible.
  - `setAutoScroll(enabled)`: Alterna `autoScrollEnabled` y retorna el nuevo valor.
  - `finish()`: Termina la sesión: `tapSyncMode = false`, guarda en `localStorage`, para el player, oculta UI y muestra el resultado. Retorna `true`.
  - `getTimestamps()`: Getter que devuelve `this.tapSyncTimestamps`.
  - `getState()`: Retorna un objeto `{ index, lineas, timestamps, parts, modo, activo }`.
- **Motor de Análisis de Pitch y Segmentación:**
  - `persistirTapSync()` / `restaurarTapSyncDesdeSession()` / `limpiarTapSyncSessionStorage()`: Funciones de conveniencia que delegan en `tapSyncManager` para compatibilidad con código legacy.
  - `deshacerUltimoTap()`: Llama a `tapSyncManager.undo()` y persiste; o fallback legacy que popa `tapSyncTimestamps`, ajusta el player y llama a `updateTapSyncDisplay()`.
  - `editarTiempoPalabraTap(indexPalabra, nuevoStart)`: Valida que haya modo activo, que el índice esté dentro de rango y que `nuevoStart` sea finito y no negativo; además exige que el tiempo quede entre la palabra anterior y la siguiente para evitar solapamientos. Reemplaza `tapSyncTimestamps[indexPalabra]` con `Number(nuevoStart)`; después invoca `validarYCorregirTiemposDelTapSync()`, que corre el validador centralizado `validarYCorregirTiempos` sobre el set completo y aplica las correcciones detectadas (orden desordenado, solapamientos, tiempos inválidos) antes de actualizar el display y persistir.
  - `refreshStudioChecklist()`: Actualiza la UI de checklist (`#checkPista`, `#checkVoz`, `#checkLetra`) mostrando ✅ o ⬜ según si hay pista (`studioTrackId`), voz (`selectedVoiceId`) o letra (`selectedTextId`) cargada.
  - `refreshStudioSelectors()`: Usa `Promise.allSettled` para cargar en paralelo `loadTrackOptionsInStudio()`, `loadVoiceOptionsInStudio()` y `loadTextOptionsInStudio()`. Advertencia en consola si alguno falla; ningún fallo debe bloquear a los demás.
  - `initEstudio()`: Punto de entrada al entrar al tab Estudio. Solo imprime un log y llama a `refreshStudioChecklist()`. No pobla los selectores (ese trabajo lo hace `script.js` tras el lazy-load) para evitar fetches dobles y condiciones de carrera.
  - `buildWordTimingFromSegment(seg)`: Si `seg.words` existe y tiene longitud, lo retorna tal cual. Si no, construye unos tiempos uniformes basados en `seg.start` y `seg.end`, computando duración entre palabras y rellenando objetos `{ word, start, end, pitch, note }`.
  - `splitSegmentsIntoKaraokeLines(segments, maxWordsPerLine = 6)`: Toma un array de segmentos y los parte en líneas de máximo `maxWordsPerLine` palabras. Cada nueva línea es un objeto con `start`, `end`, `text` (palabras unidas por espacio) y `words` (arreglo original).
  - `getMediaErrorDesc(code)`: Mapea códigos HTML5 (1-4) a descripciones de error (`MEDIA_ERR_ABORTED`, `NETWORK`, `DECODE`, `SRC_NOT_SUPPORTED`).
  - `loadTrackOptionsInStudio()`: Llena `<select id="studioTrackSelect">` con pistas desde Supabase (usando `getLibraryItemsByTypeFromSupabase("pista")`). Añade opción "No hay pistas guardadas" si el resultado está vacío.
  - `loadSelectedTrackFromLibraryStudio()`: Carga la pista seleccionada en `#player`. Decodifica el binario (usando `fetch` + `blob` si es URL, o directo si ya es Blob), crea `object URL` con `URL.createObjectURL()`, la guarda en `player.dataset.blobUrl` para poder revocar después, y actualiza `#studioStatus`. Marca `studioTrackId` y `studioTrackBlob`, y refresca la checklist.
  - `loadVoiceOptionsInStudio()`: Llena `<select id="voiceLibrarySelect">` con voces desde Supabase.
  - `loadSelectedVoiceFromLibrary()`: Carga la voz seleccionada en `#selectedVoicePlayer`. Igual que la pista, maneja `Blob` vs `string` URL, revoca object URLs anteriores y actualiza `#selectedVoiceStatus`. Si hay letra asociada (`item.textoPlano`), la carga en `#lyricsText`. Siempre llama a `cargarLetrasEnMonitor()`.
  - `loadTextOptionsInStudio()`: Llena `<select id="textLibrarySelect">` con textos desde Supabase.
  - `loadSelectedTextFromLibrary()`: Carga la letra seleccionada. Si el ítem tiene `lyrics` (array), los normaliza con `normalizeKaraokeSegments()`, los asigna a `textSegments`, y llama a `renderKaraokeLyrics(textSegments)`. Si tiene `textoPlano`, lo pone en `#lyricsText` y lo segmenta con `segmentarTextoPlano()`. Actualiza `#selectedTextStatus`. Llama a `refreshStudioChecklist()`.
  - `applyCorrectedLyrics()`: Obtiene el texto del área activa (`#lyricsText` o el fallback legacy `#text`), valida que haya un `selectedTextId`, y guarda la letra corregida en Supabase mediante `updateLibraryItemsFromSupabase(currentId, { name, textoPlano, lyrics: finalSegments })`. Genera también una versión formateada con saltos de línea según cambios de renglón (`renglon`) y la escribe en los campos `text` y `lyricsText`. Siempre actualiza `textSegments` y renderiza el monitor.
  - `segmentarTextoPlano(texto)`: Normaliza el texto (solo espacios horizontales, preservando saltos de línea `\r\n|\r|\n`). Divide por líneas y luego por palabras. Asigna `id` global (1, 2, 3...), `renglon` (número de renglón empezando en 1) y `time: 0` (marca de tiempo única para sincronización nativa). Retorna array de objetos `{ id, text, word, renglon, parte }`. Si no hay renglones definidos, distribuye las líneas automaticamente distinguiendo cambios de parte (P1/P2).
  - `isFiniteMidi(value)`: Valida que `value` sea un número MIDI finito (mayor que 0 y menor a 128).
  - `estimateWordWindowsFromLine(lineWords, lineStart, lineEnd)`: Dado un array de palabras y los límites de una línea, estima tiempos de palabra por proporcionalidad del largo de texto (`txt.length`). La última palabra absorbe el resto (`lineEnd - cursor`). Retorna array de objetos extendidos con `startTime`, `start`, `end`.
  - `decodeAudioBlobToMono(audioSource)`: Si `audioSource` es string (URL), la fetch, obtiene el `arrayBuffer`, crea un `AudioContext`, decodifica con `decodeAudioData`, y retorna `{ monoData, sampleRate }`. Para mono toma el canal 1 o promedia todos los canales. Cierra el contextos al finalizar.
  - `getMedianMidi(values)`: Filtra valores finitos de MIDI, los ordena y retorna la mediana. Si hay cantidad par, promedia los dos centrales; si impar, el central. Retorna `null` si no hay valores válidos.
  - `fillMissingMidis(words, fallbackMidi = 60)`: Para cada palabra, si ya tiene `midi` finito, la deja. Si no, busca hacia arriba y hacia abajo dentro del mismo renglón (`w.renglon`) un MIDI válido. Si no lo encuentra en el renglón, usa la mediana global (o `fallbackMidi = 60`). Retorna el array words modificado.
  - `frameRms(frame)`: Calcula el RMS cuadrático medio de un buffer de muestras. Ignora `NaN`/Infinito. Retorna `0` si no hay muestras finitas.
  - `framePeak(frame)`: Retorna el valor absoluto máximo en el buffer.
  - `boostQuietFrame(frame)`: Si el peak del buffer es < 0.002, retorna el buffer sin modificar. Si el RMS >= 0.006, retorna sin modificar (ya es suficientemente fuerte). Si el RMS está entre 0 y 0.006, aplica un gain de `0.05 / rms` (tope 8x) para subir ganancia solo a las señales débiles, evitando amplificar el ruido de fondo.
  - `pickWordPitchFrames(slice)`: Dado un slice de audio (mono), si su longitud <= `WORD_PITCH_FRAME_SIZE` (2048), retorna un solo frame boosteado. Si es más largo, analiza el 80% central del slice en pasos de `hop = span / steps` (máx 10 candidatos), calcula RMS de cada frame y retorna los candidatos con mayor RMS (máx 3), boosteados. Sirve para elegir los frames con más energía vocal y evitar silencios o consonantes iniciales.
  - `combineWordMidis(midis)`: Si hay 1 solo MIDI, lo retorna. Si hay 2, si están a ≤ 1 semitono (= ok), retorna la mediana; si están separados (≥ octava), usa el primero (evita promediados "extraños"). Si hay más de 2, retorna la mediana de todos.
  - `detectWordMidi(audioController, slice, sampleRate)`: Usa `pickWordPitchFrames` para obtener hasta 3 candidatos de frames. Para cada frame, llama a `audioController.detectPitch(slice, sampleRate)`. Si el resultado es número positivo dentro de rangos audibles (50-2000 Hz), convierte a MIDI con `frequencyToMidi` y lo valida con `isFiniteMidi`. Los MIDIs válidos se acumulan. Si ya tiene 2 y están a ≤ 1 semitono, corta temprano. Al final, combina los MIDIs con `combineWordMidis`.
  - `segmentarLineaPorValles(monoData, sampleRate, startLine, endLine, palabrasLinea, renglonNum, parte)`: Función unificada que resuelve en un solo punto el tramo realmente cantado y la segmentación por palabras (sustituye a la antigua `findLineVoicedSpan`, que quedó eliminada). **Tramo cantado:** frames de 2048 samples (hop 1024), RMS por frame y umbral robusto (percentil 90 de los RMS, `max(0.004, referencia * 0.03)`); devuelve `{ start, end }` con -80 ms al inicio y +120 ms al final, o `null` si no hay voz. **Cortes entre palabras:** dentro del tramo cantado usa frames de 512 samples (hop 256) y umbral `max(0.002, maxRms * 0.30)`; los bloques de frames por debajo del umbral son regiones de silencio y cada una es un candidato a corte (se puntúa por duración y limpieza, y el punto de corte es el frame más silencioso). Los (palabras - 1) cortes definitivos se eligen por programación dinámica, maximizando la calidad total y respetando una duración mínima por palabra (150 ms, relajada a 80/40 ms si no hay cortes suficientes). Si no hay silencios suficientes, el tramo se reparte dividiendo el segmento más largo. **Retorno:** `{ span, palabras }`, donde `palabras` es un array de `{ text, word, renglon, parte, start, end }` (texto y tiempo de cada palabra ya repartidos); si `palabrasLinea` llega vacío, `palabras` queda vacío y solo es útil el `span`.
  - `retimeWordsToSpan(words, spanStart, spanEnd):` Reparte las palabras existentes dentro de `[spanStart, spanEnd]`. Usa pesos por longitud de texto (`txt.length`), asegura una duración mínima por palabra (`minDuration = 0.05s`) y reparte el resto proporcionalmente. Garantiza que `end > start` y que el cursor no se pase del `spanEnd`. Modifica los objetos `w.start`, `w.end` in-place.
  - `retimeLinesToVoicedSpan(timedWords, monoData, sampleRate)`: Agrupa las palabras por renglón + parte (P1/P2 en dúo). Para cada grupo, si hay suficiente voz detectada (`segmentarLineaPorValles` retorna un `span` con duración > 30% del original y > 5% de diferencia con el original), aplica `retimeWordsToSpan` para ajustar los tiempos de palabra al tramo cantado. Si el span de voz es muy corto (< 30% o < 5%), no toca nada para no comprimir todas las palabras en un suspiro.
  - `analyzePitchForTimedWords(audioSource, timedWords, options = {})`: Punto de entrada principal para análisis de pitch. Si no hay `audioSource`, retorna `fillMissingMidis(timedWords.map(w => ({...w, midi: null})), 60)`. Si `options.trimLineSilence` es `true`, antes llama a `retimeLinesToVoicedSpan` para recortar cada línea al tramo cantado real. Decodifica el audio a mono (`decodeAudioBlobToMono`), crea un `audioController` (`getAudioController()`), y para cada palabra en `timedWords`, extrae el slice `[start, end]`, llama a `detectWordMidi` y acumula los resultados en `analyzedWords`. Retorna `fillMissingMidis(analyzedWords, 60)` al final.
  - `groupWordsToKaraokeSegments(words)`: Agrupa palabras por `renglon` (línea). Para cada línea, ordena por `start`. Valida que no se mezclen P1 y P2 en el mismo segmento (si `word.parte` cambia, cierra el segmento actual y comienza uno nuevo). Cada segmento tiene `start`, `end`, `text` (palabras unidas), `parte`, `renglon`, `midi` y `words` (arreglo detallado). Retorna array de segments.
  - `validarYCorregirTiempos(words, tolerancia = 0)`: Validación y corrección automática de tiempos de palabra. **Es iterativa**: repite los 8 pasos hasta que `problemas` quede vacío o se alcance un tope de 10 iteraciones. Pasos: 1) Detectar orden desordenado (start actual < start anterior - tolerancia) y reportar problema. 2) Ordenar palabras por `start` ascendente. 3) Corregir tiempos negativos a 0. 4) Corregir duración inválida (`end <= start + tolerancia`) poniendo `end = start + MIN_DUR (0.05s)`. 5) Solapamiento con la palabra anterior: `start = prevEnd`. 6) Solapamiento con la palabra siguiente: `end = nextStart`. 7) Duración mínima visible por palabra (0.2s): si `end - start < 0.2 - tolerancia`, corregir. 8) Gap mínimo entre palabras (0.05s): si `gap > tolerancia` y `gap < 0.05 - tolerancia`, ajustar `end` de la anterior **o `start` de la siguiente** (si reducir el `end` dejaría duración menor a 0.2s, se mueve el `start` de la siguiente en lugar de comprimir la actual, evitando el bucle entre "duración muy corta" y "gap muy pequeño"). Retorna `{ words: corregidas, problemas: Array<{palabra, problema, sugerencia}> }`.
  - `normalizarNombreCancion(nombre)`: Normaliza un nombre de canción: minúsculas, NFD (descomponer tilde), remueve tilde, quita extensión `.mp3/.wav` etc., reemplaza caracteres no alfanuméricos por espacio, trims.
  - `quitarSufijoStem(nombre)`: Intenta quitar sufijos comunes de stems/acapella/voz del nombre de la canción para obtener la base. Lista de sufijos: "voz principal", "lead vocals", "main vocals", etc. Bucle `while` que intenta quitar uno por uno; si la base resultante tiene ≥ 3 caracteres, la guarda; si no, continúa con el siguiente sufijo.
  - `puntuarVozParaKaraoke(karaokeName, vozName)`: Calcula un score de coincidencia entre el nombre de un karaoke y el de una voz. Si son idénticos, 100. Si después de quitar stems coinciden, 90. Si uno contiene al otro con ratio ≥ 0.4, score proporcional. Si no, usa índice Jaccard de tokens (palabras > 1 char o solo dígitos). Retorna score entero.
  - `metadataObjeto(item)`: Extrae el objeto `metadata` de un item. Si `item.metadata` ya es objeto, lo retorna. Si es string, intenta `JSON.parse`. Si falla o no es objeto, retorna `{}`.
  - `mismoArchivoFuente(karaoke, pista)`: Retorna `true` si ambos tienen el mismo `file_path` o `file_url`. Si solo uno tiene, retorna `false`.
  - `nombreKaraokeCoincide(nombreKaraoke, nombrePista)`: Retorna `true` si los nombres son idénticos o si el karaoke termina con `" - [KARAOKE]"`. Útil para emparejar viejo con nuevo.
  - `esKaraokeDerivado(karaoke)`: Retorna `true` si en `metadata.isModifiedTono === true` o si `pitchShiftedSemitones` es distinto de 0. Estos karaokes son "derivados" y no deben reutilizarse como base para crear otro karaoke.
  - `buscarKaraokeExistenteParaPista(allItems, { sourceTrackId, pista, name } = {})`: Busca si ya existe un karaoke en la biblioteca para una pista dada. Prioridad 1: coincidencia por `metadata.sourceTrackId`. Prioridad 2: items antiguos sin `sourceTrackId` pero mismo `file_path`/`file_url`. Prioridad 3: coincidencia por nombre si no hay audio identificable. Retorna el item existente o `null`.
  - `encontrarVozParaKaraoke(karaoke, voces)`: Busca la voz que mejor coincide con un karaoke. Primero intenta match directo por `karaoke.voiceRef` / `metadata.voiceRef` / `metadata.vocalSourceUrl`. Si no encuentra, usa `puntuarVozParaKaraoke` sobre todas las voces disponibles y retorna la de mayor score si este >= `REPROCESS_MATCH_MIN_SCORE (60)`.
  - `lyricsComoArray(value)`: Si `value` es array, lo retorna. Si es string, intenta `JSON.parse`. Si el resultado es array, lo retorna; si no, array vacío. Si no es string ni array, retorna `[]`.
  - `flattenKaraokeWords(lyrics)`: Convierte el formato de letras (puede ser lista plana de objetos `{word, text, start, end, midi, parte, renglon}` o segments con `.words[]`) a una lista plana normalizada de objetos con `{ id, text, word, renglon, parte, start, startTime, end, midi }`. Detecta si es lista plana (cada item tiene `.word/.text` pero NO `.words[]`) y la trata en consecuencia: si todos tienen renglon, usa ese; si no, distribuye por cambios de parte o tiempo > 1.5s. **Al final de la rama de segmentos ordena el array completo por `start` ascendente** para evitar que "orden desordenado" reaparezca solo por el orden en que vienen los segmentos guardados en Supabase.
  - `descargarBackupKaraokes(karaokes)`: Genera un archivo JSON de backup con fecha, total y lista de karaokes (id, name, lyrics, transcription, isSincronizada, isReadyKaraoke, tapModeStyle). Crea un `<a>` temporal, dispara download con nombre `karaokes_backup_<timestamp>.json`, y programa `revokeObjectURL` a los 60s.
  - `descargarBackupKaraokesExistentes()`: Obtiene todos los items de la biblioteca (`getAllLibraryItemsFromSupabase`), filtra los karaokes que tienen letras (`lyricsComoArray(it.lyrics).length > 0`) y llama a `descargarBackupKaraokes`. Flujo legacy: hoy no tiene botón en la UI.
  - `setReprocessStatus(text)`: Actualiza el texto en `#reprocessKaraokesStatus` si existe; ese ID no está en el HTML actual (flujo legacy). Los flujos activos de conversión y auditoría actualizan sus propios `#convertirKaraokesStats` / `#auditarKaraokesStats`.
  - `reprocesarKaraokesExistentes()`: Flujo completo de reprocesado de karaokes guardados (legacy: no tiene botón en la UI actual). 1) Obtiene todos los items y las voces. 2) Filtra los karaokes con letras. 3) Para cada uno, busca la voz emparejada (`encontrarVozParaKaraoke`). 4) Pregunta al usuario si quiere reprocesar los que tienen voz, y si los que no tienen voz deben intentar usar el audio del propio karaoke. 5) Pregunta si hacer backup antes. 6) Para cada karaoke procesable: decodifica las letras actuales (`flattenKaraokeWords`), valida que no tengan >50% de palabras con `start === 0` (tiempos inválidos que requieren re-sincronización). Si son procesables: llama a `analyzePitchForTimedWords` con la fuente de audio (voz preferida, o karaoke si está activado el flag). Aplica validación automática de tiempos (`validarYCorregirTiempos`). Si hay problemas, pregunta si corregir automáticamente. Agrupa en segmentos con `groupWordsToKaraokeSegments`. Actualiza el item en Supabase con nuevos `lyrics`, `transcription`, `isSincronizada: true`, `isReadyKaraoke: true`, y el nombre limpio (quitando "karaoke" al inicio/fin). Actualiza la UI con toast resumen.
  - `restaurarBackupKaraokes(file)`: Lee el JSON de un backup, valida que contenga `karaokes`, pide confirmación y restaura `lyrics`, `transcription`, `isSincronizada`, `isReadyKaraoke` y `tapModeStyle` con `updateLibraryItemsFromSupabase`. Al terminar refresca la biblioteca. Flujo legacy: no tiene botón en la UI actual.
  - `autoLoadSelectedInEstudio(type, id)`: Alias compatible con el flujo de Biblioteca. Si `type` es `"pista"`, recarga las opciones de pista y selecciona el ID. Si `"voz"`, lo mismo para voces. Si es tipo texto (`"texto"`, `"letra"`, etc.), lo mismo para letras. Usa `hasOptionValue(select, id)` para verificar que el option existe antes de setearlo.
  - `hasOptionValue(select, id)`: Retorna `true` si alguna option del select tiene `value` igual a `id`.
  - **Nota de alcance:** Los bloques de monitor, audio, preview, grabación, mezcla, normalización y seguridad del karaoke (de `drawKaraokeMonitor` a `syncKaraokeMonitor`, pasando por `buildMicConstraints`, `programarLoop`/`loop`, `stopKaraokeRecording`, etc.) **no son propios de `modules/estudio.js`**; pertenecen al motor karaoke en `modules/karaoke.js`. Se documentaron aquí de forma duplicada y se retiran en esta corrección (la auditoría ya recomendó reflejar esta exclusividad).

## modules/karaoke.js
- **Propósito:** Motor completo de karaoke de 2 micrófonos en tiempo real. Coordina la detección de pitch, grabación de voz, monitorización visual en canvas, mezcla de pistas y renderizado de letras sincronizadas. Provee la infraestructura para modo solitario y modo dúo (dos cantantes P1/P2 con avatares), así como el flujo de grabación → preview → mix → guardar en biblioteca. Todos los procesamientos de audio se hacen estáticamente (sin AGC) para evitar bombeo de nivel en la grabación.
- **Imports:** `import { $, toast, registerAudio, unregisterAudio } from "./utils.js"`; `import { getAudioController } from "./audio-controller.js"`; `import { loadVocalGateProcessor, createVocalGateNode } from "./worklets.js?v=5"`; `import { getSelectedMicId, getMicCount, getPentagramTolerance } from "./config.js?v=9"`; `import { midiToNoteName } from "./afinador.js?v=1"`; e imports internos (`./biblioteca.js?v=4`).
- **Estado y Variables Globales:** 
  - `textSegments`, `karaokeLoadedLyrics`: Letras sincronizadas actuales cargadas desde Supabase.
  - `pitchHistory`, `pitchHistoryP1`, `pitchHistoryP2`: Historial de detecciones de pitch por frame (ventana de ~2.2 s, ~400 entradas máx). Se limpian al detectar seek (>500ms salto en `currentTime`).
  - `karaokePitchP1`, `karaokePitchP2`, `smoothedPitchP1`, `smoothedPitchP2`: Pitch detectados y suavizados. El suavizado se aplica en MIDI (escala logarítmica, `PITCH_SMOOTH = 0.35`) para que graves y agudos respondan igual. `PITCH_HOLD_MS = 120` retiene el último valor durante consonantes y luego lo limpia; `lastValidPitchMs` guarda el último instante válido por voz.
  - `micLevels`: `{ mic1, mic2 }` con el RMS suavizado persistente de cada medidor. `PITCH_MIN_RMS`, `PITCH_TARGET_RMS`, `PITCH_MAX_BOOST`: parámetros de la ganancia adaptativa que solo se aplica a la copia de análisis de pitch.
  - `karaokeDuoSplitMode`: Bandera modo dúo (P1/P2 separados) o solitario.
  - `karaokeAudioController`: Singleton de `getAudioController()` compartido con afinador y otros consumidores (no se destruye).
  - `karaokeLoopSession`, `karaokeStartSession`, `karaokeStarting`: Tokens y bandera de inicio en vuelo para invalidar el bucle rAF, abortar arranques viejos (FIX #9, FIX #14) y bloquear el toggle de dúo mientras se abren los micrófonos.
  - `scoreData`: `{ P1: [], P2: [] }` puntaje de afinación por frase acumulado.
  - `avatarCache`, `avatarImageCache`: Cache de avatares P1/P2 (objeto `{avatar, name, userName}`).
  - `karaokeStageThemeCache`: Tema de escenario leído de `localStorage` al iniciar, cacheado para evitar lectura por frame (actualizado vía evento `karaokeThemeChanged`).
  - `karaokeLoadedItem`: Item de karaoke actualmente cargado desde Supabase.
  - `karaokeSelectedTrackBlob`, `karaokeSelectedTrackName`: Pista de audio seleccionada.
  - `previewCleanupSeq`: Secuencia para invalidar publicaciones de vista previa en vuelo.
  - `lastSongTime`: Timestamp anterior para detectar seeks en la pista.
  - `midiToYCache`: Map de funciones `midiToY` cacheadas por región (clave: `${pTop}|${pBottom}|${staffMin}|${staffMax}`).
- **Motor de Monitor y Visualización (Canvas `#karaokeCanvas`):**
  - `toggleKaraokeDuoSplitMode()`: Alterna modo dúo/solo. Bloquea el cambio si hay grabación activa, un inicio en vuelo (`karaokeStarting`) o recorders en marcha (evita perder la voz P2 y desincronizar analysers), actualiza botón UI, historial de pitch, resetea el suavizado y redibuja el monitor en `currentTime = 0`.
  - `obtenerPaleta(hue = 0)`: Retorna configuración de colores según tema activo (6 temas: theme-clasico, theme-moderno, theme-disco, theme-acustico, theme-fiesta, theme-retrowave). Cada tema define `fondo`, `lineas`, `etiquetas`, `barraFutura`, `bordeFuturo`, `tamanoTexto`.

  - `drawRegion(pTop, pBottom, pVal, pHist, filtro, etiqueta, paleta, currentTime, canvas, avatarBlockW, trailColor, tol)`: Función auxiliar que dibuja una región vertical del pentagrama. 
    - **Escala de notas:** MIDI 36-84 (natural C2-C6), etiquetas de notas, palabras activas con barras coloreadas según afinación, y punto de pitch actual. El `trailColor` permite colores personalizados (azul P1, naranja P2). Si no hay `etiqueta`, dibuja clave de sol ♩. La banda de tolerancia se dibuja desde `targetMidi ± tol` y el color verde/ámbar usa el MIDI sin redondear, para que el borde visible coincida con el cambio de color.
    - **Ventana visible dinámica:** `visibleSeconds` calculado desde `track.duration` (mín 7s, máx 15s o 40% de la duración). `pixelsPerSecond = (canvas.width - 150 - avatarBlockW) / visibleSeconds`.
    - **Ancho de barra proporcional real:** `width = Math.max(3, (w.end - w.start) * pixelsPerSecond)`. Mínimo 3px para legibilidad en sílabas muy cortas (ej. "a", "de"). Sin clamping a 25px que rompía la proporción temporal.
    - **Cache de midiToY:** Función `getMidiToY(pTop, pBottom, staffMin, staffMax)` usa `midiToYCache` Map para evitar recalcular la LUT por frame.
    - **Rastro de voz:** se dibuja usando el tiempo de canción (`currentTime`) en vez del reloj de pared, con la misma `pixelsPerSecond` que las barras de letra, desvanecimiento por edad (`globalAlpha = 0.75 * (1 - age / 2.2)`) y muestras del futuro filtradas (buscar hacia atrás en la canción). El historial empuja el pitch suavizado para que el rastro y el punto actual tracen la misma curva.
    - **Punto actual y retención:** `drawKaraokeMonitor` suaviza en MIDI y actualiza `lastValidPitchMs`. Si el detector devuelve `-1`, mantiene el punto ~120 ms para no parpadear en consonantes; después lo limpia y `pushPitch` guarda `null`, lo que corta el rastro. Así no quedan puntos congelados ni líneas horizontales falsas durante pausas o tras detener.
    - **Seek-safe:** Al detectar salto >500ms en `currentTime`, se limpian `pitchHistory*`.
  - `getAvatarForUser(user)`: Intenta obtener la info del avatar desde `avatarCache` o invocando `window.getAvatarForUser(user)` (global expuesto). Retorna `{ avatar, name, userName }` o `null`.
  - `drawAvatarBlock(pTop, pBottom, parte, avatarBlockW, ctx)`: Dibuja un bloque de avatar lateral. Si hay imagen (`info.avatar.img`), la carga y muestra (cache en `avatarImageCache`). Si no, muestra emojis genéricos (⚛️/🐱 para P1, 🤖/🤔 para P2). Siempre muestra nombre y dos emojis de "parte" (sqauares de color + emojis).
  - `getActiveSegmentIndex(segments, currentTime)`: Dado un array de segments y el `currentTime`, encuentra el segment activo (donde `currentTime >= start && currentTime <= end`). Si ninguno, encuentra el siguiente que empiece después. Si ya pasó el último, queda en el último para no dejar en blanco.
  - `drawLyricsBar(canvas, ctx, currentTime)`: Pinta una barra inferior en el canvas con la línea de letra actual. Obtiene el índice activo con `getActiveSegmentIndex`. Pinta fondo semi-transparente, y la línea actual en amarillo grande (`bold 30px Arial`). La siguiente línea en gris más pequeña (`italic 20px Arial`). Ambas usan `maxWidth = canvas.width - 40` para que las líneas largas no se salgan del canvas.
- **Detección de Pitch y Puntaje de Afinación:**
  - `rmsOfAudioBuffer(buffer)`: RMS cuadrático medio sobre un canal mono. Retorna 0 si no hay buffer.
  - `singingRmsOfBuffer(buffer)`: Percentil 90 de RMS en ventanas de 100 ms (`sampleRate / 10`). Ignora silencio de fondo; usa nivel real del canto. Exportado para uso externo.
  - `computeVoiceNormGain(buffer)`: Calcula ganancia estática para normalizar la voz al `VOICE_WORK_RMS (0.06)`. `gain = Math.max(0.25, Math.min(16, 0.06 / rms))`. Tope ×16 (+24 dB) para no amplificar el hiss de mics muy flojos. Exportado para uso externo.
  - `peakOfBuffer(buffer)`: Peak absoluto sobre todos los canales. Exportado para uso externo.
  - `applyStaticGain(buffer, gain)`: Multiplica cada muestra del buffer por `gain` in-place. Si `gain === 1` o no hay buffer, no hace nada. Exportado para uso externo.
  - `boostQuietPitchBuffer(buffer)`: Ganancia adaptativa SOLO para la copia de análisis de pitch. Si el RMS está entre `PITCH_MIN_RMS (0.0015)` y el umbral del worker (`0.006`), escala el buffer hasta `PITCH_TARGET_RMS (0.01)` con tope `PITCH_MAX_BOOST (8)`. No modifica la grabación ni el `AnalyserNode` de los medidores.
  - `accumulateScore(quien, time, freq)`: Acumula puntaje por frase. Para given `time` y `freq`, encuentra el segmento objetivo con `targetMidiAt`, incrementa `total` y cuenta los "ok" dentro de la tolerancia `tol = getPentagramTolerance()`. Almacena `slot.text` con el texto de la línea. **Separado del dibujo**: se llama desde `loop()`, no desde `drawRegion()`.
  - `starStr(pct)`: Retorna cadena de estrellas: 5★ si pct ≥ 90, 4★ si ≥ 75, 3★ si ≥ 60, 2★ si ≥ 40, 1★ si < 40.
  - `summarizeScore(quien)`: Resume el puntaje de una cantante (P1 o P2). Ignora segments con < 5 hits. Retorna `{ pct, n, best, worst }` donde `pct = round(100 * ok / total)`, `best` y `worst` son la línea con mayor/menor porcentaje.
  - `renderScoreboard()`: Renderiza el elemento `#karaokeScore`. Muestra P1 y (en dúo) P2 con su porcentaje de acierto, número de líneas, y mejores/peores líneas.
  - `escHtml(s)`: Escapa HTML básicos (`&`, `<`, `>`, `"`, `'`).
  - `targetMidiAt(time, parte)`: Dado un `time` y `parte` (P1/P2/DUO), encuentra el segmento de letra candidato que contiene ese tiempo y corresponde a la parte. Prefiere el segmento que empieza más tarde (el que suena "ahora"). Retorna `{ idx, target }` donde `target` es la frecuencia objetivo en MIDI.
- **Grabación y Capture de Voz (MediaRecorder):**
  - `buildMicConstraints(micId)`: Retorna objeto de restricciones `navigator.mediaDevices.getUserMedia` SIN cancelación de eco (`echoCancellation: false`), SIN supresión de ruido (`noiseSuppression: false`) y SIN AGC (`autoGainControl: false`). Si `micId` se provee, lo fija en `deviceId: { exact: micId }`. Agnóstico al hardware (USB, 3.5mm mixto).
  - `requestMicStream(micId)`: Intenta `getUserMedia` con las restricciones. Si falla por `OverconstrainedError` o `NotFoundError` y hay `micId`, reintenta SIN deviceId (fallback agnóstico). Retorna `{ stream, fallback, error }`.
  - `startKaraokeRecording()`: Inicia la toma. Reinicia score, historiales, pitch suavizado y barras; abre el mic 1 y, solo si `getMicCount() === "2"` o el Modo Dúo Split está activo, abre el mic 2. Si hay dos cantantes sin split, avisa que el Mic 2 se graba pero solo se dibuja el Mic 1. En dúo exige dos dispositivos distintos.
  - `programarLoop(sesion)`: Programa un `requestAnimationFrame`. Si la sesión actual (`karaokeLoopSession`) ya no coincide, o el loop ya está ocupado (`karaokeLoopBusy`), solo reprograma. Si no, llama a `loop(sesion)`.
  - `loop(sesion = karaokeLoopSession)`: El frame principal por RAF (60fps fijos, **eliminada alternancia `loopTick`**). 1) Valida la sesión. Si `karaokeLoopBusy`, retorna. Pone el flag `karaokeLoopBusy = true`. 2) Detecta seek: si `Math.abs(currentTime - lastSongTime) > 0.5`, limpia `pitchHistory*` y logea. 3) Captura pitch P1 (siempre) y P2 (si dúo) en **cada frame** (ya no hay frames "pesados" alternados; `detectPitch` corre en worker y no satura hilo principal). Antes de enviar, `boostQuietPitchBuffer()` escala SOLO la copia de análisis si el RMS está entre `PITCH_MIN_RMS` y el umbral del worker; la grabación y el analyser no se tocan. 4) Actualiza barras de nivel (`updateDuoLevels` / `setBarWidth`) con `micLevels` persistente. 5) Acumula score si `karaokeRecordingActive`: `accumulateScore("P1", ...)` y `accumulateScore("P2", ...)` si dúo. 6) Actualiza la visualización del monitor (`drawKaraokeMonitor`). 7) Si no hay grabación activa o `shouldFinalize` (pista terminó), cancela el RAF y si corresponde llama a `stopKaraokeRecording()`. 8) Si sigue grabando, programa el próximo frame (`programarLoop(sesion)`). 9) Finalmente, `karaokeLoopBusy = false` en `finally`.
  - `stopKaraokeRecording()`: Detiene la grabación. 1) Incrementa `karaokeLoopSession` para cadena nueva. 2) Cancela el RAF loop. 3) Si el recorder está pending (`recorder.state !== "inactive"`), NO cierra el `AudioContext` ni libera los streams: en "2 mics no dúo" el `MediaRecorder` consume `mixerDest.stream` de ese contexto y cerrarlo antes del último `dataavailable` trunca la voz. Programa `scheduleKaraokeAnalysisContextClose()` (respaldo de 3 s por referencia de sesión) y, en dúo, el watchdog de finalización. Si no hay pending, `releaseKaraokeCaptureStreams()` cierra el contexto inmediatamente. 4) Limpia analysers y reinicia las barras (`resetMicLevelBars`). 5) nullifica `karaokeAudioController` (referencia local solo; el singleton no se destruye). 6) `karaokeLoopBusy = false; karaokeRecordingActive = false; lastSongTime = -1`. 7) Oculta indicadores dúo/solo. 8) Pausa la pista y restaura su volumen si estaba monitoreo. 9) Reinicia `karaokePitchP1/P2` y el suavizado, y repinta el monitor con pitch `-1` para que no quede el punto congelado. 10) Renderiza el scoreboard con `renderScoreboard()`. 11) Actualiza `#karaokeStatus` con mensaje de finalización + score. 12) Habilita el botón Start (`#karaokeStartBtn`). 13) Consola log "🛑 Grabación de karaoke detenida."
  - `releaseKaraokeCaptureStreams()`: Libera los tracks del micrófono deteniendo todos los tracks de `karaokeStream` y `karaokeStream2`, y luego llama a `closeKaraokeAnalysisContext()` (cierre diferido e idempotente del `AudioContext` de análisis). Se invoca después de que el blob de la voz ya está finalizado (en el onstop del recorder) o inmediatamente si no hay recorder pendiente.
  - `closeKaraokeAnalysisContext()` / `scheduleKaraokeAnalysisContextClose(ms)`: Cierran el contexto de análisis una sola vez y, si un `onstop` no llega, liberan pasados 3 s únicamente las referencias capturadas de esa sesión (contexto y streams), sin tocar una grabación nueva.
  - `clearMixResult()`: Pausa y da de baja el `<audio>` de la mezcla antes de revocar su URL y vaciar `#karaokeMixResult` (quitar el nodo del DOM no detiene la reproducción por sí solo).
  - `destroyKaraoke()`: Se invoca al salir del tab Karaoke. Si hay grabación activa o recorders, llama a `stopKaraokeRecording()`. Si hay track y no está pausado, lo pausa. Pausa `#karaokeVoicePlayer` sin borrar la toma (para que al volver sigan disponibles la vista previa y el botón Mezclar) y limpia la mezcla con `clearMixResult()`.
  - `restartKaraokeRecording()`: Pausa el track actual, resetea `currentTime = 0`, revoca preview URL, limpia voicePlayer src, limpia mix result, resetea todos los estados de dúo y chunks.
  - `syncKaraokeMonitor(currentTime)`: No-op (el teleprompter se dibuja en `drawKaraokeMonitor` → `drawLyricsBar`). Mantiene firma para compatibilidad con `updateKaraokeHighlight`.
- **Carga y Mezcla de Canciones:**
  - `loadKaraokeSong(id)`: Punto de entrada para cargar un karaoke desde Supabase. 1) Incrementa `karaokeLoadSeq` para secuencia. 2) Si no es el mismo tema que ya está cargado, descarta preview en vuelo (`discardKaraokeVoicePreview`). 3) Obtiene el item de Supabase (`getLibraryItemsByIdFromSupabase(id)`). Si no existe, limpia datos stale del track y alerta al usuario. Si tiene `file_url`, lo asigna a `karaokeSelectedTrackBlob` y `karaokeSelectedTrackName`. 4) Llena el `<track>` (`#karaokeTrack`) con `src = urlAudioCloud`, dataset `karaokeId`, `loadedId`. Añade listener `loadedmetadata` (una sola vez): normaliza las letras (`normalizeKaraokeSegments(item.lyrics)` o `item.transcription`), asigna a `textSegments` y `karaokeLoadedLyrics`, y dibuja el monitor en `t=0`. 5) Añade option al `<select #karaokeTrackSelect>` si no existe. 6) Normaliza tiempos con `ensureTextLineTimings(karaokeLoadedLyrics, track?.duration)`. 7) Llama a `cargarLetrasEnMonitor()`. 8) Dibuja monitor en `currentTime = 0`. 9) Actualiza `#karaokeStatus` con mensaje de éxito.
  - `loadTrackOptionsInKaraoke()`: Obtiene todos los karaokes de la biblioteca (`getLibraryItemsByTypeFromSupabase("karaoke")`), los ordena alfabéticamente por nombre, y llena `<select #karaokeTrackSelect>`. Si hay un track actualmente cargado (`track.dataset.karaokeId`), lo selecciona.
  - `mixKaraoke()`: Mezcla la pista base + voz grabada en offline. 
    - Espera blob de voz si recorder activo (vía `karaokeBlobReadyPromise`, FIX #24).
    - En dúo, espera combinación P1+P2 (`karaokeDuoCombined`).
    - Valida blobs no vacíos (FIX #7).
    - Decodifica track y voz; si la voz es silencio (`preVoiceRms <= 0.0008`), aborta con toast.
    - Calcula `voiceNormGain = computeVoiceNormGain(voiceBuffer)` y `trackGainValue` adaptativo (apunta a pista ≈ voz −1 dB, clamp 0.3–1.2).
    - Grafo: pista (gain estático) + voz (norm → anti-tubo → vocal-gate opcional → compresor suave 2.5:1 → nivel 0.55).
    - Intenta cargar vocal-gate worklet; si falla, reintenta en contexto limpio sin gate.
    - Normalización estática del máster: mide peak real, aplica `masterTrim = max(0.25, min(4, 0.89/peak))` una sola vez (sustituye al limitador que bombeaba). Codifica WAV con `getAudioController().encodeWavToBlob` (worker, no bloquea hilo principal). Renderiza player + botones descargar/guardar en biblioteca.

- **Normalización y Segmentación de Letras:**
  - `normalizeKaraokeSegments(rawSegments = [])`: Normaliza un array de segmentos entrantes. Detecta si es lista plana de palabras (con `.word/.text` y sin `.words[]`). Si es y tienen tiempos (`withTimes`), llama a `groupFlatWordsIntoSegments`. Si no tienen tiempos, llama a `groupWordsByLineIntoSegments`. Si no es lista plana, normaliza cada segment (extrae words, calcula start/end basándose en la siguiente palabra, maneja el caso de que ninguna palabra tenga tiempo real rellenando con paso uniforme de 0.5s si todos inician en 0). Retorna array de segments normalizados.
  - `groupFlatWordsIntoSegments(flatWords)`: Agrupa una lista plana de palabras sin tiempos en segments. Calcula `end` para palabras que no lo tienen (basado en la siguiente palabra). Si ninguna palabra trae tiempo real (`start=0`), reparte las palabras uniformemente (step = 0.5s) para que las barras no se amontonen. Agrupa en segments considerando gap > 1.5s, cambio de parte (`P1`/`P2`) y cambio de renglón (`renglon`). Retorna array de segments con `start`, `end`, `text`, `parte`, `renglon`, `midi`, y `words` (arreglo detallado).
  - `groupWordsByLineIntoSegments(flatWords)`: Agrupa palabras en segments por renglón. Si `w.renglon` existe, usa ese; si no, agrupa en bloques de `MAX_LINE_WORDS = 10`. Cada segmento tiene `renglon`, `text`, `parte`, `midi`, y `words` normalizados.
  - `ensureTextLineTimings(segments, totalDuration)`: Si los segments ya tienen tiempos reales (span total >= 0.8s), los retorna tal cual. Si no, reparte los renglones uniformemente a lo largo de una duración total (calculada de `totalDuration` o por defecto `segments.length * 2.4s`). Cada segment obtiene `start = 0.5 + i * step` y `end = 0.5 + (i+1) * step`. **Para cada segment con words, reparte los tiempos por estimación de sílabas (`countSyllables` + `estimateWordDuration`) en lugar de longitud de texto**, lo que refleja mejor la duración fonética real. Si no hay words, usa distribución uniforme. Retorna segments con tiempos asignados.
  - `countSyllables(word)`: Cuenta sílabas aproximadas en español (grupos de vocales normalizando tildes).
  - `estimateWordDuration(w, totalSyllables, lineDuration)`: Estima duración proporcional a sílabas, con mínimo 0.1s/sílaba.
  - `cargarLetrasEnMonitor()`: No-op comentado. Mantiene firma para `window.cargarLetrasEnMonitor`.
- **Cadena de Limpieza Vocal (Anti-Tubo):**
  - `buildVoiceCleanupChain(ctx, sourceNode)`: Construye la cadena de procesamiento de voz: paso-alto 90 Hz (retumbos) → peaking 280 Hz Q=0.7 -3.5 dB (anti-"tubo"/reflexiones de cuarto) → peaking 3500 Hz Q=1 +2 dB (presencia). Retorna el último nodo para que el llamador encadene lo que siga (gate/compresor).
  - `renderVoicePreview(ctx, decoded, withGate)`: Renderiza la vista previa de voz sola. Aplica ganancia estática (`computeVoiceNormGain`), pasa por la cadena anti-tubo, y opcionalmente por el vocal-gate (`createVocalGateNode`). Escucha en `ctx.destination` con nivel `0.55` (mismo nivel que `VOICE_LEVEL` en `mixKaraoke`).
  - `applyVoiceCleanupToBlob(blob)`: Aplica la cadena anti-tubo + normalización estática a un blob de voz para la vista previa. Intenta cargar el vocal-gate worklet con timeout 4s real (`loadVocalGateProcessor(gateCtx, 4000)`); si falla, renderiza sin gate en un contexto nuevo. Al final, si el peak > 0.89, aplica `applyStaticGain` con `0.89 / peak` para evitar picos > -1 dBFS. Retorna el blob WAV codificado con `getAudioController().encodeWavToBlob`.
  - `publishVoicePreview(blob, enableMix = true)`: Revoca URL anterior, deshabilita/habilita el botón "Mezclar" (`#karaokeMixBtn`), y carga el blob como vista previa de voz en `#karaokeVoicePlayer`. Si hay error, usa el blob crudo. Verifica `mySeq !== previewCleanupSeq` para descartar publicaciones viejas. Registra el reproductor con `registerAudio()` para que `cleanupTab()` lo pause al salir de la pestaña.
- **Constraints y Procesamiento de Audio:**
  - `setBarWidth(barId, analyser, levelKey, isDuo = false)`: Actualiza el ancho de una barra RMS en el DOM. Lee los datos del analyser, calcula RMS y aplica suavizado exponencial persistente en `micLevels[levelKey]` (85% anterior + 15% nuevo, time constant ~4 frames a 60fps). Si el nivel suavizado está por debajo del umbral `MIC_SILENCE_THRESHOLD (0.005)`, apaga la barra (mínimo en dúo: 5%). Ancho máximo 100%, fórmula `effectiveRms * 220 + floor`.
  - `updateDuoLevels()`: Actualiza las barras de nivel de micrófono P1 (`#karaokeDuoMic1Level`) y P2 (`#karaokeDuoMic2Level`) usando `setBarWidth` con las claves persistentes `"mic1"` y `"mic2"`.
  - `resetMicLevelBars()`: Reinicia `micLevels` y los anchos de las tres barras (`#karaokeMic1Level`, `#karaokeDuoMic1Level`, `#karaokeDuoMic2Level`) a 0% / 5% al iniciar o detener una toma.
- **Integración y Seguridad:**
  - El módulo nunca cierra el singleton `getAudioController()` global, ya que es compartido con el afinador y otros consumidores. Los AudioContexts de análisis se crean bajo demanda y se cierran al detener la grabación. El bucle RAF (`programarLoop`/`loop`) usa tokens de sesión (`karaokeLoopSession`, `karaokeStartSession`) para auto-destruirse si el usuario cambia de pestaña, evitando threads fantasmas. Todos los uploads a R2 usan `window.CloudflareStorage` (inyectado en `index.html`) con nombres de archivo seguros (normalización, extensión por MIME). Las ganancias son estáticas (no AGC) para evitar bombeo de nivel. El modo dúo es agnóstico al hardware: cada micrófono conserva su reloj y encoding; la combinación final se hace en offline con balance automático.
- **DOM IDs utilizados extensamente:** `#karaokeCanvas`, `#karaokeStatus`, `#karaokeScore`, `#karaokeDuoIndicator`, `#karaokeSoloMicIndicator`, `#karaokeMic1Level`, `#karaokeDuoMic1Level`, `#karaokeDuoMic2Level`, `#karaokeMonitorChk`, `#karaokeMonitorVol`, `#karaokeStartBtn`, `#karaokeStopBtn`, `#karaokeRestartBtn`, `#karaokeDuoSplitToggleBtn`, `#karaokeDuoSplitHint`, `#karaokeMixBtn`, `#karaokeMixResult`, `#karaokeVoicePlayer`, `#karaokeTrackSelect`, `#karaokeTrack`, `#saveMixToLibBtn` (se crea dinámicamente en el resultado de la mezcla). Los IDs de Tap-Sync y de conversión/auditoría pertenecen a `modules/estudio.js`.

## modules/pitch-shifter-processor.js
- **Propósito:** AudioWorkletProcessor de cambio de tono en tiempo real basado en Vocoder de Fase (Laroche-Dolson *region-shift*, port fiel de `olvb/phaze`, Unlicense). Emplea hop pequeño (128 muestras) y ventana larga (2048 muestras) con 16 solapes en superposición-adición (OLA) para coherencia de fase óptima.
- **Clases y Estructuras:**
  - `genHannWindow(length)`: Genera ventana de ponderación Hann.
  - `FFTImpl`: Implementación optimizada de FFT in-place (transformada rápida de Fourier) para análisis y síntesis espectral con signo configurable (`+1` forward, `-1` inverse).
  - `PitchShifterProcessor`: Extiende `AudioWorkletProcessor`.
    - Parámetros: `pitchRatio` (k-rate, rango [0.5, 2.0], default 1.0).
    - Lógica de procesamiento (`process` / `_processFrame`):
      1. Ventaneo Hann sobre búfer circular de entrada (`RING_IN`).
      2. Transformada FFT forward.
      3. Cálculo de magnitudes y `findPeaks()` (búsqueda de máximos locales con margen de 2 bins).
      4. `shiftPeaks(pitchFactor)`: Desplaza cada pico y su región de influencia (limitada a la mitad de distancia al pico vecino y recortada en Nyquist para evitar plegamiento espectral/aspereza metálica), aplicando corrección de fase por bin (`e^{j \cdot \Delta\omega \cdot \text{timeCursor}}`).
      5. Espejo conjugado para completar el espectro (`completeSpectrum`), FFT inversa, aplicación de ventana de síntesis y acumulación OLA con compensación de nivel (`BOOST / NB_OVERLAPS`).
      6. Gestión de bypass y purga total de colas OLA, anillos y cursores al cambiar a ratio 1.0 para evitar clics o ráfagas de fase.
- **Optimizaciones:** Sin asignaciones por muestra en el path de audio; solo existe la asignación defensiva única de `_ensureChannels()` cuando aparece un número de canales nuevo.

## modules/utils.js
- **Propósito:** Módulo central de utilidades del sistema. Provee selección DOM rápida, registro de manejadores de eventos estrictamente idempotente para evitar fugas y acumulaciones por hot-reload/reingreso a pestañas, registro centralizado de reproductores de audio para la limpieza entre pestañas, diálogos modales accesibles basados en promesas y sistema de notificaciones toast apilables.
- **Imports:** Ninguno (módulo raíz sin dependencias).
- **Exports:**
  - `$(id)`: Selector rápido de elementos por ID.
  - `safeAdd(id, event, handler, key = null)`: Registrador de listeners idempotente con almacenamiento débil y soporte opcional de clave explícita.
  - `registerAudio(el)`, `unregisterAudio(el)`, `pauseAllRegisteredAudio()`: Registro de reproductores activos (incluidos `new Audio()` fuera del DOM y previews dinámicos) y pausa masiva desde `cleanupTab()`.
  - `confirmDialog(message, options)`: Diálogo modal de confirmación accesible que retorna `Promise<boolean>`.
  - `toast(msg, type = "info", ms = 3500)`: Sistema de alertas no bloqueantes en esquina inferior derecha.
- **Funciones y Detalle Técnico:**
  - `$(id)`:
    - *Parámetros:* `id` (string).
    - *Retorna:* `document.getElementById(id)`.
  - `safeAdd(id, event, handler, key = null)`:
    - *Propósito:* Garantizar idempotencia en el registro de event listeners sin duplicar handlers ante múltiples llamadas o navegación repetida.
    - *Mecanismo:* Utiliza un `WeakMap` privado a nivel de módulo (`_safeAddRegistrado`). Para cada elemento DOM crea un `Set` con la clave `key || `${event}::${handler?.name || handler?.toString?.() || "anon"}`. Si la clave ya existe, no vuelve a llamar a `addEventListener`. Permite pasar una clave explícita opcional para evitar colisiones entre handlers anónimos.
    - *Estado que muta:* Inserta el elemento y la clave en el `WeakMap`.
  - `registerAudio(el)`, `unregisterAudio(el)`, `pauseAllRegisteredAudio()`:
    - *Propósito:* Que la limpieza de pestañas alcance también los reproductores que no están en el DOM (`new Audio()` de Biblioteca) y los previews creados dinámicamente (voz y mezcla de Karaoke).
    - *Mecanismo:* `Set` privado `_audioRegistrados` con referencias a elementos que implementan `pause()`. `registerAudio()` los añade, `unregisterAudio()` los quita al terminar/detener y `pauseAllRegisteredAudio()` los pausa todos sin tocar `src` ni el estado de cada módulo.
    - *Uso:* `cleanupTab()` en `script.js` llama a `pauseAllRegisteredAudio()` al inicio; Biblioteca/Karaoke registran sus elementos y los dan de baja cuando los descartan.
  - `confirmDialog(message, { okText = "Aceptar", cancelText = "Cancelar", danger = false } = {})`:
    - *Propósito:* Reemplazo accesible y estilizado del `confirm()` nativo del navegador (el cual bloquea el hilo principal y falla en móviles/webviews).
    - *Retorna:* `Promise<boolean>` que se resuelve con `true` si el usuario pulsa Aceptar o presiona Enter sobre él, o `false` si pulsa Cancelar, hace clic en el overlay o presiona Escape.
    - *Accesibilidad y Foco:*
      - Guarda `document.activeElement` en `previousFocus`.
      - Crea un contenedor `.confirm-overlay` con `role="dialog"`, `aria-modal="true"` y `aria-labelledby`.
      - Implementa trampa de foco con teclas `Tab` y `Shift+Tab` confinada entre los botones Aceptar y Cancelar.
      - Al cerrarse, remueve el listener de teclado, elimina el overlay del DOM y restaura el foco original mediante `previousFocus.focus()`.
  - `toast(msg, type = "info", ms = 3500)`:
    - *Propósito:* Despliegue de notificaciones no bloqueantes apilables.
    - *Parámetros:* `msg` (string), `type` ("info", "ok", "warn", "error"), `ms` (duración en milisegundos, default 3500).
    - *Ciclo de vida:* Localiza o crea un `<div id="toastBox">` en el `document.body`. Crea un `<div class="toast toast-${type}" role="status">`. Si hay más de 4 elementos activos, descarta el más antiguo (`box.firstChild.remove()`). Tras `ms` milisegundos añade la clase `.out` (animación de fade out/slide) y a los 400 ms remueve el nodo del DOM.
- **Interacción con DOM:**
  - Manipula y crea `#toastBox`, `.toast`, `.confirm-overlay`, `.confirm-box`, `.confirm-msg`, `.confirm-ok`, `.confirm-cancel`.

## modules/vocal-gate-processor.js
- **Propósito:** AudioWorkletProcessor de limpieza vocal automática en tiempo real para el mix de karaoke. Actúa de forma totalmente autónoma (sin controles de usuario) antes del compresor dinámico.
- **Lógica y Algoritmo (`VocalGateProcessor`):**
  1. **Cálculo de RMS multicanal:** Calcula el RMS sobre todos los canales de entrada del bloque, ignorando valores no finitos (`NaN` / `Infinity`) para proteger la envolvente.
  2. **Envolvente RMS con Attack / Hold / Release:**
     - Umbral: `-38 dB`. Piso de atenuación: `-18 dB`. Ratio de expansión: `2.5:1` (~1.5 dB de atenuación por dB por debajo del umbral).
     - Si el nivel supera la envolvente actual, sube rápidamente (`attack`: 10 ms).
     - Incluye un tiempo de retención (`hold`: 120 ms) entre sílabas que evita que la ganancia decaiga y vuelva a subir abruptamente ("bombeo" rítmico).
     - Tras el hold, cae suavemente con `release` (250 ms).
  3. **Expansor Descendente Continuo:** Calcula un objetivo de ganancia en dB (`targetDb`) de forma completamente continua (sin escalones bruscos que generen artefactos audibles), mapeado a factor lineal `targetG`.
  4. **Suavizado de Ganancia por Muestra:** Aplica interpolación exponencial de ganancia muestra por muestra (`_gAttackCoef` / `_gReleaseCoef`) para garantizar transiciones suaves sin clics ni chasquidos.
  registerProcessor: Registra `"vocal-gate-processor"`.

## modules/worklets.js
- **Propósito:** Cargador centralizado y seguro de AudioWorklets. Resuelve URLs priorizando constantes globales (`window.__PITCH_WORKLET_URL__`) o rutas relativas con `import.meta.url`, cachea promesas de `addModule` mediante un `WeakMap` por `AudioContext` para que, cuando el contexto se cierre y pierda referencias, el GC libere la entrada sin limpieza manual. Garantiza idempotencia ante llamadas concurrentes y múltiples navegaciones entre pestañas, evitando el error `"DOMException: This name has already used..."`.
- **Imports:** Ninguno (`import.meta.url`).
- **Funciones y Exports:**
  - `resolveWorkletUrl(globalKey, relativePath)`: Resuelve la URL del worklet priorizando `window[globalKey]` (e.g. `"__PITCH_WORKLET_URL__"` definido en `index.html`). Si es una URL absoluta o comienza con `/`, se retorna tal cual; si es relativa, se resuelve contra el módulo actual con soporte de `?v=` caché. Si no hay global, usa `new URL(relativePath, import.meta.url).href`.
  - `addModuleOnce(audioContext, url, processorName, timeoutMs = 15000)`: Carga el módulo de AudioWorklet (`audioContext.audioWorklet.addModule(url)`) con control de concurrencia, timeout configurable (15s por defecto) y manejo defensivo contra el error `"name already used"`. Guarda la promesa en un `Map` anidado dentro del `WeakMap` para evitar recargas redundantes. Al usar WeakMap, cuando el contexto se cierra y pierde referencias, el garbage collector libera automáticamente la entrada.
  - `loadPitchShifterProcessor(audioContext)`: Invoca `addModuleOnce` con `"./pitch-shifter-processor.js?v=11"` y nombre `"pitch-shifter-processor"` (timeout por defecto). Este processor usa un phase vocoder Laroche-Dolson con ventana 2048, hop 128, 16 solapes OLA para cambio de tono en tiempo real.
  - `loadVocalGateProcessor(audioContext, timeoutMs = 15000)`: Invoca `addModuleOnce` con `"./vocal-gate-processor.js?v=3"`, nombre `"vocal-gate-processor"` y el timeout recibido; la vista previa de karaoke pasa 4000 ms para caer rápido al fallback sin gate. Este processor aplica limpieza vocal automática RMS con expansión descendente continua, ataque/hold/release, suavizado por muestra y piso fijo de -18 dB.
  - `createVocalGateNode(audioContext, channels)`: Fábrica que instancia un `AudioWorkletNode` con nombre `"vocal-gate-processor"`, configurado para 1 input y 1 output con 1-32 canales de salida (`outputChannelCount: [ch]`, `channelCount: ch`, `channelCountMode: "explicit"`).
- **Mecanismo de seguridad:** Cada `AudioContext` mantiene su propio cache (`_addModuleCache`). Al usar WeakMap por `audioContext`, cuando el contexto se cierra y pierde referencias, el garbage collector libera automáticamente la entrada sin necesidad de limpieza manual.

## script.js
- **Propósito:** Enrutador dinámico principal (SPA Router), gestor del ciclo de vida de pestañas (descarga bajo demanda con lazy imports y limpieza de memoria al cambiar de sección), orquestador de inicialización de la aplicación, puente global y enlace de eventos del DOM.
- **Imports:**
  - Estático: `import { $, toast, safeAdd, pauseAllRegisteredAudio } from "./modules/utils.js";`
  - Dinámicos bajo demanda (`await import(...)` con sufijos de versión fijos):
    - `./modules/karaoke.js?v=18`: `destroyKaraoke`, `loadTrackOptionsInKaraoke`, `loadKaraokeSong`, `drawKaraokeMonitor`, `startKaraokeRecording`, `stopKaraokeRecording`, `restartKaraokeRecording`, `mixKaraoke`, `toggleKaraokeDuoSplitMode`.
    - `./modules/afinador.js?v=1`: `destroyAfinador`, `initAfinadorUI`, `toggleRecording`.
    - `./modules/cambiar-tono.js?v=6`: `destroyCambiarTono`, `initCambiarTono`, `loadPitchKaraokeOptions`, `loadSelectedPitchKaraoke`, `playPitchShifted`, `stopPitchShifted`, `savePitchShiftedToLibrary`, `sendPitchShiftedToKaraokeMonitor`.
    - `./modules/config.js?v=9`: `destroyConfig`, `initSettings`, `loadAvailableMics`, `inicializarEscenarioDesdeMemoria`, `toggleMic2Visibility`, `testMicrophone`, `stopMicTest`.
    - `./modules/estudio.js`: `handleTapSyncKeypress`, `initEstudio`, `refreshStudioChecklist`, `reattachTapKeys`, `refreshStudioSelectors`, `loadSelectedTrackFromLibraryStudio`, `loadSelectedVoiceFromLibrary`, `loadSelectedTextFromLibrary`, `applyCorrectedLyrics`, `toggleAutoScrollEstudio`, `startTapSync`, `cancelTapSync`, `recordTap`, `deshacerUltimoTap`, `editarTiempoPalabraTap`, `obtenerEstadoTap`, `finishTapSync`, `setCurrentTapPart`, `convertirLineaAPalabra`, `convertirKaraokesLineaAPalabraExistentes`, `auditarYCorregirKaraokesExistentes`.
    - `./modules/biblioteca.js?v=4`: `initSupabase`, `initBiblioteca`, `renderLibrary`, `saveManualFileToLibrary`, `importCatalog`.
- **Exports:**
  - `export const state`: Estado de sesión `{ instrumentalUrl: null, letraLrc: "", isRecording: false }`.
  - `export async function showTab(tabId)`: Función de navegación SPA y carga de vistas.
  - `export async function drawKaraokeMonitor(currentTime, currentFreq, currentFreq2 = 0)`: Fachada optimizada de dibujado para el monitor canvas de karaoke.
- **Variables Globales en `window`:**
  - `window.supabaseReady = false/true`: Estado booleano de disponibilidad de la base de datos Supabase.
  - `window.showTab`: Expone la función de navegación para módulos desacoplados sin provocar dependencias circulares.
  - `window.mostrarBienvenida`: Función expuesta para volver a abrir el modal de bienvenida desde Configuración.
- **Funciones Detalladas:**
  - `cleanupTab(tabId)`:
    - *Propósito:* Desmantelar recursos activos de la pestaña previa antes de montar la nueva para evitar fugas de memoria, audios sonando en segundo plano, streams de micrófono abiertos o listeners de teclado residuales.
    - *Comportamiento general:* Antes de la limpieza específica llama a `pauseAllRegisteredAudio()`, que pausa los reproductores registrados (incluidos los `new Audio()` fuera del DOM y los previews de karaoke).
    - *Comportamiento por pestaña:*
      - `"karaoke"`: Llama a `destroyKaraoke()` (detiene grabación, bucles de dibujo, pausa la vista previa de voz y limpia la mezcla/streams).
      - `"afinador"`: Llama a `destroyAfinador()` (detiene micrófono del afinador y tono guía).
      - `"cambiar-tono"`: Llama a `destroyCambiarTono()` (cancela renders offline y detiene reproducción de prueba).
      - `"config"`: Llama a `destroyConfig()` (detiene pruebas de micrófono e invalida los tokens de prueba en vuelo).
      - `"estudio"`: Remueve el listener `keydown` de `handleTapSyncKeypress` en el documento y pausa reproductores `<audio>`. No borra la sesión de tap sync para permitir retomarla al volver.
      - `"biblioteca"`: Importa y ejecuta `stopLibraryAudio({ silent: true })` para detener el reproductor detached, además de pausar los `<audio>` del DOM.
  - `showTab(tabId)`:
    - *Propósito:* Navegación centralizada entre las pestañas de la SPA.
    - *Control de concurrencia:* Utiliza un contador incremental `navSeq`. Si el usuario hace clics sucesivos rápidos, cualquier import o inicialización en vuelo cuya secuencia no coincida con el último token es descartada inmediatamente.
    - *Ciclo:* Invoca `cleanupTab(currentTabId)`, remueve `.active` de todas las pestañas y botones del sidebar, activa la pestaña `#${normalizedTabId}` y su botón correspondiente (`btnConfig`, `btnBiblioteca`, `btnEstudio`, `btnAfinador`, `btnCambiarTono`, `btnKaraoke`), y ejecuta la importación dinámica del módulo.
    - *Idempotencia de listeners:* Mantiene el conjunto `tabsIniciados` (`Set`) para asegurar que funciones como `initBiblioteca()`, `initEstudio()` o `initCambiarTono()` solo enganchen sus listeners de eventos una sola vez por sesión.
  - `drawKaraokeMonitor(currentTime, currentFreq, currentFreq2 = 0)`:
    - *Propósito:* Repintar el monitor canvas a 60 FPS sin la penalización de rendimiento de hacer un `import()` dinámico en cada frame de animación.
    - *Mecanismo:* Cachea la función `drawKaraokeMonitor` de `./modules/karaoke.js?v=18` en la variable de módulo `_karaokeRenderPincel` en la primera invocación y la reutiliza en las sucesivas.
  - `leerBienvenidaVista()`:
    - *Propósito:* Verificar si el tour de bienvenida ya fue visto por el usuario.
    - *Retorna:* Booleano (`true` si `localStorage.getItem("karaokeTrain_bienvenidaVista") === "1"`). Protegido con `try/catch`.
  - `pintarPasoBienvenida()`:
    - *Propósito:* Actualizar el DOM del diálogo de bienvenida interactivo.
    - *Estado que muta:* Ajusta el atributo `hidden` en cada `.welcome-step[data-paso]`, conmuta `.active` en `.welcome-dots span`, actualiza `#welcomeContador` ("Paso X de 5") y conmuta la visibilidad de `#welcomePrevBtn`, `#welcomeNextBtn` y `#welcomeStartBtn`.
  - `mostrarBienvenida()`:
    - *Propósito:* Desplegar la pantalla modal completa de bienvenida.
    - *Estado que muta:* `welcomePaso = 0`, quita `hidden` a `#welcomeOverlay` y fija `document.body.style.overflow = "hidden"`. Llama a `pintarPasoBienvenida()`.
  - `ocultarBienvenida(marcarVista = true)`:
    - *Propósito:* Cerrar la bienvenida y restaurar la interacción normal con la app.
    - *Estado que muta:* Agrega `hidden` a `#welcomeOverlay`, restaura el scroll del body y, si `marcarVista` es verdadero, guarda `"1"` en `localStorage["karaokeTrain_bienvenidaVista"]`.
  - `iniciarAplicacion()`:
    - *Propósito:* Arranque final de la lógica de usuario. Si `leerBienvenidaVista()` retorna falso, invoca `mostrarBienvenida()`; finalmente navega a la pestaña de inicio por defecto ejecutando `showTab("Config")`.
  - `initSupabaseWithRetry(retries = 8, delay = 500)` (dentro de `DOMContentLoaded`):
    - *Propósito:* Conectar asíncronamente con Supabase en segundo plano con incremento geométrico ×1.5 y tope de 3 s, sin congelar la interfaz ni la navegación de la aplicación si el CDN o la red tienen latencia.
    - *Estado que muta:* Asigna `window.supabaseReady = true` tras una conexión exitosa o `false` si se agotan los reintentos.
- **Flujo de Inicialización de la Aplicación (Paso a Paso):**
  1. **Disparo de DOMContentLoaded:** El navegador termina de construir el árbol DOM y ejecuta el listener principal.
  2. **Supabase en Segundo Plano:** Lanza `initSupabaseWithRetry()` sin `await` para que la app responda al instante sin esperar la red.
  3. **Tema Visual Global:** Lee `localStorage.getItem("karaokeTrain_theme")` (o `"oscuro"`) y aplica el atributo `data-theme` a `document.documentElement` y `document.body`.
  4. **Tema de Escenario de Karaoke:** `config.js` repinta la grid de escenarios; `karaoke.js` cachea `karaokeTrain_stage` y aplica la paleta directamente en el canvas (`drawKaraokeMonitor`).
  5. **Monitores de Audio del Reproductor:**
     - Enlaza eventos `timeupdate` y `ended` en `#karaokeTrack` para sincronizar las letras y redibujar el canvas (`drawKaraokeMonitor`) cuando no se esté grabando.
     - Enlaza eventos `timeupdate` y `ended` en `#player` (reproductor de estudio) para resaltar la línea lírica activa (`window.updateKaraokeHighlight`).
  6. **Inyección Idempotente de Listeners del DOM (`safeAdd`):**
     - Botones de navegación del sidebar (`#btnConfig`, `#btnBiblioteca`, `#btnEstudio`, `#btnAfinador`, `#btnCambiarTono`, `#btnKaraoke`).
     - Botón de grabación del afinador (`#recordBtn`).
     - Acciones de estudio (carga de pista, voz, letra, corrección lírica, autoscroll, inicio y cancelación de tap sync, botones de beats P1/P2/Dúo, deshacer tap, edición manual de tiempo por palabra, conversión Línea → Palabra con `#convertirALineaAPalabraBtn`, conversiones batch y auditoría).
     - Acciones de biblioteca (filtros de carpeta `.folder-btn`, subida manual `#saveLibraryFileBtn`, importación de catálogo `#importCatalogBtn`).
     - Acciones de cambiar tono (carga de karaoke, reproducción worklet, detención, guardado y envío a monitor).
     - Acciones de karaoke (selector de canción, modo Dúo Split, iniciar, detener, reiniciar y mezclar con `mixKaraoke`).
     - Acciones de configuración (refresco de micrófonos, pruebas de Mic 1 y Mic 2).
     - Controles del tour de bienvenida (Atrás, Siguiente, Omitir, Empezar, Ver bienvenida).
  7. **Carga Diferida de Configuración:** Importa perezosamente `modules/config.js?v=9` y ejecuta `initSettings()`, `loadAvailableMics()` y `toggleMic2Visibility()`.
  8. **Arranque Central (`iniciarAplicacion`):** Evalúa la primera visita para abrir la bienvenida interactiva o abrir directamente la pestaña Configuración con `showTab("Config")`.
  - **Estructura del callback:** todos los registros `safeAdd`, la carga diferida de `config.js` y `iniciarAplicacion()` viven dentro del único listener `DOMContentLoaded` (abierto en `script.js:280` y cerrado al final del archivo). Mantener ese cierre al final evita ejecutar la inicialización durante la evaluación del módulo y que un bloque `safeAdd` quede huérfano.

## supabase-config.js
- **Funciones:** getEnv(key, fallback = ''), getSupabaseConfig(), getSupabaseClient()

## style.css
- **Propósito:** Hoja de estilos global para la aplicación KaraokeTrain. Define variables CSS escalables (paleta de colores, tipografía, espaciado), estilos de layout (sidebar, contenido, tarjetas, botones), estilos de componentes específicos (afinador, biblioteca, avatares, karaoke, temas, toasts, confirmaciones), y diseño responsive para móviles. Todo está compuesto por variables `:root`, reglas de clase `.card`, `.sidebar`, `.btn-*`, inputs, selects, y media queries para transformar el layout en pantallas reduzidas. Los temas dinámicos (`data-theme="claro"`, `"neon"`, `"otono"`) sobreescriben las variables `--bg-main`, `--text-main`, `--accent`, y otras propiedades de forma cascada. Los estilos están diseñados para ser consistentes con la arquitectura de 2 micrófonos y la interfaz de karaoke de P1/P2.

- **Variables CSS (`:root`):** 
  - `--bg-main`: Color de fondo principal de la app (dark rojo-púrpura por defecto `#2d0a1f`).
  - `--bg-sidebar`: Fondo de la barra lateral (`#1a0515`).
  - `--bg-card`: Fondo de las cards/panel (`#3d0e2f`).
  - `--text-main`: Color de texto principal (`#ffffff`).
  - `--text-muted`: Color de texto secundario/desactivado (`#e8a0b8`).
  - `--accent`: Color de acento principal (`#6b8e23` verde oliva, usado para notas correctas en el afinador).
  - `--accent-hover`: Variante al hover (`#556b2f`).
  - `--danger`: Color de peligro/alert (`#d87093` rosa fuerte).
  - `--border`: Color de bordes predeterminados (`#e8a0b8`).
  - `--accent-secondary`: Secundario (`#d87093` rosa, usado en barra de progreso y avatares).
  - `--accent-secondary-hover`: Hover del secundario (`#b85a78`).
  - `--accent-secondary-border`: Borde sombra secundaria (`rgba(216, 112, 147, 0.35)`).
  - `--accent-secondary-shadow`: Sombra secundaria (`rgba(216, 112, 147, 0.28)`).
  - `--font-display`: Familia de fuentes para títulos (`'Space Grotesk', 'Orbitron', 'Rajdhani', 'Exo 2', sans-serif`).
  - `--font-mono-wide`: Familia para datos numéricos ancho (`'Space Grotesk', 'Orbitron', 'Rajdhani', 'Exo 2', monospace`).
  - `--font-mono`: Familia para monospace (`'Space Grotesk', 'Orbitron', 'Rajdhani', 'Exo 2', monospace`).
  - `--font-ui`: Familia para UI general (`'Space Grotesk', 'Rajdhani', 'Exo 2', sans-serif`).

- **Diseño y Layout:**
  - `.app`: Flex container columna, `min-height: 100vh`, estructura sidebar/contenido.
  - `.sidebar`: Ancho fijo 260px, fondo oscuro, flex-col con overflow-y auto, padding 20px.
  - `.sidebar h2`: Margin-bottom 80px (espacio para títulos de sección).
  - `.sidebar button`: Estilo base con gradiente dark, bordes personalizados, shadow, letra espaciada, hover con transform-up y cambio de color/fondo, active state en verde `#22c55e`.
  - `.sidebar button:hover`: Fondo azul brillante `#3b82f6`, color blanco, transform translateY(-2px).
  - `.sidebar button:active`: Reset transform down.
  - `.sidebar button.active`: Estado activo, fondo verde `#22c55e`, color blanco.
  - `.content`: `flex: 1`, padding con clamp(16px, 4vw, 40px), overflow-y auto.
  - `.tab`: `display: none` por defecto, `.active` cambia a `display: block`.
  - `.contenido-desplegable.oculto`: `display: none !important`.

- **Tarjetas y Componentes:**
  - `.card`: Fondo `--bg-card`, border-radius 12px, padding 20px, margin-bottom 40px, border rgba(71,85,105,0.55), shadow 0 10px 30px dark.
  - `button` (base): Sin border, border-radius 8px, padding 10px 18px, font-weight bold, cursor pointer, transition 0.2s, background `--accent`, color white.
  - `button:hover`: Background `--accent-hover`, color `--text-main`.
  - `input[type="file"], input[type="password"], select, input[type="text"]`: width 100%, background `--bg-main`, color `--text-main`, border 1px solid `--border`, border-radius 8px, padding 10px, margin-top 8px.
  - `::placeholder`: color `--text-muted`.

- **Audio Player:**
  - `audio`: width 100%, height 30px, margin-top 10px.

- **Biblioteca:**
  - `.biblioteca-header`: Flex row, justify-space-between, align-items-center, flex-wrap, gap 16px, margin-bottom 30px.
  - `.biblioteca-stats`: Flex row, gap 16px, font-size 14px, color `--text-muted`, font-family `--font-mono-wide`.
  - `.upload-card`: Fondos gradient dark, backdrop-filter blur(12px), border 1px solid `--accent-secondary-border`, border-radius 16px, padding 24px, margin-bottom 20px, shadow forte. Hover eleva más y cambia shadow/borde.
  - `.upload-card h3`: Color `#efc3fa`, font-family `--font-display`, weight 700, letter-spacing 0.03em, margin-bottom 20px, border-bottom 2px solid `--accent-secondary-border`.
  - `.upload-progress-container`: margin-top 14px, padding 12px, bg rgba(15,23,42,0.8), border 1px solid `--accent-secondary-border`, border-radius 10px, overflow hidden.
  - `.upload-progress-bar`: height 12px, width 0%, border-radius 6px, background gradient linear-gradient 90deg desde `#3b82f6` hasta `#22c55e`, transition width 0.3s.
  - `.upload-progress-bar.indeterminada`: width 40%, animation `barraSubiendo` 1.2s infinite.
  - `@keyframes barraSubiendo`: margin-left de -40% a 100%.
  - `.upload-progress-text`: margin-top 8px, font-family `--font-mono`, size 14px, color `#bfdbfe`, weight 600.
  - `#saveLibraryFileBtn:disabled`: opacity 0.65, cursor wait.
  - `.file-status.status-pending`: color `#94a3b8`, background rgba(148,163,184,0.15).
  - `.file-status.status-uploading`: color `#60a5fa`, background rgba(59,130,246,0.18), animation `pulsoSubida` 1s infinite.
  - `@keyframes pulsoSubida`: opacity 1 ↔ 0.45.
  - `.upload-files-list`: flex column, gap 8px, max-height 200px, overflow-y auto.
  - `.upload-file-item`: flex row between, padding 8px 12px, bg rgba(15,23,42,0.8), border-radius 8px, border 1px solid rgba(59,130,246,0.2), animation slideIn 0.3s.
  - `@keyframes slideIn`: from opacity:0 transformX(-20px) to opacity:1 transformX(0).
  - `.file-name`: font-family `--font-mono`, size 13px, color `--text-main`, nowrap, overflow-hidden, text-overflow:ellipsis, max-width 250px.
  - `.file-status`: size 12px, weight 600, padding 2px 8px, border-radius 4px, font-family `--font-mono`.
  - `.file-status.status-success`: color `#22c55e`, bg rgba(34,197,94,0.15).
  - `.file-status.status-error`: color `#ef4444`, bg rgba(239,68,68,0.15).
  - `.btn-neon.btn-secondary`: background gradient 135deg `#64748b` ↔ `#475569`, shadow 0 4px 0 `#334155`, 0 8px 24px rgba(100,116,139,0.4), border 1px solid rgba(148,163,184,0.22), inset 0 1px 0 rgba(255,255,255,0.25) .
  - `.btn-neon.btn-secondary:hover`: background `#94a3b8` ↔ `#64748b`, shadow actualizado.
  - `.upload-status`: margin-top 12px, padding 12px 16px, border-radius 8px, weight 600, font-family `--font-ui`, size 14px, text-align center, animation fadeIn 0.3s.
  - `.upload-status.info`: color `#60a5fa`, bg rgba(59,130,246,0.15), border 1px solid rgba(59,130,246,0.35).
  - `.upload-status.success`: color `#22c55e`, bg rgba(34,197,94,0.15), border 1px solid rgba(34,197,94,0.3).
  - `.upload-status.warning`: color `#f59e0b`, bg rgba(245,158,11,0.15), border 1px solid rgba(245,158,11,0.3).
  - `.upload-status.error`: color `#ef4444`, bg rgba(239,68,68,0.15), border 1px solid rgba(239,68,68,0.3).
  - `@keyframes fadeIn`: from transformY(-4px) opacity:0 to opacity:1 transformY(0).
  - `.biblioteca-filters`: flex row between, wrap, gap 16px, margin-bottom 20px, padding 16px, bg rgba(30,41,59,0.8), backdrop-filter blur(8px), border 1px solid rgba(59,130,246,0.18), border-radius 12px.
  - `.folder-controls`: flex row, gap 10px, wrap, margin-bottom 16px.
  - `.folder-btn`: background gradient dark, border 1px solid rgba(148,163,184,0.35), color `--text-muted`.
  - `.folder-btn:hover`: background azul `#3b82f6` ↔ `#1d4ed8`, border-color transparente, color white.
  - `.folder-btn.active`: background verde `#22c55e` ↔ `#15803d`, border transparente, color white, shadow 0 0 14px rgba(34,197,94,0.45).
  - `.biblioteca-search`: flex 1, min-width 250px, position relative.
  - `.biblioteca-search svg`: posición absolute left 12px, top 50% transform translateY(-50%), color `--accent-secondary`, size 20x20.
  - `.biblioteca-search input`: width 100%, padding 10px 12px 10px 44px (para espacio del svg), bg rgba(15,23,42,0.9), border 1px solid rgba(59,130,246,0.2), border-radius 10px, color `--text-main`, font-family `--font-mono`, size 14px, transition border-color/box-shadow.
  - `.biblioteca-search input:focus`: outline none, border-color `--accent-secondary`, box-shadow 0 0 0 3px rgba(59,130,246,0.18).
  - `#biblioteca #libraryCount`: color `#93c5fd`, font-family `--font-display`, weight 700, text-shadow 0 0 8px rgba(59,130,246,0.22).

- **Tarjetas de Archivo en Biblioteca:**
  - `.library-item`: flex row between, gap 12px, padding 12px 16px, margin-bottom 8px, bg `--bg-sidebar`, border 1px solid `#334155`, border-radius 10px, transition border-color/background.
  - `.library-item:hover`: border-color `--accent-secondary`, bg rgba(59,130,246,0.06).
  - `.item-info`: flex row between, gap 12px, min-width 0, flex 1.
  - `.item-icon`: font-size 20px, line-height 1, flex-shrink 0.
  - `.item-name`: color `--text-main`, weight 600, size 14px, overflow-hidden, text-overflow:ellipsis, nowrap.
  - `.item-actions`: flex row, align-center, flex-shrink 0, gap 8px.
  - `.send-to-monitor-btn`: background gradient 135deg `#2563eb` ↔ `#0ea5e9`, color white, border none, padding 5px 12px, border-radius 6px, weight bold, size 12px, shadow 0 0 10px `--accent-secondary-shadow`, transition filter/box-shadow.
  - `.send-to-monitor-btn:hover`: filter brightness(1.08), box-shadow 0 0 14px rgba(59,130,246,0.4).
  - `.delete-library-btn`: background `#334155`, color white, border none, padding 5px 10px, border-radius 5px, size 12px, cursor pointer.
  - `.delete-library-btn:hover`: background `#ef4444`.

- **Avatares en Configuración:**
  - `#avatarGrid`: flex wrap, gap 16px, justify-content flex-start, padding 16px 0.
  - `.avatar-card`: flex column, align-items center, justify-center, gap 8px, bg rgba(30,41,59,0.8), border 1px solid rgba(59,130,246,0.22), border-radius 12px, padding 16px 12px, min-width 100px, cursor pointer, transition all 0.2s, shadow 0 0 6px rgba(59,130,246,0.08), user-select none, text-center.
  - `.avatar-card:hover`: bg rgba(59,130,246,0.08), border-color rgba(59,130,246,0.45), shadow 0 0 12px rgba(59,130,246,0.16), transform translateY(-2px).
  - `.avatar-card.selected`: border-color `#3b82f6`, shadow 0 0 16px rgba(59,130,246,0.22), bg rgba(59,130,246,0.1).
  - `.avatar-grid`: Igual que `#avatarGrid` (flex wrap gap 16px padding 16px 0).
  - `.avatar-category-tabs`: flex wrap, gap 10px, margin-bottom 16px.
  - `.avatar-category-tab`: background gradient dark, border 1px solid `#334155`, color `--text-main`, padding 10px 20px, border-radius 999px (píldora), size 15px, weight 700, letter-spacing 0.4px, uppercase, cursor pointer, shadow 0 2px 8px black, transition all 0.2s.
  - `.avatar-category-tab:hover`: border-color `--accent-secondary`, background rgba(59,130,246,0.12), color white, transform translateY(-1px).
  - `.avatar-category-tab.active`: background gradient 135deg rgba(59,130,246,0.35) ↔ rgba(59,130,246,0.12), border-color `--accent-secondary`, color white, shadow 0 0 0 2px `--accent-secondary-border`, 0 0 14px `--accent-secondary-shadow`.
  - `.avatar-user-tabs`: flex, gap 8px, margin-bottom 16px.
  - `.avatar-user-tab`: background rgba(30,41,59,0.8), border 1px solid `#334155`, color `--text-main`, padding 10px 18px, border-radius 8px, size 14px, weight 700, cursor pointer, transition all 0.2s, flex 1, display flex align-center gap 8px, user-select none.
  - `.avatar-user-input`: flex 1, min-width 70px, max-width 100%, bg transparent, border 1px dashed transparent, border-radius 6px, color inherit, font inherit, text-align center, padding 2px 6px, outline none, cursor text, transition border-color/background.
  - `.avatar-user-input::placeholder`: color inherit, opacity 0.55.
  - `.avatar-user-input:hover, .avatar-user-input:focus`: border-color `--accent-secondary`, bg rgba(255,255,255,0.07).
  - `.avatar-user-tab:hover`: border-color `--accent-secondary`.
  - `.avatar-user-tab.active`: bg rgba(59,130,246,0.14), border-color `--accent-secondary`, color `#93c5fd`.
  - `.avatar-user-tab[data-avatar-user="P2"].active`: bg rgba(245,158,11,0.14), border-color `#f59e0b`, color `#fbbf24`.
  - `.avatar-user-panel`: padding 16px, bg rgba(15,23,42,0.4), border 1px solid `--border`, border-radius 12px, margin-bottom 12px.
  - `.avatar-emoji-picker`: margin-top 16px, padding-top 14px, border-top 1px solid `--border`.
  - `.avatar-emoji-picker label`: weight 600, color `--text-main`, display block, margin-bottom 10px.
  - `.avatar-emoji-row`: flex wrap, align-items flex-start, gap 14px, weight 600, color `--text-main`.
  - `.avatar-emoji-group`: flex 1 1 260px, min-width 0.
  - `.avatar-emoji-group-label`: display block, size 13px, color `--text-main`, margin-bottom 6px.
  - `.emoji-picker-row`: flex wrap, gap 4px, padding 8px, bg `--bg-main`, border 1px solid `--border`, border-radius 8px, max-height 108px, overflow-y auto.
  - `.emoji-chip`: width 34px, height 34px, font-size 18px, flex row between, align-center, justify-center, bg `--bg-main`, border 1px solid `--border`, border-radius 8px, cursor pointer, transition transform/border-color/box-shadow 0.15s.
  - `.emoji-chip:hover`: transform translateY(-2px), border-color `--accent`, bg `--bg-card`.
  - `.emoji-chip.active`: border-color `--accent`, box-shadow 0 0 0 2px `--accent`, transform translateY(-1px).

- **Mazo de Avatares (deck) — vista alternativa:**
  - `.avatar-deck`: position relative, width 170px, height 250px, margin 22px auto 0, flex column align-items-center, gap 10px.
  - `.avatar-deck-stack`: position relative, width 100%, height 168px.
  - `.avatar-deck-card`: position absolute, top 0, left 50%, width 100%, height 100%, flex column align-center justify-center, gap 6px, bg rgba(30,41,59,0.8), border 1px solid rgba(59,130,246,0.22), border-radius 12px, padding 10px 8px, cursor pointer, transition all 0.25s, shadow 0 0 10px black, user-select none, text-center, overflow-hidden.
  - `.avatar-deck-card img`: width 72px, height 72px, border-radius 8px, object-fit cover, bg `--bg-main`.
  - `.avatar-deck-card.active`: z-index 10, transform translateX(-50%) scale(1), opacity 1, border-color `#3b82f6`, shadow 0 0 20px rgba(59,130,246,0.35).
  - `.avatar-deck-card:not(.active)`: z-index 1, opacity 0.55, transform translateX(-50%) translateY(12px) scale(0.86), pointer-events none, border-color rgba(59,130,246,0.12).
  - `.avatar-deck-arrow`: position absolute, top 50%, transform translateY(-50%), width 32px, height 32px, bg rgba(0,0,0,0.55), border 1px solid rgba(255,255,255,0.35), border-radius 50%, color white, font-size 16px, weight 700, display flex align-center justify-center, cursor pointer, z-index 20, transition background/transform 0.2s/0.1s, user-select none, line-height 1.
  - `.avatar-deck-arrow:hover`: background rgba(59,130,246,0.85), transform translateY(-50%) scale(1.15).
  - `.avatar-deck-arrow.left`: left -12px.
  - `.avatar-deck-arrow.right`: right -12px.
  - `.avatar-deck-counter`: font-size 12px, color `--text-main`, font-family `--font-mono`.

- **Toasts y Confirmaciones:**
  - `#toastBox`: position fixed, right 16px, bottom 16px, z-index 9999, flex column, gap 8px, max-width min(360px, 90vw).
  - `.toast`: padding 12px 16px, border-radius 8px, weight 600, color white, background `#334155`, shadow 0 8px 24px rgba(0,0,0,0.35), opacity 1, transition opacity/transform 0.4s.
  - `.toast.out`: opacity 0, transform translateY(8px).
  - `.toast-ok`: background `#15803d`.
  - `.toast-warn`: background `#b45309`.
  - `.toast-error`: background `#b91c1c`.
  - `.toast-info`: background `#1d4ed8`.
  - `.confirm-overlay`: position fixed, inset 0, z-index 10000, flex center, justify-center, padding 20px, bg rgba(0,0,0,0.65).
  - `.confirm-box`: width min(460px, 92vw), padding 20px, border 1px solid `--border`, border-radius 12px, bg `--bg-card`, shadow 0 20px 60px rgba(0,0,0,0.5).
  - `.confirm-msg`: margin 0 0 18px 0, color `--text-main`, size 15px, line-height 1.5, white-space pre-line.
  - `.confirm-actions`: flex row-end, gap 10px, wrap.
  - `.confirm-actions button`: min-width 96px.
  - `.confirm-cancel`: background `#6b7280`.
  - `.confirm-ok.danger`: background `#b91c1c`.

- **Selector de Temas (Theme Grid):**
  - `.theme-grid`: display grid, template-columns auto-fill minmax(180px, 1fr), gap 16px, margin-top 14px.
  - `.theme-card`: bg `--bg-card`, border 2px solid `--border`, border-radius 12px, padding 12px, cursor pointer, transition border-color/transform/box-shadow 0.2s, text-center.
  - `.theme-card:hover`: transform translateY(-2px), border-color `--accent`, shadow 0 8px 20px rgba(0,0,0,0.25).
  - `.theme-card.active`: border-color `--accent`, box-shadow 0 0 0 2px `--accent`.
  - `.theme-card-name`: margin-top 10px, weight 700, size 14px, color `--text-main`.
  - `.theme-card-check`: display block, margin-top 6px, size 12px, weight 700, color `--accent`, min-height 16px.
  - `.theme-preview`: height 90px, border-radius 8px, overflow hidden, display flex, border 1px solid rgba(0,0,0,0.15).
  - `.theme-preview .pv-sidebar`: width 36%, flex column gap 4px, padding 8px.
  - `.theme-preview .pv-bar`: height 8px, border-radius 3px.
  - `.theme-preview .pv-content`: flex 1, flex column gap 5px, padding 8px.
  - `.theme-preview .pv-line`: height 7px, border-radius 3px.
  - `.theme-preview .pv-line.short`: width 70%.
  - `.theme-preview .pv-block`: height 26px, border-radius 5px.
  - Tema `.oscuro` / `.claro` / `.neon` / `.otono` personalizan colores de sidebar/content/blocks dentro de `.theme-preview`.

- **Temas de Escenario karaoke (paletas del canvas y reglas legacy):**
  - `.karaoke-lyrics.theme-clasico`: background transparent.
  - `.karaoke-lyrics.theme-clasico .karaoke-live-line.active`: background transparent, `.karaoke-palabra-actual` color `#3b82f6`.
  - `.karaoke-lyrics.theme-moderno .karaoke-palabra-actual`: color `#06b6d4`.
  - `.karaoke-lyrics.theme-disco .karaoke-palabra-actual`: color `#facc15`.
  - `.karaoke-lyrics.theme-acustico .karaoke-palabra-actual`: color `#fcd34d`.
  - `.karaoke-lyrics.theme-fiesta .karaoke-palabra-actual`: color `#ff007f`.
  - `.karaoke-lyrics.theme-retrowave .karaoke-palabra-actual`: color `#00e5ff`.

- **Bienvenida (pantalla completa primera vez):**
  - `#welcomeOverlay`: position fixed, inset, z-index 9999, flex center, justify-center, padding 20px, overflow-y auto, bg `--bg-main`.
  - `#welcomeOverlay[hidden]`: display none.
  - `.welcome-card`: width 100%, max-width 640px, bg `--bg-card`, border 1px solid `--border`, border-radius 16px, shadow 0 20px 60px rgba(0,0,0,0.45).
  - `.welcome-card h1`: margin 0 0 10px, font-family `--font-display`.
  - `.welcome-card h2`: margin 18px 0 8px.
  - `.welcome-sub`: color `--text-main`, margin 0.
  - `.welcome-steps`: margin 0, padding-left 20px, display grid gap 8px.
  - `.welcome-step`: animation welcomeEntrar 0.25s ease.
  - `@keyframes welcomeEntrar`: from opacity:0 transformX(18px) to opacity:1 transform none.
  - `.welcome-dots`: flex center, gap 8px, margin 16px 0.
  - `.welcome-dots span`: width 10px, height 10px, border-radius 50%, bg `--text-muted`, opacity 0.4.
  - `.welcome-dots span.active`: opacity 1, bg `--accent`.
  - `.welcome-nav`: flex row, gap 10px.
  - `.welcome-nav button`: flex 1, size 1em.
  - `.welcome-nav button[hidden]`: display none.

- **Efectos y Estados Específicos:**
  - `#applyTapSyncBtn:disabled`: background `#14532d` !important, opacity 0.65, cursor wait.
  - `#redoTapSyncBtn:disabled`: opacity 0.55, cursor wait.
  - `.karaoke-lyrics`: display none !important (contenedor oculto, letra se pinta en canvas).
  - `.karaoke-live-line`: padding 0, margin 0, border-radius 0, color `--text-muted`, background transparent.
  - `.karaoke-live-line.active`: font-size 32px, weight 700, color white, background transparent.
  - `.karaoke-live-line.siguiente`: size 20px, color `#94a3b8`, weight 600.
  - `.karaoke-palabra-actual`: color `#facc15`, weight 700.
  - `.karaoke-palabra-pasada`: opacity 0.5.

- **Responsive (max-width: 768px):**
  - `.app`: flex-direction column (sidebar sobre contenido).
  - `.sidebar`: width 100%, flex-direction row, overflow-x auto, overflow-y hidden, padding 10px, gap 8px, align-items center.
  - `.sidebar h2`: margin-bottom 0, white-space nowrap.
  - `.sidebar button`: flex 0 0 auto, min-height 44px.
  - `.afinador-hero`: min-height calc(100dvh - 40px).
  - `.afinador-overlay`: padding 16px.
  - `.afinador-header`: flex column (column-direction column), en vez de row.
  - (más reglas responsive para controles y layout)

- **Mecanismo de Temas Dinámicos:**
  - `[data-theme="claro"]`: Sobreescribe todas las variables `--bg-main` `#ddf2f0`, `--bg-sidebar` `#eaf7f5`, `--bg-card` `#ffffff`, `--text-main` `#111111`, `--text-muted` `#111111`, `--accent` `#8c73b9`, etc. También fuerza `color: #111111` en body y elementos específicos (h1-h3, p, span, label, small, .card, .section-desc). Los buttons sidebar cambian a gradient amarillo/café. `.sidebar button:hover` cambia a rojo `#e97f96`. `.sidebar button.active` a morado `#8c73b9`.
  - `[data-theme="neon"]`: Variables dark theme con accent cian `#06b6d4`, danger rojo `#ff4d4d`, accent-secondary azul `#38bdf8`. Sidebar dark con hover cian.
  - `[data-theme="otono"]`: Variables warm theme con bg `#2b1a0e`, `--text-main` `#f3e5c8`, `--text-muted` `#b0a08a`, `--accent` `#f0a868`, `--accent-hover` `#e07b39`. Fuerte override de fuentes: `font-family: Arial, Helvetica, sans-serif !important` en body *, y `Orbitron` para títulos/y `JetBrains Mono` para display/código. Sidebar gradient marrón `#6b4226` ↔ `#3a2515`.

- **Interacción con Archivos JavaScript:**
  - Las clases CSS son consumidas por los módulos `modules/config.js`, `modules/biblioteca.js`, `modules/karaoke.js`, y `modules/afinador.js` a través de IDs y atributos `data-theme`. No hay imports directos de CSS; los estilos se aplican por medio de la inclusión `<link rel="stylesheet">` en `index.html` o mediante inyección programática. La política de caché y la regla de no incrementar `?v=` viven en `AGENTS.md` y `vercel.json`.

- **IDs DOM referenciados en selectores CSS:** La lista canónica de biblioteca está en la sección `modules/biblioteca.js`; aquí se añaden los selectores globales `#toastBox`, `#confirmOverlay`, `#welcomeOverlay`, `#welcomeCard`, `#themeGrid`, `#avatarGrid`, `#librarySearchInput`, `#applyTapSyncBtn`, `#redoTapSyncBtn`, `.karaoke-lyrics`, `.karaoke-live-line`, `.karaoke-palabra-actual` y `.karaoke-palabra-pasada`. Las reglas `.karaoke-lyrics` son legacy: la letra se pinta en el canvas.

## Registro de FIX citados en la documentación

- **FIX #9:** token `karaokeLoopSession` para invalidar cadenas de `requestAnimationFrame` en `karaoke.js`.
- **FIX #10:** contrato `{ ok, item, error }` de `saveToLibrary()` y validación de `result.ok` en `biblioteca.js`.
- **FIX #14:** token `karaokeStartSession` para invalidar inicios de grabación en vuelo en `karaoke.js`.
- **FIX #20:** ~~alternancia `loopTick` (~30 fps)~~ → **eliminado**; bucle a 60fps fijos, detección de pitch en worker.
- **FIX #25:** guard explícito de `window.CloudflareStorage` en `saveLibraryItemToSupabase()` (`biblioteca.js`).
- **Nuevos FIX en esta versión:**
  - **FIX barra proporcional:** ancho de barra = `Math.max(3, duración * pixelsPerSecond)` (antes `Math.max(25, ...)`).
  - **FIX ventana visible dinámica:** `visibleSeconds` calculado desde `track.duration`.
  - **FIX seek-safe pitch history:** limpieza automática al detectar salto >500ms en `currentTime`.
  - **FIX score separado del dibujo:** `accumulateScore` llamado desde `loop()`, no desde `drawRegion()`.
  - **FIX estimación por sílabas:** `ensureTextLineTimings` usa `countSyllables` en lugar de longitud de texto.
  - **FIX midiToY cacheado:** LUT por región en `midiToYCache` Map.
  - **FIX bucle 60fps:** eliminada alternancia `loopTick`; pitch detection en cada frame (worker no bloquea).

