import { $, toast } from "./utils.js";

/**
 * MÓDULO CONFIGURACIÓN COMPLETO
 * Gestor de Preferencias Locales, Diagnóstico de Micrófonos y Selector de Avatares Pop
 */

// Helpers seguros para localStorage (modo incógnito puede lanzar SecurityError)
function safeGetItem(key, fallback = null) {
  try { return localStorage.getItem(key) ?? fallback; } catch (e) { return fallback; }
}
function safeSetItem(key, value) {
  try { localStorage.setItem(key, value); } catch (e) {}
}

// ====================================================================
// ESTADO INTERNO
// ====================================================================

// Estado por micrófono para evitar race conditions
const micTestState = {
  1: { audioContext: null, stream: null, analyser: null, animationId: null, timeoutId: null },
  2: { audioContext: null, stream: null, analyser: null, animationId: null, timeoutId: null }
};

// Token por micrófono: invalida pruebas en vuelo cuando el usuario repite la
// prueba, pulsa Detener o sale de Config mientras getUserMedia sigue pendiente.
const micTestSeq = { 1: 0, 2: 0 };

let activeAvatarUser = "P1";
let settingsInitialized = false;
// Índice del mazo de avatares por usuario y categoría (clave "P1-superheroes", etc.)
const deckIndex = {};

// ====================================================================
// BASE DE DATOS DE AVATARES
// ====================================================================

const AVATAR_CATEGORIES = {
  superheroes: {
    name: "Superhéroes",
    icon: "⚡",
    color: "#FF6B6B",
    characters: [
      { id: "batman", name: "Batman", img: "../assets/avatares/batman.png" },
      { id: "black-panther", name: "Black Panther", img: "../assets/avatares/black-panther.png" },
      { id: "captain-america", name: "Captain America", img: "../assets/avatares/captain-america.png" },
      { id: "cyclops", name: "Cyclops", img: "../assets/avatares/cyclops.png" },
      { id: "deadpool", name: "Deadpool", img: "../assets/avatares/deadpool.png" },
      { id: "flash", name: "Flash", img: "../assets/avatares/flash.png" },
      { id: "gambit", name: "Gambit", img: "../assets/avatares/gambit.png" },
      { id: "hulk", name: "Hulk", img: "../assets/avatares/hulk.png" },
      { id: "iron-man", name: "Iron Man", img: "../assets/avatares/iron-man.png" },
      { id: "jean-grey", name: "Jean Grey", img: "../assets/avatares/jean-grey.png" },
      { id: "spider-man", name: "Spider Man", img: "../assets/avatares/spider-man.png" },
      { id: "storm", name: "Storm", img: "../assets/avatares/storm.png" },
      { id: "superman", name: "Superman", img: "../assets/avatares/superman.png" },
      { id: "thor", name: "Thor", img: "../assets/avatares/thor.png" },
      { id: "venom", name: "Venom", img: "../assets/avatares/venom.png" },
      { id: "wonder-woman", name: "Wonder Woman", img: "../assets/avatares/wonder-woman.png" },
      { id: "human-torch", name: "Human Torch", img: "../assets/avatares/human-torch.png" },
      { id: "beast", name: "Beast", img: "../assets/avatares/beast.png" },
      { id: "fantastic-four", name: "Fantastic Four", img: "../assets/avatares/fantastic-four.png" },
      { id: "wolverine", name: "Wolverine", img: "../assets/avatares/wolverine.png" },
      { id: "green-lantern", name: "Green Lantern", img: "../assets/avatares/green-lantern.png" },
      { id: "grey", name: "Grey", img: "../assets/avatares/grey.png" },
      { id: "magneto", name: "Magneto", img: "../assets/avatares/magneto.png" },
      { id: "mysterio", name: "Mysterio", img: "../assets/avatares/mysterio.png" },
      { id: "professor-x", name: "Professor X", img: "../assets/avatares/professor-x.png" },
      { id: "avengers", name: "Avengers", img: "../assets/avatares/avengers.png" },
      { id: "x-men", name: "X-Men", img: "../assets/avatares/x-men.png" },
    ]
  },
  personajes: {
    name: "Personajes",
    icon: "👽",
    color: "#AB8CFF",
    characters: [
      { id: "anonymous", name: "Anonymous", img: "../assets/avatares/anonymous.png" },
      { id: "baby-yoda", name: "Baby Yoda", img: "../assets/avatares/baby-yoda.png" },
      { id: "bart-simpson", name: "Bart", img: "../assets/avatares/bart.png" },
      { id: "brave", name: "Brave", img: "../assets/avatares/brave.png" },
      { id: "brutus", name: "Brutus", img: "../assets/avatares/brutus.png" },
      { id: "chucky", name: "Chucky", img: "../assets/avatares/chucky.png" },
      { id: "cookie-monster", name: "C Monster", img: "../assets/avatares/cookie-monster.png" },
      { id: "darth-vader", name: "Darth Vader", img: "../assets/avatares/darth-vader.png" },
      { id: "donald", name: "Donald", img: "../assets/avatares/donald.png" },
      { id: "finn", name: "Finn", img: "../assets/avatares/finn.png" },
      { id: "freddy", name: "Freddy", img: "../assets/avatares/freddy.png" },
      { id: "genie", name: "Genie", img: "../assets/avatares/genie.png" },
      { id: "groot", name: "Groot", img: "../assets/avatares/groot.png" },
      { id: "harry", name: "H.P", img: "../assets/avatares/harry.png" },
      { id: "hello-kitty", name: "H. Kitty", img: "../assets/avatares/hello-kitty.png" },
      { id: "homer", name: "Homero", img: "../assets/avatares/homer.png" },
      { id: "jake", name: "Jake", img: "../assets/avatares/jake.png" },
      { id: "jason", name: "Jason", img: "../assets/avatares/jason.png" },
      { id: "joker", name: "Joker", img: "../assets/avatares/joker.png" },
      { id: "lumpy-princess", name: "Lumpy Space", img: "../assets/avatares/lumpy-princess.png" },
      { id: "marceline", name: "Marceline", img: "../assets/avatares/marceline.png" },
      { id: "money-dali", name: "Money Dali", img: "../assets/avatares/money-dali.png" },
      { id: "morty", name: "Morty", img: "../assets/avatares/morty.png" },
      { id: "neo", name: "Neo", img: "../assets/avatares/neo.png" },
      { id: "pennywise", name: "Pennywise", img: "../assets/avatares/pennywise.png" },
      { id: "popeye", name: "Popeye", img: "../assets/avatares/popeye.png" },
      { id: "predator", name: "Predator", img: "../assets/avatares/predator.png" },
      { id: "r2-d2", name: "R2-D2", img: "../assets/avatares/r2-d2.png" },
      { id: "rick", name: "Rick", img: "../assets/avatares/rick.png" },
      { id: "sonic", name: "Sonic", img: "../assets/avatares/sonic.png" },
      { id: "stich", name: "Stitch", img: "../assets/avatares/stich.png" },
      { id: "stormtrooper", name: "Stormtrooper", img: "../assets/avatares/stormtrooper.png" },
      { id: "super-mario", name: "Super Mario", img: "../assets/avatares/super-mario.png" },
      { id: "walter", name: "Walter", img: "../assets/avatares/walter.png" },
      { id: "bender", name: "Bender", img: "../assets/avatares/bender.png" },
      { id: "c-3po", name: "C-3PO", img: "../assets/avatares/c-3po.png" },
      { id: "cheburashka", name: "Cheburashka", img: "../assets/avatares/cheburashka.png" },
      { id: "ice-king", name: "Ice King", img: "../assets/avatares/ice-king.png" },
      { id: "knight-helmet", name: "Knight Helmet", img: "../assets/avatares/knight-helmet.png" },
      { id: "martian", name: "Martian", img: "../assets/avatares/martian.png" },
      { id: "mummy", name: "Mummy", img: "../assets/avatares/mummy.png" },
      { id: "navi", name: "Na'vi", img: "../assets/avatares/navi.png" },
      { id: "ninja-turtle", name: "Ninja Turtle", img: "../assets/avatares/ninja-turtle.png" },
      { id: "olive-oyl", name: "Olive Oyl", img: "../assets/avatares/olive-oyl.png" },
      { id: "princess-bubblegum", name: "Princess Bubblegum", img: "../assets/avatares/princess-bubblegum.png" },
      { id: "woody-woodpecker", name: "Woody Woodpecker", img: "../assets/avatares/woody-woodpecker.png" },
      { id: "yoda", name: "Yoda", img: "../assets/avatares/yoda.png" },
    ]
  }
};

// ====================================================================
// UTILIDADES
// ====================================================================

export function showSaveNotification() {
  const notif = $("saveNotification");
  if (notif) {
    notif.classList.add("show");
    setTimeout(() => {
      notif.classList.remove("show");
    }, 2000);
  } else {
    // C5: el nodo #saveNotification no existe en el HTML; antes el guardado
    // era completamente silencioso.
    toast("Configuración guardada", "ok", 1600);
  }
}

export function applyAppTheme(theme) {
  const safeTheme = theme || "oscuro";
  document.documentElement.setAttribute("data-theme", safeTheme);
  // El CSS usa selectores body[data-theme=...]: sin esto el tema solo se
  // aplicaba al recargar (que sí ponía el atributo en body).
  if (document.body) document.body.setAttribute("data-theme", safeTheme);
  syncAppThemeCard(safeTheme);
  console.log("🎨 Tema aplicado de forma nativa:", safeTheme);
}

export function saveSetting(key, element) {
  if (!element) return;
  safeSetItem(key, element.value);
  showSaveNotification();
}

// ====================================================================
// ESCENARIO / TEMAS
// ====================================================================

const APP_THEMES = [
  { id: "oscuro", name: "Oscuro" },
  { id: "claro", name: "Claro" },
  { id: "neon", name: "Neón" },
  { id: "otono", name: "Otoño" }
];

const KARAOKE_STAGES = [
  { id: "theme-clasico", name: "Clásico", pv: { fondo: "#111827", linea: "#334155", texto: "#3b82f6" } },
  { id: "theme-moderno", name: "Moderno", pv: { fondo: "#082f49", linea: "rgba(6,182,212,0.25)", texto: "#06b6d4" } },
  { id: "theme-disco", name: "Disco", pv: { fondo: "#2e1065", linea: "rgba(219,39,119,0.3)", texto: "#facc15" } },
  { id: "theme-acustico", name: "Acústico", pv: { fondo: "#451a03", linea: "rgba(120,53,15,0.5)", texto: "#fcd34d" } },
  { id: "theme-fiesta", name: "Fiesta", pv: { fondo: "#3b1230", linea: "rgba(255,0,127,0.3)", texto: "#ff007f" } },
  { id: "theme-retrowave", name: "RetroWave", pv: { fondo: "#1a1155", linea: "rgba(255,45,149,0.35)", texto: "#00e5ff" } }
];

function syncAppThemeCard(theme) {
  document.querySelectorAll("#themeGrid .theme-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.themeId === theme);
    const check = card.querySelector(".theme-card-check");
    if (check) check.textContent = card.dataset.themeId === theme ? "✓ Activo" : "";
  });
}

export function renderAppThemeGrid() {
  const grid = $("themeGrid");
  if (!grid) return;

  // Solo renderizar una vez
  if (grid.dataset.rendered === "true") {
    syncAppThemeCard(safeGetItem("karaokeTrain_theme") || "oscuro");
    return;
  }

  const current = safeGetItem("karaokeTrain_theme") || "oscuro";

  grid.innerHTML = "";
  APP_THEMES.forEach((theme) => {
    const card = document.createElement("div");
    card.className = "theme-card" + (current === theme.id ? " active" : "");
    card.dataset.themeId = theme.id;
    card.innerHTML = `
      <div class="theme-preview ${theme.id}">
        <div class="pv-sidebar">
          <div class="pv-bar"></div>
          <div class="pv-bar"></div>
          <div class="pv-bar"></div>
          <div class="pv-bar"></div>
        </div>
        <div class="pv-content">
          <div class="pv-line"></div>
          <div class="pv-line short"></div>
          <div class="pv-block"></div>
        </div>
      </div>
      <div class="theme-card-name">${theme.name}</div>
      <span class="theme-card-check">${current === theme.id ? "✓ Activo" : ""}</span>
    `;
    card.addEventListener("click", () => {
      safeSetItem("karaokeTrain_theme", theme.id);
      applyAppTheme(theme.id);
      showSaveNotification();
    });
    grid.appendChild(card);
  });
  grid.dataset.rendered = "true";
}

export function renderKaraokeThemeGrid() {
  const grid = $("karaokeThemeGrid");
  if (!grid) return;

  // Solo renderizar una vez
  if (grid.dataset.rendered === "true") {
    const current = safeGetItem("karaokeTrain_stage") || "theme-clasico";
    document.querySelectorAll("#karaokeThemeGrid .theme-card").forEach((card) => {
      card.classList.toggle("active", card.dataset.themeId === current);
      const check = card.querySelector(".theme-card-check");
      if (check) check.textContent = card.dataset.themeId === current ? "✓ Activo" : "";
    });
    return;
  }

  const current = safeGetItem("karaokeTrain_stage") || "theme-clasico";

  grid.innerHTML = "";
  KARAOKE_STAGES.forEach((stage) => {
    const card = document.createElement("div");
    card.className = "theme-card" + (current === stage.id ? " active" : "");
    card.dataset.themeId = stage.id;
    card.innerHTML = `
      <div class="theme-preview stage" style="background: ${stage.pv.fondo};">
        <div class="pv-lyric" style="color: ${stage.pv.texto}; background: ${stage.pv.linea};">♫ La canción ♫</div>
        <div class="pv-line-row" style="background: ${stage.pv.texto};"></div>
      </div>
      <div class="theme-card-name">${stage.name}</div>
      <span class="theme-card-check">${current === stage.id ? "✓ Activo" : ""}</span>
    `;
    card.addEventListener("click", () => selectKaraokeStage(stage.id));
    grid.appendChild(card);
  });
  grid.dataset.rendered = "true";
}

function selectKaraokeStage(stageId) {
  safeSetItem("karaokeTrain_stage", stageId);

  document.querySelectorAll("#karaokeThemeGrid .theme-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.themeId === stageId);
    const check = card.querySelector(".theme-card-check");
    if (check) check.textContent = card.dataset.themeId === stageId ? "✓ Activo" : "";
  });

  // Usar evento personalizado en lugar de buscar DOM frágil
  window.dispatchEvent(new CustomEvent("karaokeThemeChanged", { detail: { stageId } }));

  showSaveNotification();
}

export function inicializarEscenarioDesdeMemoria() {
  // El tema del escenario se aplica en el canvas desde karaoke.js; aquí solo
  // se repinta la grid de selección con el valor guardado en localStorage.
  renderKaraokeThemeGrid();
}

// ====================================================================
// INIT GENERAL
// ====================================================================

export async function initSettings() {
  if (settingsInitialized) return;  
  settingsInitialized = true;

  // C2: `micSensitivity` no existe en el HTML; se eliminó el bloque muerto.

  const settings = {
    micCount: "karaokeTrain_micCount",
    difficultyLevel: "karaokeTrain_difficulty",
    karaokeDifficultyLevel: "karaokeTrain_karaoke_difficulty",
    pentagramDifficulty: "karaokeTrain_pentagram"
  };

  Object.entries(settings).forEach(([id, storageKey]) => {
    const el = $(id);
    if (!el) return;

    const saved = safeGetItem(storageKey);
    if (saved !== null) el.value = saved;

    el.addEventListener("change", (e) => {
      const value = e.target.value;
      safeSetItem(storageKey, value);
      showSaveNotification();

      if (id === "micCount") {
        toggleMic2Visibility();
      }
    });
  });

  const mic1Select = $("mic1Select");
  if (mic1Select) {
    mic1Select.addEventListener("change", () => saveMicSelection(1));
  }
  const mic2Select = $("mic2Select");
  if (mic2Select) {
    mic2Select.addEventListener("change", () => saveMicSelection(2));
  }

  // FIX: Cargar micrófonos disponibles al inicializar
  await loadAvailableMics();

  renderAppThemeGrid();
  applyAppTheme(safeGetItem("karaokeTrain_theme") || "oscuro");
  inicializarEscenarioDesdeMemoria();
  initializeAvatarSelector();
  toggleMic2Visibility();

  // Botones de Primeros pasos: navegan al tab indicado.
  document.querySelectorAll("[data-go]").forEach((btn) => {
    if (btn.dataset.goBound) return;
    btn.dataset.goBound = "true";
    btn.addEventListener("click", () => {
      // window.showTab evita importar ../script.js pelado: index.html lo carga
      // como script.js?v=N y el import pelado duplicaría el módulo (doble
      // estado de navegación, cleanup salteado y listeners duplicados).
      if (typeof window.showTab === "function") window.showTab(btn.dataset.go);
      else console.warn("No se pudo navegar a", btn.dataset.go);
    });
  });
}

// ====================================================================
// AVATARES
// ====================================================================

function storageKeysForUser(user) {
  const prefix = user === "P2" ? "karaokeTrain_p2" : "karaokeTrain_p1";
  return {
    avatar: prefix + "_avatar",
    name: prefix + "_name"
  };
}

function getUserPrefix(user) {
  return user === "P2" ? "P2" : "P1";
}

export function initializeAvatarSelector() {
  initializeAvatarUserTabs();

  ["P1", "P2"].forEach((user) => {
    const tabsContainer = $("avatarCategoryTabs" + user);
    if (tabsContainer) tabsContainer.innerHTML = "";

    Object.entries(AVATAR_CATEGORIES).forEach(([key, category]) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "avatar-category-tab" + (key === "superheroes" ? " active" : "");
      btn.dataset.category = key;
      btn.innerHTML = `${category.icon} ${category.name}`;
      btn.onclick = () => switchAvatarCategory(user, key);
      tabsContainer.appendChild(btn);
    });

    renderAvatarGrid(user, "superheroes");
  });
}

function initializeAvatarUserTabs() {
  const defaultNames = { P1: "Usuario 1", P2: "Usuario 2" };

  document.querySelectorAll(".avatar-user-tab").forEach((tab) => {
    // Sin guarda se duplican los handlers al re-entrar a Config (doble
    // avatarChanged → doble repintado del monitor karaoke).
    if (tab.dataset.bound) return;
    tab.dataset.bound = "true";
    tab.addEventListener("click", (e) => {
      const target = e.target && e.target.closest ? e.target.closest(".avatar-user-input") : null;
      if (target) return;
      const user = tab.dataset.avatarUser || "P1";
      activeAvatarUser = user;
      const panel = $("avatarUserPanel" + user);
      document.querySelectorAll(".avatar-user-panel").forEach((p) => (p.style.display = "none"));
      document.querySelectorAll(".avatar-user-tab").forEach((t) => {
        t.classList.remove("active");
        t.setAttribute("aria-selected", "false");
      });
      if (panel) panel.style.display = "block";
      tab.classList.add("active");
      tab.setAttribute("aria-selected", "true");
    });
  });

  document.querySelectorAll(".avatar-user-input").forEach((input) => {
    const user = input.dataset.user || "P1";
    const keys = storageKeysForUser(user);
    input.value = safeGetItem(keys.name) || defaultNames[user];

    if (input.dataset.bound) return;
    input.dataset.bound = "true";
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("mousedown", (e) => e.stopPropagation());
    input.addEventListener("keydown", (e) => e.stopPropagation());

    input.addEventListener("input", () => {
      safeSetItem(keys.name, input.value);
      notifyAvatarChange(user);
    });

    input.addEventListener("blur", () => {
      if (!input.value.trim()) input.value = defaultNames[user];
    });
  });
}

export function switchAvatarCategory(user, categoryKey) {
  if (!AVATAR_CATEGORIES[categoryKey]) return;
  const tabs = document.querySelectorAll('#avatarCategoryTabs' + user + ' .avatar-category-tab');
  tabs.forEach((btn) => btn.classList.toggle("active", btn.dataset.category === categoryKey));
  renderAvatarGrid(user, categoryKey);
}

export function renderAvatarGrid(user, categoryKey) {
  const gridContainer = $("avatarGrid" + user);
  if (!gridContainer) return;

  const category = AVATAR_CATEGORIES[categoryKey] || AVATAR_CATEGORIES.superheroes;
  const characters = category.characters;
  const deckKey = user + "-" + categoryKey;

  let idx = 0;
  const saved = loadAvatarFromStorage(user);
  if (saved && saved.category === categoryKey) {
    const found = characters.findIndex((c) => c.id === saved.id);
    if (found !== -1) idx = found;
  }
  deckIndex[deckKey] = idx;

  gridContainer.innerHTML = "";

  const deck = document.createElement("div");
  deck.className = "avatar-deck";

  const stack = document.createElement("div");
  stack.className = "avatar-deck-stack";

  const total = characters.length;

  characters.forEach((character, i) => {
    const card = document.createElement("div");
    const isActive = i === idx;
    card.className = "avatar-deck-card" + (isActive ? " active" : "");
    card.dataset.avatarId = character.id;

    if (!isActive) {
      const distance = Math.abs(i - idx);
      card.style.zIndex = Math.max(1, 10 - distance);
      card.style.transform = "translateX(-50%) translateY(" + (10 + distance * 6) + "px) scale(" + (1 - distance * 0.06) + ")";
      card.style.opacity = 0.5 - distance * 0.08;
    }

    card.onclick = () => {
      if (i !== idx) {
        deckIndex[deckKey] = i;
        selectAvatar(user, { ...character, category: categoryKey });
        renderAvatarGrid(user, categoryKey);
      }
    };

    const avatarImg = character.img
      ? "<img src=\"" + character.img + "\" alt=\"" + character.name + "\" style=\"width:72px; height:72px; border-radius:8px; object-fit:contain; background:var(--bg-main);\" />"
      : "<div style=\"width:72px; height:72px; background:var(--bg-main); border-radius:8px; display:flex; align-items:center; justify-content:center; color:var(--text-muted); font-size:2em;\">" + (character.name || "?").charAt(0).toUpperCase() + "</div>";

    card.innerHTML = "<div style=\"text-align:center; margin:4px 0;\">" + avatarImg + "<div style=\"font-size:0.68em; margin-top:5px; color:var(--text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:150px;\">" + character.name + "</div></div>";
    stack.appendChild(card);
  });

  const arrowLeft = document.createElement("button");
  arrowLeft.type = "button";
  arrowLeft.className = "avatar-deck-arrow left";
  arrowLeft.title = "Anterior";
  arrowLeft.textContent = "\u2039";
  arrowLeft.onclick = (e) => {
    e.stopPropagation();
    let n = deckIndex[deckKey] ?? 0;
    n = n > 0 ? n - 1 : total - 1;
    deckIndex[deckKey] = n;
    selectAvatar(user, { ...characters[n], category: categoryKey });
    renderAvatarGrid(user, categoryKey);
  };

  const arrowRight = document.createElement("button");
  arrowRight.type = "button";
  arrowRight.className = "avatar-deck-arrow right";
  arrowRight.title = "Siguiente";
  arrowRight.textContent = "\u203a";
  arrowRight.onclick = (e) => {
    e.stopPropagation();
    let n = deckIndex[deckKey] ?? 0;
    n = n < total - 1 ? n + 1 : 0;
    deckIndex[deckKey] = n;
    selectAvatar(user, { ...characters[n], category: categoryKey });
    renderAvatarGrid(user, categoryKey);
  };

  const counter = document.createElement("div");
  counter.className = "avatar-deck-counter";
  counter.textContent = (idx + 1) + " / " + total;

  deck.appendChild(stack);
  deck.appendChild(arrowLeft);
  deck.appendChild(arrowRight);
  deck.appendChild(counter);

  gridContainer.appendChild(deck);
}




export function selectAvatar(user, character) {
  if (!character || !character.id) return;

  const keys = storageKeysForUser(user);
  safeSetItem(keys.avatar, JSON.stringify(character));

  notifyAvatarChange(user);
}

function loadAvatarFromStorage(user) {
  try {
    const keys = storageKeysForUser(user);
    const saved = safeGetItem(keys.avatar);
    if (!saved) return null;

    const parsed = JSON.parse(saved);
    if (!parsed || !parsed.id) return null;

    if (parsed.category && AVATAR_CATEGORIES[parsed.category]) {
      const char = AVATAR_CATEGORIES[parsed.category].characters.find((c) => c.id === parsed.id);
      if (char) return { ...char, category: parsed.category };
    }

    for (const [categoryKey, category] of Object.entries(AVATAR_CATEGORIES)) {
      const char = category.characters.find((c) => c.id === parsed.id);
      if (char) return { ...char, category: categoryKey };
    }

    return null;
  } catch (e) {
    return null;
  }
}

function notifyAvatarChange(user) {
  const avatar = loadAvatarFromStorage(user);
  const keys = storageKeysForUser(user);
  window.dispatchEvent(new CustomEvent("avatarChanged", {
    detail: {
      user,
      avatar
    }
  }));
}

window.getAvatarForUser = function (user) {
  const avatar = loadAvatarFromStorage(user);
  const keys = storageKeysForUser(user);
  return {
    avatar: avatar || null,
    name: avatar ? avatar.name : null,
    userName: safeGetItem(keys.name) || ""
  };
};

// NOTA: se eliminó guardarUsuario() (rota: usaba clase inexistente Persona y
// elemento inexistente nombreUsuario; el flujo real es selectAvatar + storage).

// ====================================================================
// MICRÓFONOS
// ====================================================================

// Token de secuencia: varias rutas llaman a loadAvailableMics() (initSettings,
// showTab, prueba de micrófono y el botón de refresco). Solo la llamada más
// reciente puede pintar los <select> y re-habilitar el botón; las anteriores
// abortan al volver de enumerateDevices() para no pisar la selección actual.
let loadMicsSeq = 0;

export async function loadAvailableMics() {
  const mySeq = ++loadMicsSeq;
  const btn = $("refreshMicsBtn");
  if (btn) {
    btn.disabled = true;
    btn.classList.add("btn-actualizando");
  }

  try {
    if (!navigator.mediaDevices?.enumerateDevices || !navigator.mediaDevices?.getUserMedia) {
      if (mySeq !== loadMicsSeq) return;
      console.error("El navegador no soporta mediaDevices.");
      const mic1Select = $("mic1Select");
      const mic2Select = $("mic2Select");
      if (mic1Select) mic1Select.innerHTML = `<option value="">⚠️ Navegador no compatible</option>`;
      if (mic2Select) mic2Select.innerHTML = `<option value="">⚠️ Navegador no compatible</option>`;
      return;
    }

    // Sin pedir permiso al abrir Config: solo enumerar. Los labels llegan
    // vacíos hasta que el usuario pruebe un mic (ahí se pide el permiso con
    // explicación) y entonces se re-enumera con nombres reales.
    const devices = await navigator.mediaDevices.enumerateDevices();
    // Si otra llamada más reciente arrancó mientras esperábamos, no tocar el DOM:
    // esa llamada es la dueña de los <select> y del botón de refresco.
    if (mySeq !== loadMicsSeq) return;
    const mics = devices.filter((d) => d.kind === "audioinput");

    const mic1Select = $("mic1Select");
    const mic2Select = $("mic2Select");

    const populateMicSelect = (selectEl, storageKey) => {
      if (!selectEl) return;

      selectEl.innerHTML = "";

      if (mics.length === 0) {
        selectEl.innerHTML = `<option value="">No se detectaron micrófonos</option>`;
        return;
      }

      mics.forEach((mic, index) => {
        const option = document.createElement("option");
        option.value = mic.deviceId;
        option.textContent = mic.label || `Micrófono ${index + 1} (nombre al probar)`;
        selectEl.appendChild(option);
      });

      const savedMic = safeGetItem(storageKey);
      if (savedMic && mics.some((mic) => mic.deviceId === savedMic)) {
        selectEl.value = savedMic;
      }
    };

    populateMicSelect(mic1Select, "karaokeTrain_mic1");
    populateMicSelect(mic2Select, "karaokeTrain_mic2");

    // Dúo agnóstico al hardware: por defecto Mic 1 ≠ Mic 2 cuando hay 2+
    // dispositivos (USB, 3.5mm o mixto). Si ambos quedan iguales, el dúo
    // falla o duplica el mismo hardware.
    if (mic1Select && mic2Select && mics.length > 1 && mic1Select.value && mic1Select.value === mic2Select.value) {
      const otro = mics.find((m) => m.deviceId !== mic1Select.value);
      if (otro) {
        mic2Select.value = otro.deviceId;
        safeSetItem("karaokeTrain_mic2", otro.deviceId);
        console.log("🎙️ Mic 2 ajustado a un dispositivo distinto para el dúo:", otro.label || otro.deviceId);
      }
    }

    console.log("🎙️ Micrófonos detectados y sincronizados:", mics.length);
  } catch (error) {
    // Un error de una llamada vieja no debe reemplazar la lista de la nueva.
    if (mySeq !== loadMicsSeq) return;
    console.error("Error crítico al enumerar los micrófonos del sistema:", error);
    const mic1Select = $("mic1Select");
    const mic2Select = $("mic2Select");
    if (mic1Select) mic1Select.innerHTML = `<option value="">⚠️ Error al detectar micrófonos</option>`;
    if (mic2Select) mic2Select.innerHTML = `<option value="">⚠️ Error al detectar micrófonos</option>`;
  } finally {
    if (btn && mySeq === loadMicsSeq) {
      btn.disabled = false;
      btn.classList.remove("btn-actualizando");
    }
  }
}

export function toggleMic2Visibility() {
  const micCount = $("micCount");
  const mic2Group = $("mic2Group");
  if (!micCount || !mic2Group) return;

  mic2Group.style.display = micCount.value === "2" ? "block" : "none";
}

export function getSelectedMicId(micNumber) {
  const selectId = micNumber === 1 ? "mic1Select" : "mic2Select";
  const select = $(selectId);
  return select ? select.value : null;
}

// Cantidad de cantantes configurada (1 o 2). Karaoke la usa para no abrir el
// mic 2 cuando Config está en "1 Cantante", aunque el <select> oculto conserve
// un dispositivo guardado de una sesión anterior.
export function getMicCount() {
  const el = $("micCount");
  if (el && (el.value === "1" || el.value === "2")) return el.value;
  return safeGetItem("karaokeTrain_micCount") === "2" ? "2" : "1";
}

// Dificultad del pentagrama (karaoke): tolerancia en semitonos para que la
// nota cuente como afinada. Siempre Fácil ±3 semitonos (única dificultad,
// sin opciones de usuario; se usa internamente para el puntaje y la banda
// de tolerancia del pentagrama).
export function getPentagramTolerance() {
  try {
    const level = safeGetItem("karaokeTrain_pentagram") || "facil";
    if (level === "facil") return 3;
    safeSetItem("karaokeTrain_pentagram", "facil");
    return 3;
  } catch (e) {
    return 3;
  }
}

// Dificultad del afinador: tolerancia en centavos (100 centavos = 1 semitono).
// Siempre Medio ±30¢.
export function getDifficultyLevel() {
  try {
    const level = safeGetItem("karaokeTrain_difficulty") || "medio";
    if (level === "medio") return 1;
    safeSetItem("karaokeTrain_difficulty", "medio");
    return 1;
  } catch (e) {
    return 1;
  }
}

export function getDifficultyLevelLabel() {
  try {
    const level = safeGetItem("karaokeTrain_difficulty") || "medio";
    if (level === "medio") return "Medio (±30¢)";
    safeSetItem("karaokeTrain_difficulty", "medio");
    return "Medio (±30¢)";
  } catch (e) {
    return "Medio (±30¢)";
  }
}

export function saveMicSelection(micNumber) {
  const selectId = micNumber === 1 ? "mic1Select" : "mic2Select";
  const storageKey = micNumber === 1 ? "karaokeTrain_mic1" : "karaokeTrain_mic2";
  const select = $(selectId);

  if (!select) return;

  safeSetItem(storageKey, select.value);
  const otroSelect = $(micNumber === 1 ? "mic2Select" : "mic1Select");
  if (otroSelect && otroSelect.value && otroSelect.value === select.value) {
    console.warn("⚠️ Mic 1 y Mic 2 son el mismo dispositivo: el dúo necesita dos micrófonos distintos.");
  }
  showSaveNotification();
}

export async function testMicrophone(micNumber) {
  // 1. Detener prueba previa SOLO de este micrófono e invalidar cualquier
  // ejecución anterior que siga esperando permisos o re-enumerando.
  stopMicTest(micNumber);
  const mySeq = ++micTestSeq[micNumber];

  const selectId = micNumber === 1 ? "mic1Select" : "mic2Select";
  const fillId = micNumber === 1 ? "mic1LevelFill" : "mic2LevelFill";
  const statusId = micNumber === 1 ? "mic1Status" : "mic2Status";
  
  const select = document.getElementById(selectId);
  const fill = document.getElementById(fillId);
  const status = document.getElementById(statusId);

  if (!select?.value) return alert("Selecciona un mic");

  // Recursos locales de ESTA prueba. No se publican en micTestState hasta
  // validar el token tras cada await; si la sesión cambió, se liberan aquí y
  // no se pisan los de una prueba más reciente.
  let stream = null;
  let audioContext = null;

  try {
    // Mismas constraints que karaoke: sin AEC/NS y SIN AGC (el AGC del
    // navegador es un lazo lento que karaoke no usa al grabar). La ganancia
    // ×3 de análisis se aplica más abajo para que la barra refleje el mismo
    // nivel que el medidor y el detector de pitch de karaoke.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: select.value }, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });

    // Salir de Config o un segundo clic incrementan micTestSeq: esta ejecución
    // ya es obsoleta y no debe encender el micrófono ni tocar el estado.
    if (mySeq !== micTestSeq[micNumber]) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }

    // Ya hay permiso: re-enumerar para mostrar los nombres reales.
    try { await loadAvailableMics(); } catch (e) {}
    if (mySeq !== micTestSeq[micNumber]) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }

    const CtxCtor = window.AudioContext || window.webkitAudioContext;
    audioContext = new CtxCtor();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    if (mySeq !== micTestSeq[micNumber]) {
      stream.getTracks().forEach(t => t.stop());
      if (audioContext.state !== "closed") audioContext.close().catch(() => {});
      return;
    }

    // Sesión vigente: publicar los recursos para que stopMicTest los controle.
    const state = micTestState[micNumber];
    state.stream = stream;
    state.audioContext = audioContext;
    const source = audioContext.createMediaStreamSource(stream);
    state.analyser = audioContext.createAnalyser();
    state.analyser.fftSize = 512;
    // Misma ganancia ×3 que la ruta de análisis de karaoke. Solo afecta a la
    // barra de prueba; el stream que se graba sigue crudo.
    const analysisGain = audioContext.createGain();
    analysisGain.gain.value = 3;
    source.connect(analysisGain);
    analysisGain.connect(state.analyser);

    // RMS temporal (como en karaoke): el promedio de bins de frecuencia
    // incluía bandas silenciosas y marcaba bajo aunque el mic funcionara.
    const timeData = new Float32Array(state.analyser.fftSize);

    if (status) status.innerText = "🎤 Probando...";

    function draw() {
      if (!state.stream || mySeq !== micTestSeq[micNumber]) return;
      state.animationId = requestAnimationFrame(draw);
      
      state.analyser.getFloatTimeDomainData(timeData);

      let sum = 0;
      for (let i = 0; i < timeData.length; i++) sum += timeData[i] * timeData[i];
      const rms = Math.sqrt(sum / timeData.length);
      // Misma escala que el medidor de karaoke (RMS con ganancia ×3, ×220).
      const volume = Math.min(100, rms * 220);

      if (fill) fill.style.width = volume + "%";
    }

    draw();

    // Auto-apagado en 5 segundos para no gastar batería
    state.timeoutId = setTimeout(() => stopMicTest(micNumber), 5000);

  } catch (err) {
    // Si el fallo ocurre antes de publicar en micTestState, liberar los
    // recursos locales (p. ej. resume() rechazado). Es idempotente con
    // stopMicTest si ya estaban publicados.
    if (stream) {
      try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    }
    if (audioContext && audioContext.state !== "closed") {
      try { audioContext.close().catch(() => {}); } catch (e) {}
    }

    // Si otra prueba más reciente tomó el control, no detenerla ni mostrar
    // el error de una sesión que ya fue reemplazada.
    if (mySeq !== micTestSeq[micNumber]) return;

    // C3: stopMicTest() resetea el status a "Haz clic para probar"; por eso el
    // mensaje de error se pintaba y se borraba en el mismo instante. Primero
    // limpiamos y después escribimos el diagnóstico real.
    const nombre = err?.name || "";
    const detalle = nombre === "NotAllowedError"
      ? "permiso de micrófono denegado. Revisa el candado de la barra de direcciones."
      : nombre === "NotReadableError"
        ? "el micrófono está en uso por otra aplicación."
        : nombre === "NotFoundError" || nombre === "OverconstrainedError"
          ? "no se encontró el micrófono seleccionado. Vuelve a Config y elige otro."
          : (err?.message || "error desconocido al abrir el micrófono.");
    stopMicTest(micNumber);
    if (status) status.innerText = `❌ ${detalle}`;
    toast(`Micrófono ${micNumber}: ${detalle}`, "error", 5000);
  }
}

export function stopMicTest(micNumber, uiFeedback = false) {
  const state = micNumber ? micTestState[micNumber] : null;
  
  if (state) {
    // Invalida cualquier prueba en vuelo para este micrófono (doble clic,
    // salida de Config durante el prompt de permiso, etc.).
    micTestSeq[micNumber]++;
    if (state.animationId) cancelAnimationFrame(state.animationId);
    if (state.timeoutId) clearTimeout(state.timeoutId);
    if (state.stream) {
      state.stream.getTracks().forEach(t => t.stop());
      state.stream = null;
    }
    if (state.audioContext && state.audioContext.state !== "closed") {
      state.audioContext.close().catch(() => {});
      state.audioContext = null;
    }
    state.analyser = null;
    state.animationId = null;
    state.timeoutId = null;
    
    // Reset UI solo para este micrófono
    const fill = document.getElementById(micNumber === 1 ? "mic1LevelFill" : "mic2LevelFill");
    const status = document.getElementById(micNumber === 1 ? "mic1Status" : "mic2Status");
    if (fill) fill.style.width = "0%";
    if (status) status.innerText = "Haz clic para probar";
    
    // Feedback visual al botón Detener solo cuando el usuario hace clic explícitamente
    if (uiFeedback) {
      const btnStop = document.getElementById(micNumber === 1 ? "stopMic1TestBtn" : "stopMic2TestBtn");
      if (btnStop) {
        btnStop.disabled = true;
        btnStop.textContent = "⏹️ Deteniendo…";
        setTimeout(() => {
          btnStop.disabled = false;
          btnStop.textContent = "Detener";
        }, 400);
      }
    }
  } else {
    // Stop all (cleanup al salir de config) - sin UI feedback
    [1, 2].forEach(n => stopMicTest(n, false));
  }
}

// Función de limpieza al salir de la pestaña Configuración
export function destroyConfig() {
  stopMicTest(); // Sin argumento = stop all
  // C1: NO resetear `settingsInitialized`. Al volver a Config, initSettings()
  // registraba otra vez todos los listeners (micCount, dificultad, mics,
  // botones de prueba...) y se acumulaban en cada visita. Los grids son
  // estáticos; su estado activo se sincroniza con syncAppThemeCard().
}

export function initConfig() {
  // Delegar en el init completo: el anterior solo pintaba grids y dejaba
  // mics/tema/avatares desincronizados tras un destroy.
  return initSettings();
}
