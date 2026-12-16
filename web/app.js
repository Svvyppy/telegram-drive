const telegram = window.Telegram?.WebApp;
const element = (id) => document.getElementById(id);
const list = element("files");
const path = element("path");
const fileStatus = element("file-status");
const uploadButton = element("upload");
const uploadFiles = element("upload-files");
const search = element("search");
const count = element("file-count");
const modal = element("dialog");
const modalContent = element("dialog-content");
const state = {
  drive: null, drives: [], parts: [], items: [], writable: false,
  maxUploadBytes: 0, page: "files", grid: false, filesDirty: false,
  selecting: false, selected: new Set(), visible: [],
};
let navigation = 0;
let hostRequest = 0;
let trashRequest = 0;
const batchLimit = 50;
let modalRequest = 0;
let previewUrl;
const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const dateFormat = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", year: "numeric" });

try {
  state.grid = localStorage.getItem("family-drive-layout") === "grid";
} catch {
  // Telegram may disable storage in embedded sessions.
}

async function api(endpoint, data, { blob = false } = {}) {
  const response = await fetch(`/api/${endpoint}`, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: `tma ${telegram.initData}`,
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
    cache: "no-store",
  });
  if (blob && response.ok) return response.blob();
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = result.user_id
      ? `${result.error} Твой Telegram ID: ${result.user_id}`
      : result.error;
    throw new Error(message || `Запрос не выполнен (HTTP ${response.status}).`);
  }
  return result;
}

function node(tag, className = "", text = "") {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = text;
  return item;
}

function button(label, handler, className = "") {
  const item = node("button", className, label);
  item.type = "button";
  item.addEventListener("click", handler);
  return item;
}

function size(bytes) {
  if (bytes == null) return "—";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${bytes.toLocaleString("ru", { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

function duration(seconds) {
  if (seconds == null) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return [days && `${days} д`, hours && `${hours} ч`, `${mins} мин`].filter(Boolean).join(" ");
}

function changePage(page) {
  state.page = page;
  for (const section of ["files", "trash", "host"]) {
    const active = page === section;
    element(`${section}-view`).hidden = !active;
    const tab = element(`${section}-tab`);
    tab.classList.toggle("selected", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (page === "files") {
    if (state.filesDirty && state.drive) showFolder(state.drive, state.parts);
    else updateBack();
  } else {
    telegram.BackButton.hide();
    if (page === "trash") loadTrash();
    else loadHost();
  }
}

function updateBack() {
  if (state.page === "files" && state.drive && (state.parts.length || state.drives.length > 1)) {
    telegram.BackButton.show();
  } else {
    telegram.BackButton.hide();
  }
}

function buildPath() {
  path.replaceChildren();
  if (state.drive && (state.parts.length || state.drives.length > 1)) {
    if (state.drives.length > 1) path.append(button("Диски", showDrives));
    [state.drive, ...state.parts].forEach((label, index) => {
      if (path.childElementCount) path.append(node("span", "divider", "/"));
      if (index === state.parts.length) {
        const current = node("span", "crumb-current", label);
        current.setAttribute("aria-current", "location");
        path.append(current);
      } else {
        path.append(button(label, () => showFolder(state.drive, state.parts.slice(0, index))));
      }
    });
  }
  const storageLinks = element("storage-links");
  storageLinks.hidden = state.drives.length < 2;
  storageLinks.replaceChildren(...state.drives.map((drive) => {
    const item = button(drive, () => { changePage("files"); showFolder(drive, []); });
    item.classList.toggle("selected", drive === state.drive);
    return item;
  }));
  updateBack();
}

function fileKind(entry) {
  if (entry.directory) return { label: "Папка", glyph: "▰", style: "folder" };
  const extension = entry.name.includes(".") ? entry.name.split(".").at(-1).toLowerCase() : "";
  if (entry.preview || /^(jpe?g|png|heic|gif|webp|avif|bmp)$/.test(extension)) {
    return { label: "Фото", glyph: "▧", style: "photo" };
  }
  if (/^(mp4|mov|mkv|avi|webm)$/.test(extension)) {
    return { label: "Видео", glyph: "▶", style: "video" };
  }
  if (/^(zip|gz|tar|7z|rar)$/.test(extension)) {
    return { label: "Архив", glyph: "▥", style: "archive" };
  }
  return { label: extension ? extension.slice(0, 6).toUpperCase() : "Файл", glyph: "▤", style: "document" };
}

function renderFiles() {
  const filter = search.value.trim().toLocaleLowerCase("ru");
  const sort = element("sort").value;
  const items = state.items.filter((entry) => entry.name.toLocaleLowerCase("ru").includes(filter));
  items.sort((a, b) => {
    const folderOrder = Number(b.directory) - Number(a.directory);
    if (folderOrder) return folderOrder;
    if (sort === "newer" && a.modified !== b.modified) return b.modified - a.modified;
    if (sort === "older" && a.modified !== b.modified) return a.modified - b.modified;
    if (sort === "size" && a.size !== b.size) return (b.size || 0) - (a.size || 0);
    return collator.compare(a.name, b.name);
  });
  list.classList.toggle("grid", state.grid);
  element("list-view").setAttribute("aria-pressed", String(!state.grid));
  element("grid-view").setAttribute("aria-pressed", String(state.grid));
  state.visible = items;
  list.replaceChildren(...items.map(fileRow));
  renderSelection();
  if (!items.length) {
    list.append(node("li", "empty", filter ? "В этой папке ничего не найдено." : "Папка пока пуста."));
  }
  count.hidden = false;
  count.textContent = filter ? `Найдено: ${items.length} из ${state.items.length}` : `Объектов: ${items.length}`;
}

function renderSelection() {
  const active = state.writable && state.selecting;
  const total = state.selected.size;
  element("selection-bar").hidden = !active;
  element("select-files").hidden = !state.writable;
  element("select-files").setAttribute("aria-pressed", String(active));
  element("select-files").textContent = active ? "Отмена" : "Выбрать";
  element("selection-count").textContent = `Выбрано: ${total}`;
  element("select-visible").disabled = total >= batchLimit ||
    state.visible.every((entry) => state.selected.has(entry.name));
  element("move-selected").disabled = !total;
  element("trash-selected").disabled = !total;
}

function setSelection(active) {
  state.selecting = active;
  if (!active) state.selected.clear();
  renderFiles();
}

function selectVisible() {
  for (const entry of state.visible) {
    if (state.selected.size >= batchLimit) break;
    state.selected.add(entry.name);
  }
  if (state.visible.some((entry) => !state.selected.has(entry.name))) {
    fileStatus.textContent = `За один раз можно выбрать до ${batchLimit} объектов.`;
  }
  renderFiles();
}

function fileRow(entry) {
  const kind = fileKind(entry);
  const item = node("li", "file-row");
  const marker = node("span", "selection-marker");
  marker.setAttribute("aria-hidden", "true");
  function paintSelection() {
    const selected = state.selected.has(entry.name);
    item.classList.toggle("is-selected", selected);
    marker.textContent = selected ? "✓" : "";
    open.setAttribute("aria-pressed", String(selected));
    open.setAttribute("aria-label", `Выбор: ${entry.name}`);
  }
  const open = button("", () => {
    if (state.selecting) {
      if (state.selected.has(entry.name)) state.selected.delete(entry.name);
      else if (state.selected.size < batchLimit) state.selected.add(entry.name);
      else fileStatus.textContent = `За один раз можно выбрать до ${batchLimit} объектов.`;
      paintSelection();
      renderSelection();
      return;
    }
    if (entry.directory) showFolder(state.drive, [...state.parts, entry.name]);
    else if (entry.preview) showPreview(entry);
    else showActions(entry);
  }, "file-main");
  const icon = node("span", `file-icon ${kind.style}`, kind.glyph);
  icon.setAttribute("aria-hidden", "true");
  const title = node("span", "file-title", entry.name);
  const details = [kind.label];
  if (!entry.directory) details.push(size(entry.size));
  if (Number.isFinite(entry.modified)) details.push(dateFormat.format(entry.modified * 1000));
  const subtitle = node("span", "file-subtitle", details.join(" · "));
  const metadata = node("span", "file-text");
  metadata.append(title, subtitle);
  open.append(icon, metadata);
  item.append(open);
  if (state.selecting) {
    open.append(marker);
    paintSelection();
  } else if (!entry.directory || state.writable) {
    const more = button("⋯", () => showActions(entry), "icon-button more");
    more.setAttribute("aria-label", `Действия: ${entry.name}`);
    item.append(more);
  }
  return item;
}

function setLayout(grid) {
  state.grid = grid;
  try {
    localStorage.setItem("family-drive-layout", grid ? "grid" : "list");
  } catch {
    // The chosen layout still applies for this session.
  }
  renderFiles();
}

async function showFolder(drive, parts, feedback = "", remaining = []) {
  const current = ++navigation;
  state.filesDirty = false;
  Object.assign(state, { drive, parts, items: [], writable: false, selecting: false, selected: new Set() });
  renderSelection();
  search.value = "";
  element("file-heading").textContent = parts.at(-1) || drive;
  buildPath();
  element("file-toolbar").hidden = true;
  element("write-actions").hidden = true;
  list.replaceChildren();
  count.hidden = true;
  fileStatus.textContent = "Загружаем папку…";
  try {
    const { items, can_upload, max_upload_bytes } = await api("folder", { drive, parts });
    if (current !== navigation) return;
    const selected = new Set(remaining.filter((name) => items.some((entry) => entry.name === name)));
    Object.assign(state, { items, writable: can_upload, maxUploadBytes: max_upload_bytes, selected, selecting: selected.size > 0 });
    element("write-actions").hidden = !can_upload;
    element("file-toolbar").hidden = false;
    fileStatus.textContent = feedback;
    renderFiles();
  } catch (error) {
    if (current === navigation) fileStatus.textContent = error.message;
  }
}

async function showDrives() {
  const current = ++navigation;
  Object.assign(state, { drive: null, parts: [], items: [], writable: false, selecting: false, selected: new Set() });
  renderSelection();
  element("file-heading").textContent = "Файлы";
  buildPath();
  element("file-toolbar").hidden = true;
  element("write-actions").hidden = true;
  count.hidden = true;
  list.classList.remove("grid");
  list.replaceChildren();
  fileStatus.textContent = "Подключаемся…";
  try {
    const { drives, trash_drives } = await api("drives");
    if (current !== navigation) return;
    state.drives = drives;
    element("trash-tab").hidden = !trash_drives?.length;
    if (drives.length === 1) return showFolder(drives[0], []);
    buildPath();
    fileStatus.textContent = "";
    for (const drive of drives) {
      const row = node("li", "file-row");
      row.append(button(drive, () => showFolder(drive, []), "destination"));
      list.append(row);
    }
  } catch (error) {
    if (current === navigation) fileStatus.textContent = error.message;
  }
}

function clearPreview() {
  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = undefined;
  }
}

function showDialog(title, ...children) {
  clearPreview();
  element("dialog-title").textContent = title;
  modalContent.replaceChildren(...children);
  if (!modal.open) modal.showModal();
  return ++modalRequest;
}

function context() {
  return { drive: state.drive, parts: [...state.parts] };
}

function showActions(entry) {
  const location = context();
  const actions = node("div", "action-list");
  if (entry.directory) {
    actions.append(button("Открыть папку", () => {
      modal.close();
      showFolder(location.drive, [...location.parts, entry.name]);
    }, "secondary"));
  } else {
    if (entry.preview) actions.append(button("Предпросмотр", () => showPreview(entry), "secondary"));
    actions.append(button("Скачать", () => {
      modal.close();
      download(location.drive, location.parts, entry);
    }, "primary"));
  }
  if (state.writable) {
    actions.append(button("Переименовать", () => showNameForm(entry), "secondary"));
    actions.append(button("Переместить", () => moveSelection([entry.name], location), "secondary"));
    actions.append(button("В корзину", () => confirmTrash([entry.name], location), "danger"));
  }
  showDialog(entry.name, actions);
}

function showNameForm(entry = null) {
  const location = context();
  const form = node("form", "name-form");
  const label = node("label", "", entry ? "Новое имя" : "Название папки");
  const input = node("input", "field");
  input.type = "text";
  input.required = true;
  input.maxLength = 255;
  input.autocomplete = "off";
  input.value = entry?.name || "";
  label.append(input);
  const action = node("button", "primary", entry ? "Сохранить имя" : "Создать папку");
  action.type = "submit";
  const message = node("p", "message");
  message.setAttribute("role", "status");
  form.append(label, action, message);
  const current = showDialog(entry ? "Переименовать" : "Новая папка", form);
  input.focus();
  if (entry) input.select();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    action.disabled = true;
    message.textContent = "";
    const name = input.value.trim();
    const destination = entry ? {
      drive: location.drive, parts: [...location.parts, entry.name], target: location.parts, name,
    } : { ...location, name };
    try {
      await api(entry ? "move" : "mkdir", destination);
      if (current === modalRequest) modal.close();
      showFolder(location.drive, location.parts, entry ? "Имя сохранено." : "Папка создана.");
    } catch (error) {
      message.textContent = error.message;
    } finally {
      action.disabled = false;
    }
  });
}

async function chooseFolder(options, destination = []) {
  const folderPath = node("p", "muted", [options.drive, ...destination].join(" / "));
  const choices = node("div", "action-list");
  const message = node("p", "message", "Загружаем папки…");
  message.setAttribute("role", "status");
  const action = button(options.action, async () => {
    action.disabled = true;
    try {
      await options.submit(destination, current);
    } catch (error) {
      message.textContent = error.message;
      action.disabled = false;
    }
  }, "primary");
  action.disabled = true;
  const current = showDialog("Выбрать папку", folderPath, choices, message, action);
  try {
    const { items } = await api("folder", { drive: options.drive, parts: destination });
    if (current !== modalRequest || !modal.open) return;
    if (destination.length) {
      choices.append(button("↑ На уровень выше", () => chooseFolder(options, destination.slice(0, -1)), "secondary"));
    }
    const folders = items.filter((item) => item.directory && !options.isBlocked([...destination, item.name]));
    for (const folder of folders) {
      choices.append(button(`▰  ${folder.name}`, () => chooseFolder(options, [...destination, folder.name]), "secondary"));
    }
    action.disabled = options.disabled(destination);
    message.textContent = action.disabled ? "Выбери другую папку." : "";
  } catch (error) {
    if (current === modalRequest) message.textContent = error.message;
  }
}

function moveSelection(names, origin) {
  return chooseFolder({
    drive: origin.drive,
    action: "Переместить сюда",
    disabled: (destination) => samePath(origin.parts, destination),
    isBlocked: (parts) => names.some((name) => samePath(parts, [...origin.parts, name])),
    submit: (target, current) => runBatch("move", names, origin, current, target),
  });
}

function confirmTrash(names, origin) {
  const message = node("p", "message", names.length === 1
    ? `«${names[0]}» можно будет восстановить из корзины.`
    : `Выбрано объектов: ${names.length}. Их можно будет восстановить из корзины.`);
  const errorLine = node("p", "message");
  errorLine.setAttribute("role", "status");
  const action = button("Перенести в корзину", async () => {
    action.disabled = true;
    try {
      await runBatch("trash", names, origin, current);
    } catch (error) {
      errorLine.textContent = error.message;
      action.disabled = false;
    }
  }, "danger");
  const current = showDialog("Перенести в корзину?", message, errorLine, action);
}

async function runBatch(operation, names, origin, current, target) {
  const { results } = await api("batch", { ...origin, names, operation, target });
  const errors = results.filter((result) => !result.ok);
  const completed = results.length - errors.length;
  const label = operation === "trash" ? "В корзине" : "Перемещено";
  const feedback = [`${label}: ${completed} из ${results.length}.`, ...errors.map((result) => `${result.name} — ${result.error}`)];
  if (current === modalRequest) modal.close();
  await showFolder(origin.drive, origin.parts, feedback.join("\n"), errors.map((result) => result.name));
}

function showRestore(entry) {
  const name = entry.parts.at(-1);
  const previous = node("p", "muted", [entry.drive, ...entry.parts.slice(0, -1)].join(" / "));
  const message = node("p", "message");
  message.setAttribute("role", "status");
  const action = button("Восстановить в исходную папку", async () => {
    action.disabled = true;
    try {
      await restoreEntry(entry, current);
    } catch (error) {
      message.textContent = `${error.message} Можно выбрать другую папку.`;
      action.disabled = false;
    }
  }, "primary");
  const alternative = button("Выбрать другую папку", () => chooseFolder({
    drive: entry.drive,
    action: "Восстановить сюда",
    disabled: () => false,
    isBlocked: () => false,
    submit: (target, current) => restoreEntry(entry, current, target),
  }), "secondary");
  const actions = node("div", "action-list");
  actions.append(action, alternative);
  const current = showDialog(name, previous, actions, message);
}

async function restoreEntry(entry, current, target) {
  await api("restore", { drive: entry.drive, id: entry.id, target });
  state.filesDirty = true;
  if (current === modalRequest) modal.close();
  await loadTrash("Объект восстановлен.");
}

async function loadTrash(feedback = "") {
  const current = ++trashRequest;
  const status = element("trash-status");
  const entries = element("trash-list");
  element("refresh-trash").disabled = true;
  status.textContent = "Загружаем корзину…";
  entries.replaceChildren();
  try {
    const { items, unavailable } = await api("trash");
    if (current !== trashRequest) return;
    for (const entry of items) {
      const row = node("li", "file-row");
      const action = button("", () => showRestore(entry), "file-main");
      const name = entry.parts.at(-1);
      const kind = fileKind({ ...entry, name });
      const icon = node("span", `file-icon ${kind.style}`, kind.glyph);
      icon.setAttribute("aria-hidden", "true");
      const text = node("span", "file-text");
      text.append(node("span", "file-title", name), node("span", "file-subtitle",
        [entry.drive, ...entry.parts.slice(0, -1)].join(" / ") + ` · ${dateFormat.format(entry.deleted * 1000)}`));
      action.setAttribute("aria-label", `Восстановить: ${name}`);
      action.append(icon, text);
      row.append(action);
      entries.append(row);
    }
    if (!items.length && !unavailable.length) entries.append(node("li", "empty", "Корзина пуста."));
    status.textContent = [feedback, unavailable.length ? `Недоступны: ${unavailable.join(", ")}` : ""]
      .filter(Boolean).join(" ");
  } catch (error) {
    if (current === trashRequest) status.textContent = error.message;
  } finally {
    if (current === trashRequest) element("refresh-trash").disabled = false;
  }
}

function samePath(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function showPreview(entry) {
  const { drive, parts } = context();
  const message = node("p", "message", "Загружаем изображение…");
  const downloadButton = button("Скачать", () => {
    modal.close();
    download(drive, parts, entry);
  }, "primary");
  const current = showDialog(entry.name, message, downloadButton);
  try {
    const data = await api("preview", { drive, parts: [...parts, entry.name] }, { blob: true });
    if (current !== modalRequest || !modal.open) return;
    previewUrl = URL.createObjectURL(data);
    const image = node("img", "preview");
    image.alt = entry.name;
    image.src = previewUrl;
    message.replaceWith(image);
  } catch (error) {
    if (current === modalRequest) message.textContent = error.message;
  }
}

async function download(drive, parts, entry) {
  const current = navigation;
  fileStatus.textContent = "Готовим файл…";
  try {
    const result = await api("ticket", { drive, parts: [...parts, entry.name] });
    const url = new URL(result.url, window.location.origin).href;
    if (current !== navigation) return;
    fileStatus.textContent = "";
    const browser = () => fileStatus.replaceChildren(button("Открыть файл", () => telegram.openLink(url), "secondary"));
    if (telegram.isVersionAtLeast("8.0") && typeof telegram.downloadFile === "function") {
      telegram.downloadFile({ url, file_name: entry.name }, (accepted) => {
        if (!accepted && current === navigation) browser();
      });
    } else {
      browser();
    }
  } catch (error) {
    if (current === navigation) fileStatus.textContent = error.message;
  }
}

function sendFile(drive, parts, file, onProgress) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ drive, parts: JSON.stringify(parts), name: file.name });
    const request = new XMLHttpRequest();
    request.open("PUT", `/api/upload?${params}`);
    request.setRequestHeader("Authorization", `tma ${telegram.initData}`);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.responseType = "json";
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(100 * event.loaded / event.total);
    };
    request.onload = () => {
      if (request.status === 201) resolve();
      else reject(new Error(request.response?.error || `Ошибка загрузки (HTTP ${request.status}).`));
    };
    request.onerror = () => reject(new Error("Соединение прервалось."));
    request.send(file);
  });
}

async function uploadSelected() {
  const files = Array.from(uploadFiles.files);
  uploadFiles.value = "";
  if (!files.length || !state.writable) return;
  const { drive, parts, maxUploadBytes } = state;
  const current = navigation;
  uploadButton.disabled = true;
  const failures = [];
  let uploaded = 0;
  for (const file of files) {
    if (file.size > maxUploadBytes) {
      failures.push(`${file.name} — больше ${size(maxUploadBytes)}.`);
      continue;
    }
    const progress = (percent) => {
      if (current === navigation) {
        fileStatus.textContent = `${file.name} — ${percent >= 100 ? "сохраняем…" : `${Math.round(percent)}%`}`;
      }
    };
    try {
      progress(0);
      await sendFile(drive, parts, file, progress);
      uploaded += 1;
    } catch (error) {
      failures.push(`${file.name}: ${error.message}`);
    }
  }
  uploadButton.disabled = false;
  const feedback = [`Загружено: ${uploaded} из ${files.length}.`, ...failures].join("\n");
  if (current === navigation) await showFolder(drive, parts, feedback);
}

function metric(title, value, subtitle = "", percent = null) {
  const card = node("article", "metric");
  card.append(node("h3", "", title), node("p", "metric-value", value));
  if (subtitle) card.append(node("p", "muted", subtitle));
  if (percent != null) {
    const bar = node("meter", "meter");
    bar.min = 0;
    bar.max = 100;
    bar.value = percent;
    bar.setAttribute("aria-label", title);
    card.append(bar);
  }
  return card;
}

async function loadHost() {
  const current = ++hostRequest;
  const status = element("host-status");
  status.textContent = "Читаем показатели…";
  element("refresh-host").disabled = true;
  try {
    const host = await api("status");
    if (current !== hostRequest) return;
    element("host-name").textContent = `${host.host} · ${host.version}`;
    const cpu = host.cpu_percent;
    const memory = host.memory;
    element("host-metrics").replaceChildren(
      metric("Процессор", cpu == null ? "—" : `${cpu} %`, "Загрузка CPU", cpu),
      metric("Температура", host.temperature_c == null ? "—" : `${host.temperature_c} °C`, "Датчик Pi"),
      metric("Память", size(memory?.used), memory ? `из ${size(memory.total)}` : "",
        memory?.total ? 100 * memory.used / memory.total : null),
      metric("Время работы", duration(host.uptime_seconds), "С момента запуска"),
    );
    element("disk-section").hidden = !host.drives.length;
    element("host-disks").replaceChildren(...host.drives.map((drive) => metric(
      drive.name,
      drive.free == null ? "Недоступно" : `${size(drive.free)} свободно`,
      drive.total == null ? "" : `Объём ${size(drive.total)}`,
      drive.total ? 100 * (1 - drive.free / drive.total) : null,
    )));
    status.textContent = "";
  } catch (error) {
    if (current === hostRequest) status.textContent = error.message;
  } finally {
    if (current === hostRequest) element("refresh-host").disabled = false;
  }
}

if (telegram?.initData) {
  telegram.ready();
  telegram.BackButton.onClick(() => {
    if (modal.open) modal.close();
    else if (state.parts.length) showFolder(state.drive, state.parts.slice(0, -1));
    else showDrives();
  });
  element("files-tab").addEventListener("click", () => changePage("files"));
  element("host-tab").addEventListener("click", () => changePage("host"));
  element("trash-tab").addEventListener("click", () => changePage("trash"));
  element("refresh-trash").addEventListener("click", () => loadTrash());
  element("select-files").addEventListener("click", () => setSelection(!state.selecting));
  element("select-visible").addEventListener("click", selectVisible);
  element("move-selected").addEventListener("click", () => moveSelection([...state.selected], context()));
  element("trash-selected").addEventListener("click", () => confirmTrash([...state.selected], context()));
  element("refresh-host").addEventListener("click", loadHost);
  element("new-folder").addEventListener("click", () => showNameForm());
  element("list-view").addEventListener("click", () => setLayout(false));
  element("grid-view").addEventListener("click", () => setLayout(true));
  search.addEventListener("input", renderFiles);
  element("sort").addEventListener("change", renderFiles);
  uploadButton.addEventListener("click", () => uploadFiles.click());
  uploadFiles.addEventListener("change", uploadSelected);
  modal.addEventListener("close", clearPreview);
  showDrives();
} else {
  telegram?.ready();
  element("host-tab").disabled = true;
  fileStatus.textContent = "Открой «Семейный диск» через кнопку в чате с ботом.";
}
