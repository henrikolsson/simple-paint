type Point = { x: number; y: number };
type SavedPainting = {
  id: string;
  createdAt: number;
  dataUrl: string;
};

const canvas = document.getElementById("paintCanvas") as HTMLCanvasElement | null;
const ctx = canvas?.getContext("2d", { alpha: false });
const colorButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>(".color-swatch"),
);
const customColorInput = document.getElementById("customColor") as HTMLInputElement | null;
const lockToggle = document.getElementById("lockToggle") as HTMLButtonElement | null;
const clearButton = document.getElementById("clearButton") as HTMLButtonElement | null;
const undoButton = document.getElementById("undoButton") as HTMLButtonElement | null;
const redoButton = document.getElementById("redoButton") as HTMLButtonElement | null;
const speedSlider = document.getElementById("speedControl") as HTMLInputElement | null;
const speedValue = document.getElementById("speedValue") as HTMLOutputElement | null;
const cursorIndicator = document.getElementById("cursorIndicator") as HTMLDivElement | null;
const helperText = document.getElementById("helperText");
const savedPaintingsGrid = document.getElementById("savedPaintings");
const lockTarget: HTMLElement = (document.body ?? document.documentElement) as HTMLElement;

const BRUSH_SIZE = 22;
const historyLimit = 20;
const MAX_SAVED_PAINTINGS = Infinity;
const STORAGE_DB_NAME = "simple-paint-gallery";
const STORAGE_STORE_NAME = "paintings";
const STORAGE_VERSION = 1;
const LOCAL_STORAGE_KEY = "simple-paint-gallery";

const state = {
  brushColor: customColorInput?.value ?? "#ff6b6b",
  drawing: false,
  pointerLocked: false,
  lastPoint: { x: 0, y: 0 } as Point,
  virtualPoint: { x: 0, y: 0 } as Point,
  currentPaintingId: null as string | null,
  pointerSpeed: speedSlider ? parseFloat(speedSlider.value) || 1 : 1,
};

const history = {
  undoStack: [] as ImageData[],
  redoStack: [] as ImageData[],
};

let lastCanvasWidth = 0;
let lastCanvasHeight = 0;
let paintDbPromise: Promise<IDBDatabase> | null = null;
let useLocalStorageFallback = typeof indexedDB === "undefined";
let hoveredGalleryCard: HTMLElement | null = null;

if (!canvas || !ctx) {
  throw new Error("Canvas element is missing.");
}

setupCanvas();
setupColors();
setupDrawing();
setupPointerLock();
setupHistoryControls();
setupGallery();
setupSpeedControl();

function setupCanvas() {
  fitCanvasToStage(false);
  let resizeHandle: number | undefined;
  window.addEventListener("resize", () => {
    window.clearTimeout(resizeHandle);
    resizeHandle = window.setTimeout(() => fitCanvasToStage(true), 180);
  });
}

function fitCanvasToStage(preserveDrawing: boolean) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) {
    return;
  }
  const previousPoint = { ...state.virtualPoint };

  let snapshot: HTMLCanvasElement | null = null;
  if (preserveDrawing) {
    snapshot = document.createElement("canvas");
    snapshot.width = canvas.width;
    snapshot.height = canvas.height;
    const snapshotCtx = snapshot.getContext("2d");
    if (snapshotCtx) {
      snapshotCtx.drawImage(canvas, 0, 0);
    }
  }

  canvas.width = rect.width;
  canvas.height = rect.height;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.imageSmoothingEnabled = true;
  paintCanvasBackground();

  if (snapshot) {
    ctx.drawImage(snapshot, 0, 0, snapshot.width, snapshot.height, 0, 0, canvas.width, canvas.height);
  }

  if (!state.virtualPoint.x && !state.virtualPoint.y) {
    state.virtualPoint = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  } else {
    state.virtualPoint = clampPointToViewport(previousPoint);
  }

  if (state.pointerLocked) {
    showCursor(state.virtualPoint);
  }

  const sizeChanged = canvas.width !== lastCanvasWidth || canvas.height !== lastCanvasHeight;
  lastCanvasWidth = canvas.width;
  lastCanvasHeight = canvas.height;

  if (sizeChanged || !history.undoStack.length) {
    resetHistoryFromCanvas();
  }
}

function paintCanvasBackground() {
  ctx.save();
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
}

function setupColors() {
  setBrushColor(state.brushColor);

  colorButtons.forEach((button) => {
    button.addEventListener("click", () => {
      const color = button.dataset.color;
      if (!color) {
        return;
      }
      setBrushColor(color);
      colorButtons.forEach((btn) => btn.classList.toggle("is-active", btn === button));
    });
  });

  const defaultButton = colorButtons.find((btn) => btn.dataset.color === state.brushColor);
  defaultButton?.classList.add("is-active");

  customColorInput?.addEventListener("input", (event) => {
    const value = (event.target as HTMLInputElement).value;
    setBrushColor(value);
    colorButtons.forEach((btn) => btn.classList.remove("is-active"));
  });
}

function setBrushColor(color: string) {
  state.brushColor = color;
  cursorIndicator?.style.setProperty("--cursor-color", color);
}

function setupDrawing() {
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("pointerleave", () => {
    if (!state.pointerLocked) {
      hideCursor();
      updateGalleryHoverFromPoint(null);
    }
  });
  document.addEventListener("mouseup", stopDrawing);
  document.addEventListener("pointerup", stopDrawing);
  document.addEventListener("pointercancel", stopDrawing);
  document.addEventListener("pointermove", handleLockedPointerMove);
  document.addEventListener("pointerdown", handleLockedPointerDown, true);
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0) {
    return;
  }
  const viewportPoint = state.pointerLocked ? state.virtualPoint : getViewportPoint(event);
  startStrokeAtViewportPoint(viewportPoint);

  if (!state.pointerLocked) {
    requestPointerLock();
  }
}

function onPointerMove(event: PointerEvent) {
  if (state.pointerLocked) {
    return;
  }
  const viewportPoint = clampPointToViewport(getViewportPoint(event));
  state.virtualPoint = viewportPoint;
  const canvasPoint = viewportToCanvas(viewportPoint);
  if (state.drawing) {
    strokeLine(canvasPoint);
  } else {
    state.lastPoint = canvasPoint;
  }
  showCursor(viewportPoint);
  updateGalleryHoverFromPoint(viewportPoint);
}

function onPointerUp(event: PointerEvent) {
  stopDrawing();
}

function stopDrawing() {
  if (!state.drawing) {
    return;
  }
  state.drawing = false;
  pushHistorySnapshot();
  void autoSavePainting();
}

function startStrokeAtViewportPoint(viewportPoint: Point) {
  const clampedPoint = clampPointToViewport({ ...viewportPoint });
  state.virtualPoint = clampedPoint;
  if (!isViewportPointInsideCanvas(clampedPoint)) {
    return;
  }

  showCursor(clampedPoint);
  helperText?.classList.add("is-hidden");
  state.drawing = true;
  const canvasPoint = viewportToCanvas(clampedPoint);
  state.lastPoint = canvasPoint;
  drawDot(canvasPoint);
}

function drawDot(point: Point) {
  ctx.fillStyle = state.brushColor;
  ctx.beginPath();
  ctx.arc(point.x, point.y, BRUSH_SIZE * 0.45, 0, Math.PI * 2);
  ctx.fill();
}

function strokeLine(nextPoint: Point) {
  ctx.strokeStyle = state.brushColor;
  ctx.lineWidth = BRUSH_SIZE;
  ctx.beginPath();
  ctx.moveTo(state.lastPoint.x, state.lastPoint.y);
  ctx.lineTo(nextPoint.x, nextPoint.y);
  ctx.stroke();
  state.lastPoint = nextPoint;
}

function getViewportPoint(event: MouseEvent | PointerEvent): Point {
  return {
    x: event.clientX,
    y: event.clientY,
  };
}

function viewportToCanvas(point: Point): Point {
  const rect = canvas.getBoundingClientRect();
  return {
    x: clamp(point.x - rect.left, 0, rect.width),
    y: clamp(point.y - rect.top, 0, rect.height),
  };
}

function isViewportPointInsideCanvas(point: Point) {
  const rect = canvas.getBoundingClientRect();
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}

function clampPointToViewport(point: Point): Point {
  return {
    x: clamp(point.x, 0, getViewportWidth()),
    y: clamp(point.y, 0, getViewportHeight()),
  };
}

function getViewportWidth() {
  return window.innerWidth || document.documentElement.clientWidth || canvas.width;
}

function getViewportHeight() {
  return window.innerHeight || document.documentElement.clientHeight || canvas.height;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function showCursor(point: Point) {
  cursorIndicator?.classList.add("is-visible");
  cursorIndicator?.style.setProperty("--cursor-color", state.brushColor);
  cursorIndicator?.style.setProperty("--cursor-size", `${BRUSH_SIZE * 2}px`);
  cursorIndicator?.style.setProperty("left", `${point.x}px`);
  cursorIndicator?.style.setProperty("top", `${point.y}px`);
  cursorIndicator?.classList.toggle("is-outside", !isViewportPointInsideCanvas(point));
}

function hideCursor() {
  cursorIndicator?.classList.remove("is-visible");
}

function setupPointerLock() {
  if (lockToggle) {
    lockToggle.addEventListener("click", (event) => {
      if (state.pointerLocked) {
        document.exitPointerLock?.();
      } else {
        const clickPoint = getViewportPoint(event);
        state.virtualPoint = clampPointToViewport(clickPoint);
        showCursor(state.virtualPoint);
        requestPointerLock();
      }
    });
  }

  document.addEventListener("pointerlockchange", () => {
    const locked = document.pointerLockElement === lockTarget;
    state.pointerLocked = locked;
    document.body?.classList.toggle("pointer-locked", locked);

    if (lockToggle) {
      lockToggle.textContent = locked ? "Let the cursor wander" : "Keep the cursor inside";
    }

    if (locked) {
      showCursor(state.virtualPoint);
      helperText?.classList.add("is-hidden");
    } else if (!state.drawing) {
      hideCursor();
      updateGalleryHoverFromPoint(null);
    }
  });

  document.addEventListener("pointerlockerror", () => {
    state.pointerLocked = false;
    document.body?.classList.remove("pointer-locked");
  });
}

function requestPointerLock() {
  if (!lockTarget || typeof lockTarget.requestPointerLock !== "function") {
    return;
  }
  lockTarget.requestPointerLock();
}

function handleLockedPointerMove(event: PointerEvent) {
  if (!state.pointerLocked) {
    return;
  }
  const movementX = event.movementX ?? 0;
  const movementY = event.movementY ?? 0;
  const speed = state.pointerSpeed || 1;
  const nextViewportPoint = clampPointToViewport({
    x: state.virtualPoint.x + movementX * speed,
    y: state.virtualPoint.y + movementY * speed,
  });

  state.virtualPoint = nextViewportPoint;
  const canvasPoint = viewportToCanvas(nextViewportPoint);
  showCursor(nextViewportPoint);
  updateGalleryHoverFromPoint(nextViewportPoint);

  if (state.drawing) {
    strokeLine(canvasPoint);
  } else {
    state.lastPoint = canvasPoint;
  }
}

function handleLockedPointerDown(event: PointerEvent) {
  if (!state.pointerLocked || event.button !== 0) {
    return;
  }
  const viewportPoint = { ...state.virtualPoint };
  const hitElement = document.elementFromPoint(viewportPoint.x, viewportPoint.y) as HTMLElement | null;
  if (!hitElement) {
    return;
  }

  if (isViewportPointInsideCanvas(viewportPoint)) {
    startStrokeAtViewportPoint(viewportPoint);
    return;
  }

  const swatch = hitElement.closest(".color-swatch") as HTMLButtonElement | null;
  if (swatch) {
    event.preventDefault();
    swatch.click();
    return;
  }

  const customPicker = hitElement.closest("label.custom-color")?.querySelector("input[type='color']") as
    | HTMLInputElement
    | null;
  if (customPicker) {
    event.preventDefault();
    customPicker.click();
    return;
  }

  const undoBtn = hitElement.closest("#undoButton") as HTMLButtonElement | null;
  if (undoBtn) {
    event.preventDefault();
    undoBtn.click();
    return;
  }

  const redoBtn = hitElement.closest("#redoButton") as HTMLButtonElement | null;
  if (redoBtn) {
    event.preventDefault();
    redoBtn.click();
    return;
  }

  const clearBtn = hitElement.closest("#clearButton") as HTMLButtonElement | null;
  if (clearBtn) {
    event.preventDefault();
    clearBtn.click();
    return;
  }

  const deleteBtn = hitElement.closest(".saved-gallery__delete") as HTMLButtonElement | null;
  if (deleteBtn?.dataset.paintingId) {
    event.preventDefault();
    void deletePaintingById(deleteBtn.dataset.paintingId);
    return;
  }

  const galleryCard = hitElement.closest(".saved-gallery__card") as HTMLButtonElement | null;
  if (galleryCard?.dataset.paintingId) {
    event.preventDefault();
    void loadPaintingById(galleryCard.dataset.paintingId);
    return;
  }

  const lockButton = hitElement.closest("#lockToggle") as HTMLButtonElement | null;
  if (lockButton) {
    event.preventDefault();
    lockButton.click();
  }
}

function updateGalleryHoverFromPoint(point: Point | null) {
  if (!point) {
    setHoveredGalleryCard(null);
    return;
  }
  const target = document.elementFromPoint(point.x, point.y) as HTMLElement | null;
  const card = target?.closest(".saved-gallery__card") as HTMLElement | null;
  setHoveredGalleryCard(card);
}

function setHoveredGalleryCard(card: HTMLElement | null) {
  if (hoveredGalleryCard === card) {
    return;
  }
  hoveredGalleryCard?.classList.remove("is-hovered");
  hoveredGalleryCard = card;
  hoveredGalleryCard?.classList.add("is-hovered");
}

function setupHistoryControls() {
  undoButton?.addEventListener("click", undoCanvas);
  redoButton?.addEventListener("click", redoCanvas);
  clearButton?.addEventListener("click", clearCanvas);
  document.addEventListener("keydown", handleHistoryShortcuts);
  updateHistoryButtons();
}

function setupSpeedControl() {
  if (!speedSlider) {
    return;
  }
  const applyValue = (value: number) => {
    const clamped = Number.isFinite(value) ? value : 1;
    state.pointerSpeed = clamped;
    if (speedValue) {
      speedValue.value = `${clamped.toFixed(1)}×`;
      speedValue.textContent = `${clamped.toFixed(1)}×`;
    }
  };
  applyValue(parseFloat(speedSlider.value) || 1);
  speedSlider.addEventListener("input", (event) => {
    const nextValue = parseFloat((event.target as HTMLInputElement).value);
    applyValue(nextValue || 1);
  });
}

function captureSnapshot(): ImageData | null {
  if (!canvas.width || !canvas.height) {
    return null;
  }
  try {
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  } catch {
    return null;
  }
}

function resetHistoryFromCanvas() {
  const snapshot = captureSnapshot();
  if (!snapshot) {
    return;
  }
  history.undoStack = [snapshot];
  history.redoStack = [];
  updateHistoryButtons();
}

function pushHistorySnapshot() {
  const snapshot = captureSnapshot();
  if (!snapshot) {
    return;
  }
  history.undoStack.push(snapshot);
  if (history.undoStack.length > historyLimit) {
    history.undoStack.shift();
  }
  history.redoStack = [];
  updateHistoryButtons();
}

function undoCanvas() {
  if (history.undoStack.length <= 1) {
    return;
  }
  const current = history.undoStack.pop();
  if (current) {
    history.redoStack.push(current);
  }
  const previous = history.undoStack[history.undoStack.length - 1];
  if (previous) {
    ctx.putImageData(previous, 0, 0);
  }
  updateHistoryButtons();
}

function redoCanvas() {
  const snapshot = history.redoStack.pop();
  if (!snapshot) {
    return;
  }
  ctx.putImageData(snapshot, 0, 0);
  history.undoStack.push(snapshot);
  if (history.undoStack.length > historyLimit) {
    history.undoStack.shift();
  }
  updateHistoryButtons();
}

function updateHistoryButtons() {
  const undoDisabled = history.undoStack.length <= 1;
  const redoDisabled = history.redoStack.length === 0;
  if (undoButton) {
    undoButton.toggleAttribute("disabled", undoDisabled);
  }
  if (redoButton) {
    redoButton.toggleAttribute("disabled", redoDisabled);
  }
}

function clearCanvas() {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
  paintCanvasBackground();
  helperText?.classList.remove("is-hidden");
  pushHistorySnapshot();
  state.currentPaintingId = null;
  void autoSavePainting();
}

function handleHistoryShortcuts(event: KeyboardEvent) {
  const isModifierPressed = event.metaKey || event.ctrlKey;
  if (!isModifierPressed) {
    return;
  }
  const key = event.key.toLowerCase();
  if (key === "z") {
    event.preventDefault();
    if (event.shiftKey) {
      redoCanvas();
    } else {
      undoCanvas();
    }
  } else if (key === "y") {
    event.preventDefault();
    redoCanvas();
  }
}

function setupGallery() {
  savedPaintingsGrid?.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest(".saved-gallery__card") as HTMLButtonElement | null;
    if (card?.dataset.paintingId) {
      event.preventDefault();
      void loadPaintingById(card.dataset.paintingId);
    }
  });
  void refreshSavedGallery();
}

async function autoSavePainting() {
  if (state.drawing) {
    return;
  }
  const dataUrl = getCanvasDataUrl();
  if (!dataUrl) {
    return;
  }
  const record: SavedPainting = {
    id: state.currentPaintingId ?? crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    createdAt: Date.now(),
    dataUrl,
  };
  await putPainting(record);
  await trimSavedPaintings();
  state.currentPaintingId = record.id;
  await refreshSavedGallery();
}

function getCanvasDataUrl() {
  try {
    return canvas.toDataURL("image/webp", 0.9);
  } catch {
    return null;
  }
}

async function refreshSavedGallery() {
  if (!savedPaintingsGrid) {
    return;
  }
  const records = await listSavedPaintings();
  renderSavedGallery(records);
  await logStorageUsage("Gallery refresh", records.length);
}

function renderSavedGallery(records: SavedPainting[]) {
  if (!savedPaintingsGrid) {
    return;
  }
  savedPaintingsGrid.innerHTML = "";
  if (!records.length) {
    const emptyState = document.createElement("p");
    emptyState.className = "saved-gallery__empty";
    emptyState.textContent = "No paintings saved yet.";
    savedPaintingsGrid.appendChild(emptyState);
    return;
  }

  records.forEach((record) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "saved-gallery__card";
    button.dataset.paintingId = record.id;

    const img = document.createElement("img");
    img.src = record.dataUrl;
    img.alt = "Saved painting preview";

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "saved-gallery__delete";
    deleteButton.textContent = "×";
    deleteButton.dataset.paintingId = record.id;
    deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      void deletePaintingById(record.id);
    });

    const label = document.createElement("span");
    label.textContent = formatSavedLabel(record.createdAt);

    button.append(deleteButton, img, label);
    button.addEventListener("click", () => {
      void loadPaintingById(record.id);
    });
    savedPaintingsGrid.appendChild(button);
  });
}

function formatSavedLabel(timestamp: number) {
  const date = new Date(timestamp);
  const dayPart = date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  const timePart = date
    .toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
    .replace(/^0/, ""); // drop leading zero for early hours
  return `${dayPart}\n${timePart}`;
}

async function loadPaintingById(id: string) {
  const record = await getPainting(id);
  if (!record) {
    return;
  }
  await drawPaintingFromDataUrl(record.dataUrl);
  helperText?.classList.add("is-hidden");
  resetHistoryFromCanvas();
  state.currentPaintingId = id;
}

async function deletePaintingById(id: string) {
  if (state.currentPaintingId === id) {
    console.warn("[gallery] Refusing to delete the active painting.");
    return;
  }
  await deletePainting(id);
  await refreshSavedGallery();
  await logStorageUsage("After delete");
}

async function drawPaintingFromDataUrl(dataUrl: string) {
  return new Promise<void>((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
      paintCanvasBackground();
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve();
    };
    image.onerror = () => reject(new Error("Failed to load saved painting"));
    image.src = dataUrl;
  });
}

async function putPainting(record: SavedPainting) {
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    putPaintingLocal(record);
    return;
  }
  try {
    const db = await openPaintingsDb();
    const tx = db.transaction(STORAGE_STORE_NAME, "readwrite");
    tx.objectStore(STORAGE_STORE_NAME).put(record);
    await transactionComplete(tx);
  } catch (error) {
    console.warn("IndexedDB unavailable, falling back to localStorage.", error);
    useLocalStorageFallback = true;
    putPaintingLocal(record);
  }
}

async function trimSavedPaintings() {
  // No trimming when unlimited saves are allowed.
  if (!isFinite(MAX_SAVED_PAINTINGS)) {
    return;
  }
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    trimLocalPaintings();
    return;
  }
  try {
    const all = await listSavedPaintings();
    if (all.length <= MAX_SAVED_PAINTINGS) {
      return;
    }
    const excess = all.slice(MAX_SAVED_PAINTINGS);
    await Promise.all(excess.map((record) => deletePainting(record.id)));
  } catch (error) {
    console.warn("Failed to trim IndexedDB paintings, switching to localStorage.", error);
    useLocalStorageFallback = true;
    trimLocalPaintings();
  }
}

async function listSavedPaintings() {
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    return readLocalStoragePaintings().sort((a, b) => b.createdAt - a.createdAt);
  }
  try {
    const db = await openPaintingsDb();
    const tx = db.transaction(STORAGE_STORE_NAME, "readonly");
    const request = tx.objectStore(STORAGE_STORE_NAME).getAll();
    const records = (await requestAsPromise<SavedPainting[]>(request)) ?? [];
    await transactionComplete(tx);
    return records.sort((a, b) => b.createdAt - a.createdAt);
  } catch (error) {
    console.warn("IndexedDB read failed, switching to localStorage.", error);
    useLocalStorageFallback = true;
    return readLocalStoragePaintings().sort((a, b) => b.createdAt - a.createdAt);
  }
}

async function getPainting(id: string) {
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    return getPaintingFromLocal(id);
  }
  try {
    const db = await openPaintingsDb();
    const tx = db.transaction(STORAGE_STORE_NAME, "readonly");
    const request = tx.objectStore(STORAGE_STORE_NAME).get(id);
    const record = await requestAsPromise<SavedPainting | undefined>(request);
    await transactionComplete(tx);
    return record ?? null;
  } catch (error) {
    console.warn("IndexedDB read failed, switching to localStorage.", error);
    useLocalStorageFallback = true;
    return getPaintingFromLocal(id);
  }
}

async function deletePainting(id: string) {
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    deletePaintingFromLocal(id);
    return;
  }
  try {
    const db = await openPaintingsDb();
    const tx = db.transaction(STORAGE_STORE_NAME, "readwrite");
    tx.objectStore(STORAGE_STORE_NAME).delete(id);
    await transactionComplete(tx);
  } catch (error) {
    console.warn("IndexedDB delete failed, switching to localStorage.", error);
    useLocalStorageFallback = true;
    deletePaintingFromLocal(id);
  }
}

function openPaintingsDb() {
  if (useLocalStorageFallback || !supportsIndexedDB()) {
    return Promise.reject(new Error("IndexedDB is not available"));
  }
  if (paintDbPromise) {
    return paintDbPromise;
  }
  paintDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(STORAGE_DB_NAME, STORAGE_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORAGE_STORE_NAME)) {
        db.createObjectStore(STORAGE_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open paint storage"));
  });
  return paintDbPromise;
}

function requestAsPromise<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Storage request failed"));
  });
}

function transactionComplete(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Storage transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("Storage transaction aborted"));
  });
}

const inMemoryGallery: SavedPainting[] = [];

function supportsIndexedDB() {
  try {
    return typeof indexedDB !== "undefined";
  } catch {
    return false;
  }
}

function supportsLocalStorage() {
  try {
    return typeof localStorage !== "undefined";
  } catch {
    return false;
  }
}

function readLocalStoragePaintings(): SavedPainting[] {
  if (!supportsLocalStorage()) {
    return [...inMemoryGallery];
  }
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(isValidPainting);
  } catch {
    return [];
  }
}

function writeLocalStoragePaintings(records: SavedPainting[]) {
  if (supportsLocalStorage()) {
    try {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(records));
      return;
    } catch {
      // fall through to in-memory fallback
    }
  }
  inMemoryGallery.length = 0;
  inMemoryGallery.push(...records);
}

function isValidPainting(value: unknown): value is SavedPainting {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.dataUrl === "string" &&
    typeof candidate.createdAt === "number"
  );
}

function putPaintingLocal(record: SavedPainting) {
  const records = readLocalStoragePaintings().filter((item) => item.id !== record.id);
  records.unshift(record);
  if (records.length > MAX_SAVED_PAINTINGS) {
    records.length = MAX_SAVED_PAINTINGS;
  }
  writeLocalStoragePaintings(records);
}

function getPaintingFromLocal(id: string) {
  const records = readLocalStoragePaintings();
  return records.find((record) => record.id === id) ?? null;
}

function deletePaintingFromLocal(id: string) {
  const records = readLocalStoragePaintings().filter((record) => record.id !== id);
  writeLocalStoragePaintings(records);
}

function trimLocalPaintings() {
  if (!isFinite(MAX_SAVED_PAINTINGS)) {
    return;
  }
  const records = readLocalStoragePaintings();
  if (records.length > MAX_SAVED_PAINTINGS) {
    records.length = MAX_SAVED_PAINTINGS;
    writeLocalStoragePaintings(records);
  }
}

async function logStorageUsage(context: string, cachedCount?: number) {
  if (navigator.storage?.estimate) {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      if (quota && usage !== undefined) {
        const percent = ((usage / quota) * 100).toFixed(2);
        const usedMb = (usage / (1024 * 1024)).toFixed(2);
        const quotaMb = (quota / (1024 * 1024)).toFixed(2);
        console.log(`[storage] ${context}: ${usedMb} MB of ${quotaMb} MB (${percent}%) used.`);
        return;
      }
    } catch (error) {
      console.warn("[storage] Unable to read storage estimate.", error);
    }
  }

  const records = cachedCount ?? (await listSavedPaintings()).length;
  console.log(`[storage] ${context}: ${records} saved painting${records === 1 ? "" : "s"}.`);
}
