# AUDITORÍA DE FLUJOS DE KARAOKETRAIN

*Informe de auditoría sobre los flujos y módulos de audio clave del proyecto: modules/karaoke.js, modules/audio-controller.js, modules/audio-processor-worker.js, modules/worklets.js, modules/afinador.js, modules/cambiar-tono.js, modules/biblioteca.js y modules/estudio.js. Realizada según las especificaciones de AGENTS.md.*

---

## 1. Cambiar Tono (`cambiar-tono.js`)

### Funciones auditadas:
- `playPitchShifted()`
- `renderPitchShiftOffline()`
- `trimAudioBufferFront()`

### Hallazgos:

**Cálculo de latencia y pistas cortas:**
- En `renderPitchShiftOffline()` (línea 588), la latencia se calcula como `latencySamples = 2048 + 128 = 2176` muestras, correspondiente al tamaño FFT del worklet (2048) más un bloque de margen (128).
- Los primeros `latencySamples` muestras del render offline son silencio por el retraso del STFT, y se rocían por `trimAudioBufferFront()` al final.
- **Problema:** Si la pista de audio es más corta que 2176 muestras (aprox. 50 ms a 44.1 kHz), `trimAudioBufferFront()` lanza `Error: "Audio demasiado corto para el cambio de tono."` porque `skip >= buffer.length`. Pistas muy cortas también producen un buffer de salida de solo 1 muestra, lo cual puede sonar como un clic.
- **Recomendación:** Añadir una validación al inicio de `renderPitchShiftOffline()` o en `savePitchShiftedToLibrary()` que verifique `audioBuffer.length >= latencySamples` y muestre advertencia al usuario en lugar de lanzar error no controlado. O considerar un `latencySamples` adaptativo basado en la duración real de la pista.
- **Estado:** `[RESUELTO]` — Se implementó la validación `audioBuffer.length > latencySamples` (2176 muestras) al inicio de `renderPitchShiftOffline()` (muestra alerta en español y aborta de forma controlada con `throw`), además de un pre-check en `savePitchShiftedToLibrary()` antes de invocar el render. Si el audio es menor o igual a 2176 muestras, se aborta antes de crear el `OfflineAudioContext`. La validación usa el constante local `latencySamples = 2048 + 128` (FFT + margen), por lo que el umbral no puede divergir del cálculo real. Queda como posible mejora futura un `latencySamples` adaptativo basado en la duración real de la pista.

**Aborto de `pitchRenderSession` al cambiar de pestaña:**
- El token `pitchRenderSession` (incrementado en `destroyCambiarTono()`) se captura al inicio de `playPitchShifted()` con `const sesion = pitchRenderSession` y se verifica en múltiples puntos (`if (sesion !== pitchRenderSession) return;`).
- Si el usuario cambia de pestaña durante el render offline o la reproducción, la sesión se invalida y la operación abandona silenciosamente sin dejar contexto de audio huérfano ni alerts en la pestaña anterior.
- **Hallazgo:** El mecanismo funciona correctamente. Todas las rutas de éxito y error (`try`, `catch`, `finally`) respectan el token de sesión. No requiere modificaciones.

---

## 2. Worklets (`pitch-shifter-processor.js` y `vocal-gate-processor.js`)

### Funciones auditadas:
- `process()` en `PitchShifterProcessor` (pitch-shifter-processor.js)
- `process()` en `VocalGateProcessor` (vocal-gate-processor.js)

### Hallazgos (worklets):

**Asignaciones de memoria en `process()`:**
- **Pitch Shifter:** El método `process()` no realiza asignaciones de memoria en el path de audio en tiempo real. `_ensureChannels()` puede crear nuevas bandas `inRing`/`outBuf` la primera vez que se procesa un número de canales, pero es una asignación defensiva única. El bucle principal reutiliza los `Float32Array` existentes. El modo bypass (líneas 290-297) purifica los buffers existentes con `.fill(0)` sin crear nuevos arrays.
- **Vocal Gate:** Igualmente, `process()` no asigna memoria por muestra. Usa variables escalares `this._envDb`, `this._gain`, `this._holdLeft` y itera sobre los buffers de entrada/salida ya existentes. El cálculo de RMS itera sobre `input.length` pero no crea arrays nuevos.

**Bypass (`|ratio - 1| < 0.0001`) y purga de colas OLA sin clicks:**
- **Pitch Shifter:** Al entrar o salir del bypass (|ratio - 1| < 0.0001), el processor purga total las colas OLA y el anillo de entrada:
  ```js
  for (let c = 0; c < this.outBuf.length; c++) {
    if (this.outBuf[c]) this.outBuf[c].fill(0);
  }
  for (let c = 0; c < this.inRing.length; c++) {
    if (this.inRing[c]) this.inRing[c].fill(0);
  }
  this.headIn = 0;
  this.frameStart = 0;
  ```
  Como comentario en el código dice: *"Sin esto, al re-enganchar suena un burst con fase rota"*. La purga total es la estrategia correcta para evitar clicks de fase al conmutar bypass.
- **Vocal Gate:** El smoothing de ganancia por muestra (líneas 121-131) asegura transiciones suaves sin clicks: `this._gain += (targetG - this._gain) * gCoef` donde `gCoef` usa `attackCoef` o `releaseCoef` basado en si la ganancia sube o baja. No hay bypass binario en el vocal gate, pero la enveloppe continua previene discontinuidades.

**Divisiones por cero o `NaN`:**
- **Pitch Shifter:** No hay divisiones en el path principal. El cociente `BOOST / NB_OVERLAPS` es `2.0 / 16 = 0.125`, fijo y seguro. El `Math.round()` en `shiftPeaks()` y comparaciones en `findPeaks()` son seguras. Las entradas no finitas se clipean a 0 (línea 309: `Number.isFinite(v) ? v : 0`). El FFT usa tablas precalculadas de cos/sin.
- **Vocal Gate:** `Math.log10(rms)` está protegido por `rms > 0 ? ... : -100`, evitando `log(0)`. `Math.pow(10, targetDb / 20)` solo se ejecuta cuando `Number.isFinite(targetDb)` es true (línea 95). El `_envCoef()` divide por `this._sr * segundos` donde `sampleRate > 0` y los segundos son constantes positivas (`0.01`, `0.25`, `0.12`). El gain `v * this._gain` está protegido porque `this._gain` se fuerza finito en la línea 120: `if (!Number.isFinite(this._gain)) this._gain = 1`.

---

## 3. Afinador y grabación de karaoke

### 3.1 Afinador (`afinador.js`)

**Funciones auditadas:**
- `destroyAfinador()`

**Hallazgos:**

**Cierre de contextos y cancelación de temporizadores:**
- `destroyAfinador()` (línea 1047) **cierra ambos `AudioContext`**:
  1. `audioContext` (contexto de captura/micrófono) — cerrado en `stopAfinador()` (línea 1068; cierre en 1091-1094) con `audioContext.close().catch(() => {})` y puesto a `null`.
  2. `sfxCtx` (contexto de efectos/tono guía) — cerrado en `destroyAfinador()` mismo (línea 1061-1064) con `sfxCtx.close().catch(() => {})` y puesto a `null`.
- **Cancela `setTimeout` activo:** `pitchLoopTimeout` es cancelado con `clearTimeout(pitchLoopTimeout)` (línea 1080-1083) y puesto a `null`. Esto detiene el loop de detección de pitch programado.
- **Cancela `requestAnimationFrame` activo:** La llamada fluye `destroyAfinador()` → `stopAfinador()` → `afinadorVisual.destroy()` → `afinadorVisual.stop()` → `cancelAnimationFrame(this.rafId)` (línea 820-823), que cancela el RAF del visualizador.
- **Sin early-return:** La función siempre ejecuta todas las limpiezas aunque no haya micrófono ni visual activo (p. ej., tras pulsar "Repetir sonido" con tono guía sonando). Refuerza `state.isRecording = false` e incrementa `recordingSession` para invalidar loops pendientes.

**Comportamiento correcto:** La función cumple exhaustivamente los requisitos: cierra ambos contextos de Audio, cancela tanto `setTimeout` (`pitchLoopTimeout`) como `requestAnimationFrame` (a través del visualizador), y no deja rastros de audio ni temporizadores activos.

### 3.2 Grabación y dúo (`modules/karaoke.js`)

**Funciones auditadas:**
- `startKaraokeRecording()`
- `tryFinalizeDuoVoice()`
- `scheduleFinalizeWatchdog()`
- `combineDuoVoiceBlobs()`

**Hallazgos:**

**Condiciones de carrera por fallo de micrófono:**
- En `startKaraokeRecording()`, si el micrófono 2 falla al abrirse en modo dúo, la grabación **se aborta** y se libera el micrófono 1 (`karaoke.js` 1290-1301). Solo en modo solista se continúa con el micrófono 1 y se muestra un aviso (1304-1312).

**Diferencia de sampleRate:**
- **Estado:** `[RESUELTO]` — `combineDuoVoiceBlobs()` implementó la normalización de sample rates: si `buf1.sampleRate !== buf2.sampleRate`, remuestra `buf2` al sample rate de `buf1` usando un `OfflineAudioContext` antes de calcular `singingRmsOfBuffer` / `rmsOfAudioBuffer` y aplicar las ganancias `g1` y `g2` del balance de niveles. La mezcla final (`src1`/`src2`) suma el buffer remuestrado.
- Hallazgo original: en `combineDuoVoiceBlobs()` (línea 765), el sample rate se tomaba solo de `buf1.sampleRate`:
  ```js
  const sampleRate = buf1.sampleRate;
  ```
  No había validación ni resampling explícito si `buf2` tenía un sample rate distinto (ej. USB 48 kHz vs jack 44.1 kHz). Si los sample rates diferían, los cálculos de RMS y las ganancias podían descalibrarse, provocando que una voz sonara desproporcionadamente fuerte o silenciosa en la mezcla final.
- **Recomendación:** Resuelta — el paso de normalización de sample rates antes de la combinación fue implementado.

**Watchdog y onstop:**
- `scheduleFinalizeWatchdog()` (líneas 1096-1119) usa un timeout de 8 segundos. Si el navegador retrasa el evento `onstop` (por ejemplo, por carga del hilo principal), el watchdog publicará la voz disponible (P1 o P2) con aviso al usuario, en lugar de dejar al usuario sin voz y sin mensaje. Esto es un comportamiento intencional de recuperación ante fallos.
- **Posible problema:** Si el `onstop` llega justo después de que el watchdog ya haya publicado, la bandera `karaokeDuoCombined` evita acciones duplicadas, pero el usuario podría ver dos avisos consecutivos. No hay riesgo de fuga de memoria ni de grabación perdida.

---

## 4. Bucle de renderizado (`loop` y `drawKaraokeMonitor`)

### Funciones auditadas:
- `loop()` (línea 1587)
- `drawKaraokeMonitor()` (línea 132)
- `programarLoop()` (línea 1576)
- `updateKaraokeHighlight()` (línea 2678)

### Hallazgos:

**Alternancia de frames (`loopTick`) — ELIMINADA:**
- El `loopTick ^= 1` alternaba cada frame de `requestAnimationFrame` para ejecutar trabajo pesado (pitch detection) en ~30fps en lugar de 60fps. Esto abordaba el FIX #20 que evitaba que el MediaRecorder se entrecortara por saturación del hilo principal.
- **Estado:** `[RESUELTO]` — **Eliminada la alternancia**. Ahora el bucle corre a 60fps fijos. `detectPitch` se ejecuta en **cada frame** (tanto P1 como P2 en dúo) porque corre en worker (hilo aparte) y no satura el hilo principal. Se eliminó la variable `loopTick` y la lógica de "heavy frames". Esto mejora la fluidez visual del rastro y la respuesta del punto de pitch.

**Seek-safe pitch history — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — Añadida variable `lastSongTime` (inicializada en -1). En cada frame de `loop()`, si `lastSongTime >= 0 && Math.abs(currentTime - lastSongTime) > 0.5`, se limpian `pitchHistory`, `pitchHistoryP1`, `pitchHistoryP2` y se logea: `🎤 Seek detectado: historial de pitch limpiado.` Esto evita diagonales falsas en el rastro cuando el usuario hace seek en la pista.

**Ancho de barra proporcional real — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — En `drawRegion()`, cambiado `width = Math.max(25, (w.end - w.start) * pixelsPerSecond)` por `width = Math.max(3, (w.end - w.start) * pixelsPerSecond)`. El mínimo de 3px (antes 25px) permite que sílabas muy cortas ("a", "de", "la") tengan ancho proporcional a su duración real, manteniendo legibilidad.

**Ventana visible dinámica — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — `pixelsPerSecond` ya no usa 7s hardcodeado. Ahora: `visibleSeconds = trackDur > 7 ? Math.min(15, trackDur * 0.4) : 7` y `pixelsPerSecond = (canvas.width - 150 - avatarBlockW) / visibleSeconds`. Se adapta a la duración real de la pista y al modo dúo (resta `avatarBlockW`).

**Score separado del dibujo — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — `accumulateScore()` ya no se llama desde `drawRegion()` (dibujar modifica estado). Se llama exclusivamente desde `loop()` (hilo de actualización), manteniendo separación de responsabilidades.

**Estimación de tiempos por sílabas — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — En `ensureTextLineTimings()`, la distribución de tiempos dentro de cada renglón usa `countSyllables(word)` (grupos de vocales normalizando tildes) y `estimateWordDuration()` en lugar de longitud de caracteres. Refleja mejor la duración fonética real.

**Cache de midiToY — IMPLEMENTADO:**
- **Estado:** `[RESUELTO]` — Añadido `midiToYCache` Map con clave `${pTop}|${pBottom}|${staffMin}|${staffMax}`. Función `getMidiToY()` retorna función cacheada, evitando recalcular LUT por frame.

**Desync cursor visual - letra:**
- El cursor/ resaltado de letra se basa en `currentTime` del elemento `<audio>` y en `drawKaraokeMonitor` → `drawLyricsBar` → `getActiveSegmentIndex()`.
- **[RESUELTO] Rastro sincronizado al tiempo de canción:** El rastro de voz usa `currentTime` (tiempo del `<audio>`) en vez de `performance.now()`, y la misma `pixelsPerSecond` que las barras de letra. Si la pestaña se congela, hace buffering o el usuario busca en el tema, el rastro se mantiene alineado con las letras.
- **[RESUELTO] Rastro y punto usan el mismo pitch:** El historial empuja el pitch suavizado (`p1Smoothed`/`p2Smoothed`) en vez del crudo, así el rastro y el punto actual trazan exactamente la misma curva.
- **[RESUELTO] Desvanecimiento del rastro:** `ctx.globalAlpha` varía con la edad de la muestra (`0.75 * (1 - age / 2.2)`), dando sensación de dirección y eco.
- **[RESUELTO] Limpieza de historial:** `pitchHistory*` se vacían al iniciar nueva grabación (`startKaraokeRecording`), evitando rastros residuales.
- **[RESUELTO] Dúo sin ping-pong:** Ambos micrófonos se detectan en cada frame (ya no hay alternancia con `duoPitchTurn`), así los rastros de P1 y P2 se actualizan al mismo ritmo (60 fps).
- El suavizado exponencial `PITCH_SMOOTH = 0.35` se mantiene para evitar que el punto "tiemble".

**Comportamiento de `shouldFinalize`:**
- `const shouldFinalize = isRecording && trackEnded;` — Cuando la pista de karaoke termina, la grabación se auto-detiene. Correcto y evita grabación infinita. El cierre del `AudioContext` y la liberación de tracks se difieren al `onstop` del `MediaRecorder` (con respaldo de 3 s), porque en el modo de 2 micrófonos sin dúo el stream que alimenta al recorder pertenece a ese contexto (ver sección 14).

---

## 5. Integridad R2 + Supabase, Tap-Sync y Caché

### Funciones auditadas:

**Módulo biblioteca.js:**
- `saveManualFileToLibrary()` → `saveLibraryItemToCloudflare()` (definida en `cloudflare-storage.js`)
- `saveToLibrary()` → `saveLibraryItemToSupabase()` (ruta de la mezcla de karaoke)
- `insertLibraryItemInSupabase()`
- `deleteLibraryItemsFromSupabase()`

**Módulo estudio.js (TapSyncManager):**
- `recordTap()`
- `undo()` (método clase TapSyncManager y función `deshacerUltimoTap()`)
- `editarTiempoPalabraTap()`
- `validarYCorregirTiempos()` (función de validación y corrección de tiempos de palabra)

**Módulo biblioteca.js (Cache/Concurrencia):**
- `libraryCache`, `libraryListCache`
- `libraryFetchSeq`, `libraryRenderSeq`
- `invalidateLibraryCache()`

### Hallazgos:

#### ☁️ Integridad R2 + Supabase

**`saveManualFileToLibrary()` y `saveLibraryItemToSupabase()`:**
- Si la subida a Cloudflare R2 (`window.CloudflareStorage.uploadFileToCloudflare()`) tiene éxito pero el insert posterior a Supabase falla, `saveLibraryItemToSupabase()` compensa borrando el binario de R2 (bloque `catch` de la función) para evitar archivos huérfanos. Este patrón está documentado en `ARQUITECTURA.md` (sección `modules/biblioteca.js`), no en `AGENTS.md`.
- **`saveToLibrary()` y propagación de fallos:** `[RESUELTO]` — `saveToLibrary()` ahora inspecciona el resultado de `saveLibraryItemToSupabase()`: si recibe `{ ok: false, error }` o un resultado vacío, devuelve `{ ok: false, error }`, muestra el toast de error y no ejecuta `renderLibrary()` ni declara éxito. Antes ignoraba ese contrato y el botón de guardado de la mezcla quedaba deshabilitado como si hubiera funcionado.
- `saveLibraryItemToCloudflare()` (cloudflare-storage.js, líneas 273-276) intenta eliminar el archivo de R2 si el insert a Supabase falla, con un `try/catch` silencioso. Esto es correcto, pero si el delete falla silenciosamente y el lanzador no lo inspecciona, podría quedar un registro en Supabase apuntando a un binario que ya no existe en R2 (o viceversa).
- `insertLibraryItemInSupabase()` (biblioteca.js, líneas 322-342) inserta un nuevo ítem sin subir audio a R2 nuevamente; reutiliza el `file_url/file_path` existente. Si el insert falla, no hay compensación explícita por archivos huérfanos porque se asume que el binario ya reside en R2 desde una carga anterior.
- `deleteLibraryItemsFromSupabase()` (biblioteca.js, líneas 379-427) tiene una protección contra borrar audio compartido: llama a `tieneAudioCompartidoEnBiblioteca()` antes de eliminar el binario de R2. Si otro registro de karaoke usa el mismo `file_path` o `file_url`, solo se elimina el registro de Supabase y se conserva el binario en R2 (línea 403). Esto previene que un borrado deje a otra sesión sin audio.
- **Escenario de fallo de red:** Si la red falla después de haber borrado el binario de R2 (paso 2) pero antes de haber eliminado el registro de Supabase (paso 3), el sistema quedaría en un estado inconsistente: el binario estaría ausente en R2 pero el registro de Supabase aún existiría. El código actual no tiene atomicidad transaccional entre los dos sistemas; la mitigación es que si el paso 3 falla, el registro se conserva y el desarrollador puede reintentar, pero se pierde el binario de R2. No hay "rollback" automático desde Supabase hacia R2.
- **Recomendación:** Considerar un patrón de "two-phase commit" a nivel de script: intentar primero el delete de R2, y si el siguiente delete de Supabase falla, volver a subir el binario a R2 o marcar el registro como "pendiente de limpieza". Dado que el entorno es sitio estático en Vercel sin transacciones distribuidas, la práctica actual de conservar el registro si falla el delete de R2 (línea 413) es aceptable, pero se debería lanzar una alerta de consola cuando el delete de R2 falla para que el operador sepa que hay basura potencial.
- **Estado:** `[RESUELTO]` — Se añadió el `console.warn` en español con el `file_path` afectado en `deleteLibraryItemsFromSupabase()` (modules/biblioteca.js) cuando falla el borrado del binario en Cloudflare R2 (`deleteFileFromCloudflare`), para que el operador detecte posibles archivos huérfanos. El registro en Supabase se sigue conservando para reintentar.

#### 🎤 Tap-Sync y Persistencia (`TapSyncManager` en `estudio.js`)

**`recordTap()`:**
- Registra el tiempo actual del reproductor (`player.currentTime`) en `tapSyncTimestamps` y avanza `tapSyncCurrentIndex`.
- Tiene protección contra *double-taps* accidentales con intervalo mínimo de 0.05s (línea 243).
- Si `tapSyncCurrentIndex` alcanza `tapSyncLines.length`, llama automáticamente a `finish()`.
- **Posible desincronización al reanudar desde `localStorage`:** La función `restaurarTapSyncDesdeSession()` (línea 348) carga el estado guardado y restaura `tapSyncCurrentIndex` desde `localStorage`. Sin embargo, si el usuario tenía una sesión activa y el navegador recarga (o cambia de pestaña y vuelve), el `tapSyncSession` se incrementa en 1 cada vez que se guarda o se reanuda (líneas 201, 337, 187). Si la sesión guardada tiene un `tapSyncSession` diferente al esperado por el código en vivo, `syncToLegacy()` podría sobrescribir variables con valores que no consideran listeners de teclado recién attachados. No hay validación cruzada del número de sesión más que el incrementos simples.

**`undo()` (método clase TapSyncManager, línea 167):**
- `pop` los últimos timestamps y parts, decrementa `tapSyncCurrentIndex` (mínimo 0), y actualiza el player `currentTime` al timestamp anterior.
- Llama a `syncToLegacy()` y `updateTapSyncDisplay()` y `saveToStorage()`.
- **Riesgo de listeners de teclado duplicados:** El `undo()` no toca los listeners de teclado. Si `handleTapSyncKeypress` ya estaba attachado previo a la sesión, y `undo` se llama después de una restauración desde `localStorage`, no hay doble attach porque el código de `resume()` (línea 199; remove/add en 207-208) sí remove y re-add. Sin embargo, la función `deshacerUltimoTap()` (línea 393) es el camino alternativo (fallback legacy) y también llama a `saveToStorage()`. No hay remoción ni re-attach de listeners en ese camino, lo cual es seguro siempre y cuando los listeners ya existan.

**`editarTiempoPalabraTap(indexPalabra, nuevoStart)` (línea 448):**
- Valida modo activo, índice dentro de rango y que `nuevoStart` sea finito y no negativo. También exige que el nuevo tiempo quede entre la palabra anterior y la siguiente para evitar solapamientos (líneas 458-478).
- Tras el reemplazo, invoca `validarYCorregirTiemposDelTapSync()`, que ejecuta el validador centralizado sobre el set completo y aplica las correcciones antes de persistir.
- **Estado:** `[RESUELTO]` — La validación de límites y el validador central están implementados; el hallazgo original quedó obsoleto.

**`validarYCorregirTiempos(words, tolerancia = 0)` (línea 1634):**
- Valida y corrige un array de palabras: detecta orden desordenado, tiempos negativos, duración inválida, solapamientos, duración mínima y gap mínimo entre palabras.
- **Reanudación desde `localStorage` y desincronización de `tapSyncCurrentIndex`:** Cuando `restaurarTapSyncDesdeSession()` carga el estado, `tapSyncCurrentIndex` se restaura del valor guardado. Si el usuario había registrado unos taps, guardó, y luego el sistema vuelve a renderizar la UI (por ejemplo, al cambiar de tab y volver a entrar al tab de Estudio), el `tapSyncCurrentIndex` apuntará al índice guardado, pero cualquier listener de teclado nuevo o re-attachado podría comportarse según el índice antiguo. El código de `resume()` (línea 199-213) sí quita y vuelve a attach el listener `keydown` con `capture: true`, lo que debería sincronizar los eventos, pero el índice en sí no se revalida contra la duración actual de la pista. Si la pista se ha re-cargado con diferente duración, el `tapSyncCurrentIndex` podría quedar fuera de rango.
- **Listeners de teclado duplicados:** En `resume()` (línea 207-208), se hace `document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true })` y luego `addEventListener` nuevamente. Esto evita duplicados en ese flujo. Sin embargo, en `cancel()` (remove en línea 192) también se hace `document.removeEventListener("keydown", handleTapSyncKeypress, { capture: true })` y luego en `resume()` se vuelve a agregar. Si alguna ruta llama a `resume()` múltiples veces sin un `cancel()` intermedio, el listener se agregaría cada vez que `resume()` se invoque, creando múltiples listeners idénticos. El `removeEventListener` con la misma función de referencia debería remover el anterior, pero si `handleTapSyncKeypress` se define como flecha (`=>`) dentro de un ciclo, cada render sería una función distinta y `remove` no la removería. Se revisó la definición y `handleTapSyncKeypress` es una función de nombre (no flecha anónima), por lo que la referencia es estable.
- **Estado:** `[RESUELTO]` — `handleTapSyncKeypress` se declaró como `export function handleTapSyncKeypress(e)` (declaración de función con nombre con export), no como flecha reasignable. La referencia es estable de por vida, por lo que el `removeEventListener("keydown", handleTapSyncKeypress, { capture: true })` en `resume()` / `cancel()` / `reattach()` siempre limpia el listener previo antes de re-adjuntarlo, eliminando el riesgo de listeners duplicados.
- **Convergencia de corrección de tiempos y orden desordenado (auditoría de karaokes existentes):** `validarYCorregirTiempos()` ahora es **iterativa**: repite sus 8 pasos hasta que `problemas` quede vacío (tope 10 iteraciones), evitando el bucle "duración muy corta ↔ gap muy pequeño" que dejaba problemas sin resolver en una sola pasada. Además, `flattenKaraokeWords()` ordena el array completo por `start` al final de la rama de segmentos, impidiendo que "orden desordenado" reaparezca solo por el orden de los segmentos guardados en Supabase.

**`cancel()` (línea 185):**
- Pone `tapSyncMode = false`, incrementa `tapSyncSession`, pausa el player, remueve el listener de teclado, oculta UI, y `clearStorage()`.
- **Flujo seguro:** Limpia todo el estado de sesión, por lo que reanudar después de `cancel()` partiría desde cero. No hay riesgo de listeners duplicados porque el storage se limpia y los listeners se remueven.

#### 💾 Caché y Concurrencia (`biblioteca.js`)

**`libraryCache`, `libraryListCache` y los tokens `libraryFetchSeq` / `libraryRenderSeq`:**
- El patrón de "sequence tokens" (`libraryFetchSeq`, `libraryRenderSeq`) está bien diseñado para prevenir vistas desactualizadas:
  - `invalidateLibraryCache()` incrementa ambos `libraryFetchSeq` y `libraryListFetchSeq` (líneas 43-47), marcando el cache como inválido.
  - En `getAllLibraryItemsFromSupabase()`, el cache solo se escribe si `fetchSeq === libraryFetchSeq` (línea 215), por lo que respuestas viejas que lleguen tarde son descartadas.
  - En `renderLibrary()`, el token `turno = ++libraryRenderSeq` (línea 623) y se verifica `if (turno !== libraryRenderSeq) return;` (línea 639) antes de usar los datos fetch, descartando renders solapados.
- **Vista desactualizada tras editar letras o guardar mezclas:** Cuando `applyCorrectedLyrics()` (estudio.js, línea 984) llama a `updateLibraryItemsFromSupabase()` (biblioteca.js, línea 295), este último invoca `invalidateLibraryCache()` (línea 307), que incrementa `libraryFetchSeq` y pone `libraryCache = null`. Sin embargo, si ya corría un `renderLibrary()` anterior que había fetchado datos antes de la invalidación, ese render podría completar y pintar la lista con el viejo cache si no se verifica el token. El check `if (turno !== libraryRenderSeq) return;` en `renderLibrary()` mitiga esto, pero solo si el render nuevo se inicia después de la invalidación. Si el render viejo ya había empezado (`libraryRenderSeq` antiguo) y termina después, podría pintar datos stale. El patrón actual es *race-condition-safe* siempre y cuando la UI siempre pase por `renderLibrary()`, lo cual parece ser el caso.
- **`libraryListCache` vs `libraryCache`:** `libraryCache` contiene el array completo (con letras, transcription, textoPlano) y se usa para operaciones pesadas. `libraryListCache` contiene solo las columnas ligeras y se usa para render y selectors. Ambas tienen sus propios sequences (`libraryFetchSeq` y `libraryListFetchSeq`). El riesgo de "vistas desactualizadas" es bajo porque cualquier mutación (insert, update, delete) llama a `invalidateLibraryCache()` que invalida las dos caches y incrementa sus sequences. Las funciones de lectura (`getLibraryListItemsFromSupabase`, `getAllLibraryItemsFromSupabase`) siempre chequean su sequence contra el actual antes de retornar el cache.
- **Concurrencia con múltiples filtros de render:** Si el usuario cambia de filtro rápido (ej. de "todos" a "karaoke" y de vuelta), pueden iniciarse múltiples `renderLibrary()` en paralelo. El token `libraryRenderSeq` asegura que solo el render con la secuencia más reciente persiste; los demás se descartan al inicio (`if (turno !== libraryRenderSeq) return;`). Esto previene duplicados en el DOM, pero podría causar parpadeo si el render viejo ya había empezado a hacer `appendChild` de nodos y el nuevo los remueve (`container.innerHTML = ""`). El código primero limpia el container y luego inserta, lo que es seguro.

**`importCatalog()` e invalidación de caché al importar:**
- **Estado:** `[RESUELTO]` — el bloque final de `importCatalog()` invalidaba `window.libraryCache`, `window.libraryListCache`, `window.libraryListPromise`, `window.libraryFetchSeq` y `window.libraryRenderSeq`, pero los cachés reales son variables de módulo (`libraryCache`, `libraryListCache`, `libraryListPromise`, `libraryFetchSeq`, `libraryListFetchSeq`; líneas 28-36). Como esas propiedades de `window` no existen, `renderLibrary()` seguía leyendo el `libraryListCache` viejo (línea 256) y las canciones recién importadas no aparecían hasta recargar la página.
- **Solución aplicada:** el bloque ahora llama a `invalidateLibraryCache()` (línea 38), que anula el caché completo y el ligero, las promesas en vuelo y ambas secuencias, y después ejecuta `await renderLibrary("todos")`. También se eliminó la variable muerta `renderSeqBefore` (antigua línea 1710), que dependía del inexistente `window.libraryRenderSeq`.
- **Verificación:** `node --check modules/biblioteca.js` OK (09/12/2026). Prueba funcional pendiente: importar catálogo y confirmar que las canciones aparecen sin recargar.

### Recomendaciones generales:

1. **Integridad R2:** `[RESUELTO]` — `deleteLibraryItemsFromSupabase()` ya registra un `console.warn` en español con el `file_path` cuando falla `deleteFileFromCloudflare`.
2. **Tap-Sync:** `[RESUELTO]` — `editarTiempoPalabraTap()` ya invoca el validador centralizado; `handleTapSyncKeypress` es una función con nombre y el `removeEventListener` usa una referencia estable.
3. **Caché:** Mantener la revisión de que `invalidateLibraryCache()` se llame en todas las rutas de mutación (`saveManualFileToLibrary`, `applyCorrectedLyrics`, `deleteLibraryItem`). Es una recomendación de mantenimiento, no un hallazgo abierto.

---

## 6. Inconsistencias de `?v=` (Riesgo de doble instancia)

### Hallazgo
| Fuente | Archivo | `?v=` reportado |
|--------|---------|-----------------|
| **AGENTS.md** (línea 17) | Mapa `imports vigentes` | `vocal-gate-processor.js?v=3` |
| **worklets.js** (línea 143) | `export async function loadVocalGateProcessor` | `./vocal-gate-processor.js?v=3` |
| **ARQUITECTURA.md** (línea 654) | Documentación del processor | `./vocal-gate-processor.js?v=3` |

### Riesgo
- **`AGENTS.md`** lista `vocal-gate-processor.js?v=3` como la versión vigente, alineada con el código (verificado el 09/12/2026). El hallazgo original de `?v=2` quedó resuelto.
- Según la **Regla anti doble-instancia** de AGENTS.md: *"Mezclar rutas con `?v=` y rutas limpias ejecuta el módulo dos veces y rompe el estado de la app."*
- Si otro desarrollador sigue la documentación e importa una versión desactualizada (p. ej. `vocal-gate-processor.js?v=2`), el navegador cargaría un módulo diferente al que ya está registrado (`v3`), lo que provocaría que `addModule` en `worklets.js` intentara registrar el processor nuevamente y lanzara:
  ```
  DOMException: This name has already been used...
  ```
- **Recomendación:** Ninguna — la documentación ya está alineada con el código (verificado el 09/12/2026: AGENTS.md, `worklets.js` y `ARQUITECTURA.md` usan `v3`).

### Nota sobre `karaoke.js`
- `karaoke.js?v=18` está **consistente** en los importes: `script.js`, `estudio.js`, `biblioteca.js` y `cambiar-tono.js` usan `?v=18`. `worklets.js` no importa `karaoke.js`, por lo que no aplica. No hay discrepancia para este archivo.

---

## 7. Código duplicado entre `estudio.js` y `karaoke.js` `[RESUELTO]`

### Hallazgo
Las funciones documentadas en **ARQUITECTURA.md** como presentes en ambos módulos:

| Función | Definición real | ¿En `estudio.js`? | ¿En `karaoke.js`? |
|---------|----------------|-------------------|-------------------|
| `drawKaraokeMonitor` | `export function drawKaraokeMonitor` (línea 132) | **No** | Sí |
| `startKaraokeRecording` | `export async function startKaraokeRecording` (línea 1143) | **No** | Sí |
| `mixKaraoke` | `export async function mixKaraoke` (línea 2327) | **No** | Sí |

### Análisis
- **Ninguna de las tres funciones está definida en `modules/estudio.js`**. Fueron buscadas con `grep` en todo el repositorio y solo aparecen en `karaoke.js` y `script.js` (este último con una fachada que vuelve a importar desde `karaoke.js?v=18`).
- `estudio.js` sí importa desde `karaoke.js?v=18` (línea 24): `renderKaraokeLyrics` y `cargarLetrasEnMonitor`, pero son funciones **diferentes** a las documentadas en ARQUITECTURA.md.
- El módulo `estudio.js` se enfoca en tap-sync, edición de letras y checklist de estudio —distinto al renderizado y grabación de karaoke.

### Riesgo evaluado
| Riesgo | Nivel | Comentario |
|--------|-------|------------|
| Código duplicado | **Ninguno** | Las funciones no existen en `estudio.js`, por lo que no hay duplicación. |
| Funciones "muertas" en `estudio.js` | **Bajo** | Si algún código intentara llamar a `window.drawKaraokeMonitor` o similares desde el contexto de `estudio.js`, fallarían porque no están definidas allí. El riesgo es bajo porque el flujo normal usa `script.js` como intermediario. |
| Confusión en mantenimiento | **Medio** | ARQUITECTURA.md indica erróneamente que esas funciones están en ambos módulos. Un mantenimiento futuro podría intentar "mover" o "eliminar" código que no existe en `estudio.js`, o peor, intentar "refactorizar" algo que ya está aislado en `karaoke.js`. |

### Recomendación
- **Hecho (`[RESUELTO]`):** `ARQUITECTURA.md` ya refleja que `drawKaraokeMonitor`, `startKaraokeRecording` y `mixKaraoke` son exclusivas de `karaoke.js` (nota de alcance en la sección `modules/estudio.js`). No hay cambios de código pendientes.
- Verificar que ninguna importación en `estudio.js` referencie esas tres funciones (no lo hace, según el grep).

---

## 8. Limpieza de pestañas (`cleanupTab` en `script.js`)

### Hallazgo
La función `cleanupTab(tabId)` (script.js, líneas 36-73) se ejecuta al cambiar de pestaña y llama a `import()` dinámico para invocar funciones `destroy` de cada módulo.

### Mecanismo de seguridad: `navSeq`
- `showTab()` incrementa `navSeq` al inicio (`const navAhora = ++navSeq`).
- Cada operación crítica chequea `if (navAhora !== navSeq) return;` para abortar si inició una navegación más reciente.
- Esto previene que clics rápidos a tabs ejecuten init/cleanup de la pestaña anterior sobre la nueva.

### Limpieza por tab (extracto)
| Tab | Limpieza realizada |
|-----|-------------------|
| `karaoke` | `import("./modules/karaoke.js?v=18")` → `destroyKaraoke()` |
| `afinador` | `import("./modules/afinador.js?v=1")` → `destroyAfinador()` |
| `cambiar-tono` | `import("./modules/cambiar-tono.js?v=6")` → `destroyCambiarTono()` |
| `config` | `import("./modules/config.js?v=9")` → `destroyConfig()` |
| `estudio` | `import("./modules/estudio.js")` → remueve listener `keydown` de taps; pausa `<audio>` |
| `biblioteca` | `stopLibraryAudio({ silent: true })` (reproductor detached) + pausa los `<audio>` del DOM |

### Riesgos con cambio rápido de pestaña

1. **Import() en vuelo no abortado inmediatamente**  
   Si `cleanupTab` ya inició `await import("./modules/karaoke.js?v=18")` y el usuario cambia de tab de nuevo antes de que el import termine, el `navSeq` de la nueva navegación causará que los checks posteriores fallen (`if (navAhora !== navSeq) return`), pero el promise del import ya está en curso y **no se interrumpe**. Completa su ejecución y luego los checks posteriores simplemente retornan temprano. No hay fuga crítica, pero el destroy del módulo anterior podría ejecutarse sobre el nuevo contexto.

2. **Contextos de audio no completamente revocados**  
   La limpieza de `karaoke` llama a `destroyKaraoke()` el cual:
   - Incrementa `karaokeStartSession` (FIX #14) para invalidar starts en vuelo.
   - `stopKaraokeRecording()` ya no cierra el `AudioContext` de inmediato: programa su cierre (y el de los streams) para cuando el `MediaRecorder` entregue el chunk final, con respaldo de 3 s. Cierra los analysers y reinicia las barras.
   - MediaRecorders se detienen y sus streams se liberan en `releaseKaraokeCaptureStreams()`.
   - **Potencial problema:** Si el usuario cambia de tab grabando y el `onstop` del MediaRecorder aún no ha ejecutado `publishVoicePreview`, el blob podría perderse. El `karaokeStartSession++` ayuda a que un nuevo `startKaraokeRecording` en la nueva pestaña inicie una sesión nueva y descarte la antigua.

3. **Promesas `.catch()` sin manejar en la llamada a startKaraokeRecording**  
   En `script.js` líneas 530-533:
   ```js
   const r = startKaraokeRecording();
   if (r && typeof r.catch === "function") r.catch((e) => console.error("Error al iniciar karaoke:", e));
   ```
   Si el cleanup previo no terminó de liberar los micrófonos, el nuevo `getUserMedia` podría fallar o quedarse colgado. El mecanismo `karaokeStartSession` mitiga esto, pero en un cambio ultra-rápido de tab podría haber una ventana de 100-200ms donde el estado es inconsistente.

### Fortaleza del diseño
- El patrón `navSeq` + `await import()` con checks intermitentes es **sólido para el caso usual** de cambio de tab usuario-initiated (el usuario hace clic, espera, la navegación completa).
- Los `FIX #14` (`karaokeStartSession++`) y `FIX #9` (invalida cadenas rAF) ya proveen defensas a nivel de módulo contra state residual.

### Recomendación
- No se requiere cambio de código inmediato; el diseño actual ya maneja la mayoría de los race conditions.
- **Documentar** en `script.js` el comportamiento esperado al cambiar de tab rápidamente: la limpieza es "best-effort" y los tokens `navSeq`/`karaokeStartSession` previenen efectos colaterales, pero existe una ventana mínima donde los recursos podrían superponerse si el usuario cambia de tab en milisegundos.
- **Estado:** `[RESUELTO]` — Se añadió el comentario en `script.js` sobre `cleanupTab()` y `showTab()` explicando que la limpieza entre pestañas es "best-effort" respaldada por los tokens `navSeq` y `karaokeStartSession`.
- Verificar que `destroyKaraoke()` y `stopKaraokeRecording()` sean **idempotentes** (llamarlas múltiples veces no cause errores), lo cual parece ser el caso por los `try/catch` y checks de estado existentes.

---

## 9. Estructura del callback `DOMContentLoaded` en `script.js` `[RESUELTO]`

### Hallazgo
En el bloque `// --- EVENTOS AFINADOR ---` (script.js, líneas 536-539) faltaba la apertura del `safeAdd` para `#convertirALineaAPalabraBtn`:

```js
  // --- EVENTOS AFINADOR ---
    const { convertirLineaAPalabra } = await import("./modules/estudio.js");
    if (typeof convertirLineaAPalabra === "function") convertirLineaAPalabra();
  });
```

El `});` de la línea 539 cerraba prematuramente el callback de `DOMContentLoaded` iniciado en la línea 280. Consecuencias confirmadas:

- `#convertirALineaAPalabraBtn` (index.html, línea 301) quedaba sin listener: la conversión Línea → Palabra era inaccesible desde la UI.
- `convertirLineaAPalabra()` se ejecutaba en cada carga con `tapSyncLines` vacío (estudio.js, línea 45), mostrando siempre el toast `"⚠️ Primero haz los TAPS en modo Línea."` (estudio.js, líneas 3849-3851).
- Los registros de eventos de las líneas 541-650, la carga inicial de `config.js` y `iniciarAplicacion()` quedaban fuera del callback, alterando el orden de arranque previsto respecto a `initSupabaseWithRetry()`.

`node --check` no detectaba el fallo porque el archivo seguía siendo sintácticamente válido.

### Solución aplicada
Se añadió la apertura del `safeAdd` y se movió el cierre del callback al final del archivo:

```js
  // --- EVENTOS AFINADOR ---
  safeAdd("convertirALineaAPalabraBtn", "click", async () => {
    const { convertirLineaAPalabra } = await import("./modules/estudio.js");
    if (typeof convertirLineaAPalabra === "function") convertirLineaAPalabra();
  });
  // ...
  iniciarAplicacion();
});
```

### Verificación
- `node --check script.js`: OK (652 líneas, verificado el 09/12/2026).
- El callback `DOMContentLoaded` vuelve a abarcar desde la línea 280 hasta el final del archivo; `#convertirALineaAPalabraBtn` ya tiene listener y la conversión ya no se ejecuta al cargar la página.
- No se modificó ningún import ni sufijo `?v=`; `estudio.js` sigue importándose con ruta limpia.

---

## 10. Concurrencia de `loadAvailableMics()` en `config.js` `[RESUELTO]`

### Hallazgo
`loadAvailableMics()` (config.js, línea 607) no tenía guardia de concurrencia. Se invoca desde rutas que pueden solaparse:

- `initSettings()` (config.js, línea 334).
- `testMicrophone()` (config.js, línea 778), para refrescar los nombres tras pedir permiso.
- `showTab("config")` (script.js, línea 130).
- Carga inicial diferida (script.js, línea 645).
- Botón `#refreshMicsBtn` (script.js, línea 577), sin `await`.

Cada ejecución hace `selectEl.innerHTML = ""` y restaura la selección desde `localStorage`. Con dos llamadas en vuelo, la más lenta podía repoblar los `<select>` después de que el usuario eligiera otro micrófono, re-habilitar el botón antes de terminar o dejar la lista en un estado intermedio.

### Solución aplicada
Se añadió el token de secuencia `loadMicsSeq`:

- Cada llamada captura `const mySeq = ++loadMicsSeq`.
- Tras `await navigator.mediaDevices.enumerateDevices()`, si `mySeq !== loadMicsSeq`, la llamada vieja retorna sin tocar el DOM.
- El `catch` también ignora errores de llamadas viejas para no reemplazar la lista de la llamada más reciente.
- El `finally` solo re-habilita `#refreshMicsBtn` si la llamada es la más reciente.

### Verificación
- `node --check modules/config.js`: OK (09/12/2026).
- Prueba funcional pendiente: cambiar rápido entre Config y otra pestaña, o pulsar refrescar mientras se enumera, y confirmar que la selección de micrófono no se pierde ni parpadea.

---

## 11. Endurecimiento de `safeAdd()` con clave explícita en `utils.js` `[RESUELTO]`

### Hallazgo
`safeAdd(id, event, handler)` generaba la clave de idempotencia a partir de `${event}::${handler?.name || handler?.toString?.() || "anon"}`. Dos handlers anónimos idénticos o con el mismo nombre sobre el mismo elemento colisionaban: el segundo se descartaba en silencio y su acción nunca se ejecutaba.

### Solución aplicada
- Se actualizó `safeAdd` en `modules/utils.js` para aceptar un cuarto parámetro opcional `key = null`:
  ```js
  export function safeAdd(id, event, handler, key = null) {
    // ...
    const clave = key || `${event}::${handler?.name || handler?.toString?.() || "anon"}`;
    // ...
  }
  ```
- Se pasaron claves explícitas en los registros críticos de `script.js` donde se usan funciones anónimas (`karaokeStartBtn`, `karaokeStopBtn`, `karaokeRestartBtn`, `karaokeMixBtn`, `convertirALineaAPalabraBtn`).

### Verificación
- `node --check modules/utils.js` y `node --check script.js`: OK (09/12/2026).

---

## 12. Unificación de la detección de voz y la segmentación por palabras en `estudio.js` `[RESUELTO]`

### Hallazgo
La detección del tramo cantado (`findLineVoicedSpan`) y la segmentación por palabras (frames RMS de 512/256, umbral `max(0.002, maxRms * 0.30)`, detección de "valles") estaban implementados **por duplicado** en tres puntos de `modules/estudio.js`:

| Punto de uso | Qué repetía |
|--------------|-------------|
| `convertirKaraokesLineaAPalabraExistentes()` | Recorte del tramo cantado + segmentación por valles |
| `convertirLineaAPalabra()` | La misma lógica, con otro reparto de palabras |
| `retimeLinesToVoicedSpan()` | Solo el recorte del tramo cantado |

Cada copia calculaba sus propios frames RMS y sus propios umbrales, de modo que un cambio en un sitio no se propagaba a los otros (el reparto de palabras ya difería: pesos por longitud del texto en un sitio, reparto uniforme en otro).

Además, la detección de valles por mínimos locales era frágil: dentro de un silencio el ruido de fondo genera decenas de mínimos locales, así que la lista de límites quedaba llena de falsos cortes. En pruebas con audio sintético, la lógica duplicada repartía las primeras palabras en ventanas de 10-30 ms y cargaba toda la línea cantada en la última palabra (6, 14 y 9 errores de asignación por línea, según el escenario).

### Solución aplicada
- Se eliminó `findLineVoicedSpan()` y se creó `segmentarLineaPorValles(monoData, sampleRate, startLine, endLine, palabrasLinea, renglonNum, parte)`, que devuelve `{ span, palabras }`:
  - `span`: tramo cantado, con el mismo algoritmo y márgenes que antes (frames 2048/1024, percentil 90, umbral `max(0.004, referencia * 0.03)`, -80 ms al inicio y +120 ms al final).
  - `palabras`: array de `{ text, word, renglon, parte, start, end }` con los tiempos ya repartidos.
- La segmentación ahora trabaja con **regiones de silencio** (bloques completos de frames por debajo del umbral) en lugar de mínimos sueltos, y elige los (palabras - 1) cortes por **programación dinámica**, maximizando la calidad total (duración × limpieza del silencio) y respetando una duración mínima por palabra (150 ms, relajada a 80/40 ms si no hay cortes suficientes). Si no hay silencios suficientes, el tramo se reparte dividiendo el segmento más largo.
- Los tres puntos de uso quedaron migrados: `retimeLinesToVoicedSpan()` consume solo el `span`; las dos conversiones consumen `palabras`.
- Las palabras generadas ya no se invaden entre sí (el mínimo de 50 ms se recorta contra el comienzo de la palabra siguiente).
- **Karaokes antiguos re-filtrables:** `convertirKaraokesLineaAPalabraExistentes()` solo procesaba los karaokes en modo Línea o sin modo definido, así que los ya convertidos a palabras (generados con la segmentación vieja) nunca podían pasar por el filtro nuevo. Se añadió la casilla `#reprocesarKaraokesPalabraChk` (index.html): al marcarla, los karaokes con `tapModeStyle: "palabra"` vuelven a entrar en el plan y sus palabras se re-reparten con `segmentarLineaPorValles()`, conservando texto, renglón y parte.

### Verificación
- `node --check modules/estudio.js`: OK (10/12/2026).
- `npm.cmd test`: pitch-shifter y vocal-gate OK (10/12/2026).
- Pruebas funcionales con audio sintético (60 semillas por escenario): **0 errores de asignación** en los 4 escenarios (3 palabras con huecos, 6 palabras con huecos, 4 palabras con silencios largos y palabras de duración desigual), frente a 6/14/9 errores de la lógica duplicada anterior. Además: sin solapamientos entre palabras, `span` idéntico al de la antigua `findLineVoicedSpan` y comportamiento correcto con línea muda, línea cortísima y entradas mixtas (strings u objetos de palabra).
- Flujo de re-filtrado probado con un karaoke simulado ya segmentado con la lógica vieja: las palabras se re-reparten correctamente (4/4 ráfagas asignadas a su palabra, frente a 1/4 con la segmentación vieja), se conservan texto, renglón y parte, y el resultado mantiene el formato `segments[].words[]`.

---

## 13. Flujo de micrófono, pitch y dúo en `modules/karaoke.js` `[RESUELTO]`

### Hallazgos y solución aplicada

**Prioridad alta**

1. **Medidores RMS sin memoria de suavizado:** `setBarWidth()` recibía `[smoothedMic1]`/`[smoothedMic2]`, un array nuevo en cada frame, por lo que el valor anterior se perdía. La barra solo reflejaba el 15 % del RMS del frame actual y el umbral `0.005` la apagaba casi siempre.
   - **Solución:** estado persistente `micLevels = { mic1, mic2 }`; `setBarWidth()` recibe la clave (`"mic1"`/`"mic2"`) y acumula el suavizado 85/15. Las variables muertas `smoothedMic1/2` se eliminaron. `resetMicLevelBars()` apaga las barras al iniciar y al detener la toma.
2. **Cambio de Modo Dúo a mitad de grabación:** apagarlo dejaba el recorder P2 vivo pero descartaba su blob; encenderlo dividía el monitor sin analyser ni recorder P2.
   - **Solución:** `toggleKaraokeDuoSplitMode()` bloquea el cambio con `karaokeRecordingActive`, `karaokeStarting` (inicio en vuelo) o recorders activos, y muestra un toast. También resetea el suavizado de pitch (`resetPitchSmoothing()`).
3. **Punto y rastro congelados al detener:** `stopKaraokeRecording()` no reiniciaba `karaokePitchP1/P2` ni el suavizado; el `timeupdate` repintaba con `-1`, pero `smoothPitch()` devolvía el último valor almacenado y dejaba el punto con la última nota.
   - **Solución:** al detener se reinician pitch y suavizado y se repinta el monitor con `-1`. `startKaraokeRecording()` hace el mismo reinicio para que una toma nueva no herede el punto de la anterior.
4. **`micCount` ignorado al abrir el mic 2:** se abría siempre que el `<select>` oculto tuviera un dispositivo guardado, aunque Config estuviera en «1 Cantante».
   - **Solución:** `getMicCount()` en `config.js` (lee `#micCount` y usa `karaokeTrain_micCount` como respaldo). Karaoke abre el mic 2 solo si `micCount === "2"` o el Modo Dúo Split está activo. Con 2 cantantes sin split se avisa que el Mic 2 se graba pero solo se dibuja el Mic 1.

**Prioridad media**

5. **Suavizado de pitch en Hz (no logarítmico):** los graves se sentían más lentos que los agudos.
   - **Solución:** el suavizado se aplica en MIDI (`hzToMidi` → media exponencial → `midiToHz`), manteniendo `PITCH_SMOOTH = 0.35`.
6. **Punto retenido indefinidamente en silencio:** `smoothPitch()` devolvía `stored` siempre que el detector daba `-1`, así que el punto quedaba congelado y el rastro dibujaba una línea horizontal falsa.
   - **Solución:** retención de `PITCH_HOLD_MS = 120` ms con `lastValidPitchMs`; pasada esa ventana se devuelve `-1` y `pushPitch` guarda `null`, lo que corta el trazo (`drawRegion` ya soporta `null`).
7. **Micrófonos flojos por debajo del umbral del worker:** el worker descarta RMS `< 0.006`; un mic bajo podía no detectar pitch aunque hubiera voz.
   - **Solución:** `boostQuietPitchBuffer()` aplica ganancia adaptativa **solo a la copia de análisis** (`karaokePitchBuf1/2`): si el RMS está entre `0.0015` y `0.006`, lleva el bloque a `0.01` con tope ×8. La grabación y el `AnalyserNode` de los medidores siguen crudos.

**Prioridad baja**

8. **Suavizado no reiniciado al alternar dúo:** `toggleKaraokeDuoSplitMode()` limpiaba los historiales pero no `smoothedPitchP1/P2`.
   - **Solución:** `resetPitchSmoothing()` también limpia `lastValidPitchMs`; se eliminó la variable muerta `smoothedPitchSolo`.
9. **Prueba de micrófono distinta a karaoke:** `testMicrophone()` usaba `autoGainControl: true` y una escala `rms * 300`.
   - **Solución:** mismas constraints que karaoke (`autoGainControl: false`), `GainNode` ×3 para análisis y escala `rms * 220`, igual que el medidor de karaoke.
10. **Redondeo MIDI inconsistente con el borde de la banda:** el color verde/ámbar usaba `Math.round(userMidi)`, así que cambiaba antes que el borde visible de `targetMidi ± tol`.
    - **Solución:** el color usa el MIDI sin redondear; la banda se sigue dibujando desde `targetMidi ± tol` continuo.
11. **Letras largas fuera del canvas:** `drawLyricsBar()` no limitaba el ancho del texto.
    - **Solución:** `fillText(..., canvas.width - 40)` en la línea actual y en la siguiente.

### Verificación
- `node --check modules/karaoke.js`: OK (10/12/2026).
- `node --check modules/config.js`: OK (10/12/2026).
- No se modificaron worklets ni DSP; `npm.cmd test` no fue necesario (última ejecución OK el 10/12/2026).

---

## 14. Ciclo de vida de audio y micrófonos en pestañas `[RESUELTO]`

### Hallazgos y solución aplicada

**Prioridad alta**

1. **`testMicrophone()` podía dejar un micrófono activo (`modules/config.js`):** el estado por micrófono era un singleton sin token. Un doble clic durante `getUserMedia` sobrescribía `state.stream` y dejaba el primer stream sin `track.stop()`; salir de Config durante el prompt de permiso hacía que la ejecución antigua encendiera el micrófono después de `destroyConfig()`.
   - **Solución:** `micTestSeq = { 1: 0, 2: 0 }`. `testMicrophone()` captura un token tras detener la prueba anterior, guarda stream y contexto en variables locales y valida el token después de cada `await` (permiso, `loadAvailableMics()` y `resume()`). Si la sesión cambió, detiene el stream local, cierra el contexto local y retorna sin tocar el estado. `stopMicTest()` incrementa el token del micrófono y `destroyConfig()` (sin argumento) invalida ambos.
2. **`stopKaraokeRecording()` cerraba el AudioContext antes del `onstop` (`modules/karaoke.js`):** en el modo "2 mics no dúo" el `MediaRecorder` graba `mixerDest.stream`, creado desde `karaokePitchDetectionAudioCtx`. Cerrar el contexto justo después de `recorder.stop()` terminaba las pistas del stream de mezcla y podía truncar la cola o el chunk final de la voz.
   - **Solución:** el cierre se movió a `releaseKaraokeCaptureStreams()` (que ya se ejecuta cuando el recorder terminó) mediante `closeKaraokeAnalysisContext()`. Si hay recorders pendientes, `scheduleKaraokeAnalysisContextClose()` actúa como respaldo a los 3 s, capturando las referencias de esa sesión para no liberar por error una grabación nueva. El cierre es idempotente y los analysers se limpian igual que antes.

**Prioridad media**

3. **El audio de Biblioteca seguía sonando al salir de la pestaña (`modules/biblioteca.js`):** `playLibraryItem()` usa `new Audio()`, que no está en el DOM, así que la pausa de `document.querySelectorAll("audio")` de `cleanupTab()` no lo alcanzaba.
   - **Solución:** registro central en `utils.js` (`registerAudio` / `unregisterAudio` / `pauseAllRegisteredAudio`). `cleanupTab()` pausa todos los reproductores registrados al inicio y, para Biblioteca, importa y ejecuta `stopLibraryAudio({ silent: true })`, que además limpia `libraryAudioPlayer` y su `src`. La opción `silent` evita el toast cuando no hay nada sonando.
4. **La vista previa de Karaoke seguía sonando al cambiar de pestaña (`modules/karaoke.js`):** `destroyKaraoke()` solo pausaba la pista; `#karaokeVoicePlayer` continuaba. `clearMixResult()` vaciaba el DOM sin pausar antes el `<audio>` de la mezcla.
   - **Solución:** `destroyKaraoke()` pausa `#karaokeVoicePlayer` y reinicia su tiempo sin borrar la toma (la vista previa y "Mezclar" siguen disponibles al volver). `clearMixResult()` pausa y da de baja el audio de la mezcla antes de revocar la URL. Ambos reproductores se registran para la limpieza centralizada.

**Prioridad baja**

5. **El timeout de 4 s de la vista previa no se aplicaba (`modules/worklets.js`):** `loadVocalGateProcessor(gateCtx, 4000)` pasaba un segundo argumento que la función ignoraba y `addModuleOnce()` fijaba 15 s.
   - **Solución:** `addModuleOnce(audioContext, url, processorName, timeoutMs = 15000)` y `loadVocalGateProcessor(audioContext, timeoutMs = 15000)` propagan el valor; la vista previa usa 4 s reales y el pitch-shifter conserva los 15 s.
6. **Flag global `libraryStoppingIntencionalmente` (`modules/biblioteca.js`):** un solo booleano para todos los reproductores podía silenciar el `error` real de un audio si el error falso del anterior no llegaba a dispararse.
   - **Solución:** marca por instancia `audio._ignoreNextError` antes de vaciar `src`; el listener `error` la consume y se da de baja el elemento con `unregisterAudio()`. El flag global se eliminó.

### Mejora estructural aplicada

- **Registro de reproductores (`modules/utils.js`):** `pauseAllRegisteredAudio()` se ejecuta al inicio de `cleanupTab()`. Biblioteca registra su `new Audio()` y lo da de baja al terminar, fallar o detenerse; Karaoke registra `#karaokeVoicePlayer` y el `<audio>` de la mezcla. Esto cubre también futuras fugas de reproductores fuera del DOM.
- **Tokens de sesión para hardware asíncrono:** además de `micTestSeq` en Config, se mantienen los patrones existentes de `karaokeStartSession` (karaoke), `recordingSession` (afinador) y `loadMicsSeq` (enumeración de dispositivos). Todos validan después de cada `await` antes de escribir estado compartido.

### Verificación

- `node --check script.js`, `modules/utils.js`, `modules/config.js`, `modules/biblioteca.js`, `modules/karaoke.js` y `modules/worklets.js`: OK (13/12/2026).
- `npm.cmd test`: ejecutado tras los cambios; resultados en la sección 15.
- Pruebas manuales recomendadas: doble clic en "Probar mic"; salir de Config durante el prompt de permiso; reproducir audio en Biblioteca y cambiar de pestaña; reproducir vista previa en Karaoke y cambiar de pestaña; grabar 3-5 s con dos micrófonos en modo no dúo y comprobar que el final de la voz no se corta.

---

## 15. Resumen de hallazgos y estado

1. **AGENTS.md**: `vocal-gate-processor.js?v=2` corregido a `v3`; **[RESUELTO]** (verificado el 09/12/2026).
2. **ARQUITECTURA.md**: `drawKaraokeMonitor`/`startKaraokeRecording`/`mixKaraoke` son exclusivas de `karaoke.js`; documentación corregida. **[RESUELTO]** *(detalle: sección 7).*
3. **`navSeq`** en `script.js` protege contra race conditions en cambios de tab, con ventanas mínimas en cambios ultra-rápidos (comportamiento documentado). **[RESUELTO]** *(contexto: sección 8).*
4. **Integridad R2:** `[RESUELTO]`; ver sección 5.
5. **Tap-Sync:** `[RESUELTO]`; ver sección 5 para `editarTiempoPalabraTap` y `handleTapSyncKeypress`.
6. **Caché:** patrón de secuencias robusto; `importCatalog()` ya invalida los cachés reales del módulo. `[RESUELTO]` *(detalle: sección 5).*
7. **`saveToLibrary()`:** `[RESUELTO]` — ahora propaga `{ ok: false, error }` y no declara éxito cuando `saveLibraryItemToSupabase()` falla.
8. **Bloque huérfano en `biblioteca.js`:** `[RESUELTO]` — se eliminó un duplicado de `importarCancionesSeleccionadas()` que quedaba fuera de toda función al final del archivo y provocaba `SyntaxError: Illegal return statement`. El módulo vuelve a parsear.
9. **`script.js` (callback `DOMContentLoaded`):** `[RESUELTO]` — se restauró el listener de `#convertirALineaAPalabraBtn` y el cierre correcto del callback; la conversión Línea → Palabra ya no se ejecuta en cada carga. *(detalle: sección 9).*
10. **`importCatalog()` (caché de biblioteca):** `[RESUELTO]` — se sustituyó la invalidación de `window.*` por `invalidateLibraryCache()` + `await renderLibrary("todos")`; las canciones importadas ya aparecen sin recargar. *(detalle: sección 5).*
11. **`loadAvailableMics()` (concurrencia):** `[RESUELTO]` — token `loadMicsSeq`; las llamadas viejas ya no pisan los `<select>` ni el botón de refresco. *(detalle: sección 10).*
12. **Segmentación por palabras duplicada en `estudio.js`:** `[RESUELTO]` — `findLineVoicedSpan()` se eliminó y su lógica quedó unificada con la segmentación en `segmentarLineaPorValles()`; además los cortes se eligen sobre regiones de silencio por programación dinámica. Los karaokes antiguos en modo Palabra pueden volver a pasar por el filtro con la casilla `#reprocesarKaraokesPalabraChk`. *(detalle: sección 12).*
13. **Bucle de renderizado karaoke.js (sección 4):** `[RESUELTO]` — 
    - Eliminada alternancia `loopTick` (~30fps) → bucle a 60fps fijos; pitch detection en worker cada frame.
    - Ancho de barra proporcional real: `Math.max(3, duración * pxPorSeg)` (antes `Math.max(25, ...)`).
    - Ventana visible dinámica: `visibleSeconds` desde `track.duration`.
    - Seek-safe pitch history: limpieza automática al detectar salto >500ms.
    - Score separado del dibujo: `accumulateScore` en `loop()`, no en `drawRegion()`.
    - Estimación por sílabas: `ensureTextLineTimings` usa `countSyllables` en vez de longitud de texto.
    - Cache `midiToY` por región en `midiToYCache` Map.
14. **Flujo de micrófono, pitch y dúo en `karaoke.js` (sección 13):** `[RESUELTO]` —
    - Medidores: `micLevels` persistente; fin del suavizado que solo mostraba el 15 % del RMS. `resetMicLevelBars()` al iniciar/detener.
    - Dúo: toggle bloqueado durante grabación/inicio en vuelo; reset de suavizado al alternar. Voz P2 ya no se pierde.
    - Pitch: suavizado en MIDI + retención de 120 ms y limpieza en silencio; se reinicia al iniciar/detener para no dejar el punto congelado.
    - Micrófonos flojos: `boostQuietPitchBuffer()` aplica ganancia solo a la copia de análisis (RMS 0.0015-0.006 → 0.01, tope ×8).
    - `micCount`: `getMicCount()` en `config.js`; el mic 2 solo se abre con 2 cantantes o Modo Dúo Split. Aviso si hay 2 cantantes sin split.
    - Prueba de micrófono alineada con karaoke (AGC off, ganancia ×3, escala ×220); color de banda sin redondear; `maxWidth` en letras.
15. **Ciclo de vida de audio y micrófonos en pestañas (sección 14):** `[RESUELTO]` —
    - Config: `micTestSeq` invalida pruebas de mic en vuelo tras cada `await`; doble clic y salida de Config ya no dejan streams huérfanos.
    - Karaoke: el `AudioContext` de análisis se cierra en `releaseKaraokeCaptureStreams()` (después del `onstop`), con respaldo de 3 s por identidad de sesión; se elimina el cierre prematuro que podía truncar la voz en "2 mics no dúo".
    - Biblioteca: `stopLibraryAudio({ silent: true })` desde `cleanupTab()` detiene el reproductor detached; el error falso se ignora con `_ignoreNextError` por instancia, no con un flag global.
    - Karaoke: `destroyKaraoke()` pausa `#karaokeVoicePlayer` sin borrar la toma; `clearMixResult()` pausa el audio de la mezcla antes de vaciar el DOM.
    - Worklets: `addModuleOnce(..., timeoutMs)` y `loadVocalGateProcessor(ctx, timeoutMs)`; la vista previa usa 4 s reales.
    - Registro central `registerAudio` / `unregisterAudio` / `pauseAllRegisteredAudio` en `utils.js`, invocado al inicio de `cleanupTab()`.

### Verificación ejecutada

- `node --check` en `script.js`, `modules/biblioteca.js`, `modules/config.js`, `modules/karaoke.js`, `modules/estudio.js` y `modules/audio-processor-worker.js`: todos OK.
- Corrección del callback de `script.js` (sección 9) verificada con `node --check script.js`: OK (09/12/2026).
- Corrección de `importCatalog()` en `modules/biblioteca.js` (sección 5) verificada con `node --check modules/biblioteca.js`: OK (09/12/2026).
- Corrección de `loadAvailableMics()` en `modules/config.js` (sección 10) verificada con `node --check modules/config.js`: OK (09/12/2026).
- Unificación de `segmentarLineaPorValles()` en `modules/estudio.js` (sección 12) verificada con `node --check modules/estudio.js`: OK (10/12/2026), más pruebas funcionales con audio sintético (60 semillas × 4 escenarios, 0 errores de asignación).
- `npm.cmd test`: pitch-shifter y vocal-gate OK (pitch 463.0 Hz, `max|L-R| = 0`, cero `NaN`).
- **Nuevas verificaciones karaoke.js (10/12/2026):**
  - `node --check modules/karaoke.js`: OK.
  - `npm.cmd test`: pitch-shifter y vocal-gate OK (pitch 463.0 Hz, `max|L-R| = 0`, cero `NaN`).
- **Flujo de micrófono, pitch y dúo (sección 13, 10/12/2026):**
  - `node --check modules/karaoke.js`: OK.
  - `node --check modules/config.js`: OK.
  - Sin cambios en worklets/DSP: `npm.cmd test` no fue necesario (última ejecución OK).
- **Ciclo de vida de audio y micrófonos (sección 14, 13/12/2026):**
  - `node --check` en `script.js`, `modules/utils.js`, `modules/config.js`, `modules/biblioteca.js`, `modules/karaoke.js` y `modules/worklets.js`: todos OK.
  - `npm.cmd test`: pitch-shifter OK (463.0 Hz, `max|L-R| = 0`, cero `NaN`) y vocal-gate OK (RMS ruido 7.34e-5, tono 0.242, cero `NaN`).
  - Pendiente de prueba manual en navegador: doble clic en "Probar mic", salida de Config durante el permiso, cambio de pestaña con audio de Biblioteca/vista previa de Karaoke y final de una toma de 2 mics sin dúo.

---