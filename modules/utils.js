export function $(id) {
  return document.getElementById(id);
}

// safeAdd ahora es idempotente: registra el handler en WeakSet por elemento
// y no lo duplica aunque se llame varias veces con el mismo par (el,event).
const _safeAddRegistrado = new WeakMap();

export function safeAdd(id, event, handler, key = null) {
  const el = $(id);
  if (!el) {
    console.warn(`⚠️ No se encontró el elemento con ID: ${id} para registrar el evento [${event}]`);
    return;
  }
  let set = _safeAddRegistrado.get(el);
  if (!set) {
    set = new Set();
    _safeAddRegistrado.set(el, set);
  }
  const clave = key || `${event}::${handler?.name || handler?.toString?.() || "anon"}`;
  if (set.has(clave)) return;
  set.add(clave);
  el.addEventListener(event, handler);
}

// Registro de reproductores de audio activos. Incluye elementos creados con
// `new Audio()` que no viven en el DOM (Biblioteca) y previews dinámicos de
// Karaoke. `cleanupTab()` pausa el registro completo al salir de una pestaña,
// sin depender de `document.querySelectorAll("audio")`.
const _audioRegistrados = new Set();

// Registra un elemento reproducible (Audio, HTMLAudioElement, etc.).
export function registerAudio(el) {
  if (!el || typeof el.pause !== "function") return el;
  _audioRegistrados.add(el);
  return el;
}

// Quita un reproductor del registro cuando se descarta o termina.
export function unregisterAudio(el) {
  if (el) _audioRegistrados.delete(el);
}

// Pausa todos los reproductores registrados. No borra src ni estado: los
// módulos conservan sus referencias para poder reanudar o limpiar después.
export function pauseAllRegisteredAudio() {
  _audioRegistrados.forEach((el) => {
    try { el.pause(); } catch (e) {}
  });
}

// Confirmación no bloqueante. Devuelve una Promise<boolean> y usa el mismo
// lenguaje visual que el resto de la app (evita confirm() nativo, que congela
// el hilo y en móvil se ve fuera de contexto).
let confirmDialogSeq = 0;

export function confirmDialog(message, { okText = "Aceptar", cancelText = "Cancelar", danger = false } = {}) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const msgId = `confirm-msg-${++confirmDialogSeq}`;
    const overlay = document.createElement("div");
    overlay.className = "confirm-overlay";
    overlay.innerHTML = `
      <div class="confirm-box" role="dialog" aria-modal="true" aria-labelledby="${msgId}">
        <p class="confirm-msg" id="${msgId}"></p>
        <div class="confirm-actions">
          <button type="button" class="confirm-cancel"></button>
          <button type="button" class="confirm-ok"></button>
        </div>
      </div>`;
    overlay.querySelector(".confirm-msg").textContent = String(message ?? "");
    const ok = overlay.querySelector(".confirm-ok");
    const cancel = overlay.querySelector(".confirm-cancel");
    ok.textContent = okText;
    cancel.textContent = cancelText;
    if (danger) ok.classList.add("danger");

    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(false);
        return;
      }
      // Enter solo actúa sobre el botón que tiene el foco. Antes confirmaba
      // siempre, aunque el foco estuviera en "Cancelar".
      if (e.key === "Enter") {
        if (document.activeElement === ok) {
          e.preventDefault();
          close(true);
        } else if (document.activeElement === cancel) {
          e.preventDefault();
          close(false);
        }
        return;
      }
      // Trampa de foco: Tab/Shift+Tab se quedan dentro del diálogo.
      if (e.key === "Tab") {
        e.preventDefault();
        const orden = [cancel, ok];
        const actual = orden.indexOf(document.activeElement);
        const delta = e.shiftKey ? -1 : 1;
        const siguiente = actual === -1
          ? ok
          : orden[(actual + delta + orden.length) % orden.length];
        siguiente.focus();
      }
    };
    const close = (valor) => {
      document.removeEventListener("keydown", onKey);
      overlay.remove();
      // Devolver el foco a quien abrió el diálogo (p. ej. el botón de borrar).
      if (previousFocus && typeof previousFocus.focus === "function" && document.contains(previousFocus)) {
        try { previousFocus.focus(); } catch (e) {}
      }
      resolve(valor);
    };

    ok.addEventListener("click", () => close(true));
    cancel.addEventListener("click", () => close(false));
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close(false);
    });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(overlay);
    ok.focus();
  });
}

// Toast no bloqueante (reemplazo progresivo de los alert()). Tipos: info,
// ok, warn, error. Se apila abajo a la derecha y se autodestruye.
export function toast(msg, type = "info", ms = 3500) {
  try {
    let box = document.getElementById("toastBox");
    if (!box) {
      box = document.createElement("div");
      box.id = "toastBox";
      document.body.appendChild(box);
    }
    const el = document.createElement("div");
    el.className = `toast toast-${type}`;
    el.textContent = String(msg ?? "");
    el.setAttribute("role", "status");
    box.appendChild(el);
    while (box.children.length > 4) box.firstChild.remove();
    setTimeout(() => {
      el.classList.add("out");
      setTimeout(() => el.remove(), 400);
    }, ms);
  } catch (e) {
    console.log(`[toast:${type}]`, msg);
  }
}
