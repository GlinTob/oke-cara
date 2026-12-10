# AGENTS.md — KaraokeTrain

## Stack y Entorno
- **Arquitectura:** Sitio estático en Vercel, HTML5, CSS3 y ES Modules puros (`"type": "module"`). Sin bundlers, sin frameworks, sin pasos de compilación.
- **Idioma:** Todo en **español neutro** (interfaz de usuario, comentarios de código y mensajes de `console`).
- **Archivos ignorados:** Nunca leer, escanear ni modificar la carpeta `separador/` (entorno Python local) ni `.env` (secretos de Supabase).
- **Verificación obligatoria (ejecutar antes de finalizar cualquier tarea):**
  - Sintaxis JS: `node --check <ruta/archivo.js>`
  - Audio Worklets (si se tocan worklets o DSP): `npm.cmd test` (ejecuta `scripts/pitch-harness.cjs`; usar siempre `npm.cmd`, nunca `npm` a secas por políticas de PowerShell).

## Reglas de Imports y Cache-Busting (CRÍTICO)
`vercel.json` ya gestiona la caché (`no-cache, must-revalidate`), por lo que **NUNCA debes incrementar los números `?v=`** al editar archivos existentes.
- **Regla anti doble-instancia:** Todo archivo existente debe importarse usando exactamente el sufijo listado abajo. Mezclar rutas con `?v=` y rutas limpias ejecuta el módulo dos veces y rompe el estado de la app.
- **Archivos nuevos:** Se importan con ruta limpia (sin `?v=`).

**Mapa exacto de imports vigentes:**
- Con versión fija: `style.css?v=6`, `cloudflare-storage.js?v=3`, `supabase-config.js?v=3`, `worklets.js?v=5`, `script.js?v=17`, `pitch-shifter-processor.js?v=11`, `config.js?v=9`, `biblioteca.js?v=4`, `afinador.js?v=1`, `cambiar-tono.js?v=6`, `karaoke.js?v=18`, `audio-processor-worker.js?v=2`, `vocal-gate-processor.js?v=3`.
- Sin versión (limpios): `utils.js`, `estudio.js`, `audio-controller.js`.

## Arquitectura y Módulos Clave
- `index.html` → `script.js` → `modules/*.js`. App de karaoke a 2 micrófonos.
- **Audio y DSP (`karaoke.js`, `worklets.js`):**
  - El procesador vocal en vivo antiguo (`vocal-processor.js` / `liveAudioService.js`) fue **eliminado**. No reintroducir controles de efectos vocales para el usuario.
  - La limpieza vocal es automática en el render offline (`mixKaraoke` en `karaoke.js`): normalización estática de voz (`computeVoiceNormGain`, tope ×16) → Highpass 90Hz → anti-"tubo" (peaking 280 Hz Q=0.7 a -3.5 dB, peaking 3500 Hz Q=1 a +2 dB) → `vocal-gate-processor.js` (gate RMS: umbral -38 dB, piso -18 dB, ratio 2.5:1, attack 10ms/release 250ms, hold 120ms) → DynamicsCompressor de voz (threshold -16, knee 12, ratio 2.5) → gain 0.55. Pista: sin compresión dinámica (solo ganancia estática de balance). El tope ×12 pertenece solo a `combineDuoVoiceBlobs()` al combinar dos voces en dúo.
- **Pitch Shifter (`pitch-shifter-processor.js`):**
  - Port de `olvb/phaze` (phase vocoder Laroche-Dolson *region-shift*: hop 128, ventana 2048, 16 solapes OLA, FFT forward signo `+1`).
  - **Prohibido** reescribirlo usando ring-buffers o acumuladores de fase tradicionales; este diseño es el único validado. Criterios en `npm.cmd test`: pitch ≈ `f0 * ratio` (±4 Hz), `max|L-R| ≤ 1e-6` y cero `NaN`.
- **Configuración (`modules/config.js`):** Contiene `AVATAR_CATEGORIES` (verificar siempre que el `.png` exista en `assets/avatares/` antes de referenciarlo) y temas visuales.
- **Backend / Storage:**
  - `supabase-config.js` (`@supabase/supabase-js@2` vía CDN): Pendiente migrar a proxy `/api/db/*` en Vercel por CORS; no proponer soluciones alternativas fuera de ese enfoque.
  - `cloudflare-storage.js` / `cloudflare-worker.js`: Storage R2 legacy. Ignorar salvo petición explícita.

## Flujo de Entrega
- No ejecutar comandos `git` ni `gh` (no hay credenciales locales).
- Al terminar los cambios en los archivos locales, lista claramente qué archivos fueron modificados o creados para que el usuario los suba manualmente al repo `GlinTob/KaraokeTrain`.
- **Mantenimiento de documentación:** Cada vez que agregues funciones nuevas, modifiques el flujo de un módulo o corrijas un hallazgo reportado en `AUDITORIA-FLUJO.md`, actualiza brevemente las secciones afectadas en `ARQUITECTURA.md` y marca el ítem como `[RESUELTO]` en `AUDITORIA-FLUJO.md`.
