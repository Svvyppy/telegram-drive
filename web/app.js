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
  maxUploadBytes: 0, page: "files", grid: false,
};
let navigation = 0;
let hostRequest = 0;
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
  const files = page === "files";
  element("files-view").hidden = !files;
  element("host-view").hidden = files;
  for (const [id, active] of [["files-tab", files], ["host-tab", !files]]) {
    const tab = element(id);
    tab.classList.toggle("selected", active);
    if (active) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  if (files) updateBack();
  else {
    telegram.BackButton.hide();
    loadHost();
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
  list.replaceChildren(...items.map(fileRow));
  if (!items.length) {
    list.append(node("li", "empty", filter ? "В этой папке ничего не найдено." : "Папка пока пуста."));
  }
  count.hidden = false;
  count.textContent = filter ? `Найдено: ${items.length} из ${state.items.length}` : `Объектов: ${items.length}`;
}

function fileRow(entry) {
  const kind = fileKind(entry);
  const item = node("li", "file-row");
  const open = button("", () => {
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
  if (!entry.directory || state.writable) {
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

async function showFolder(drive, parts, feedback = "") {
  const current = ++navigation;
  Object.assign(state, { drive, parts, items: [], writable: false });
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
    Object.assign(state, { items, writable: can_upload, maxUploadBytes: max_upload_bytes });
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
  Object.assign(state, { drive: null, parts: [], items: [], writable: false });
  element("file-heading").textContent = "Файлы";
  buildPath();
  element("file-toolbar").hidden = true;
  element("write-actions").hidden = true;
  count.hidden = true;
  list.classList.remove("grid");
  list.replaceChildren();
  fileStatus.textContent = "Подключаемся…";
  try {
    const { drives } = await api("drives");
    if (current !== navigation) return;
    state.drives = drives;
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
    actions.append(button("Переместить", () => showMovePicker(entry, location), "secondary"));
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

async function showMovePicker(entry, origin, destination = []) {
  const source = [...origin.parts, entry.name];
  const folderPath = node("p", "muted", [origin.drive, ...destination].join(" / "));
  const choices = node("div", "action-list");
  const message = node("p", "message", "Загружаем папки…");
  message.setAttribute("role", "status");
  const action = button("Переместить сюда", async () => {
    action.disabled = true;
    try {
      await api("move", { drive: origin.drive, parts: source, target: destination });
      if (current === modalRequest) modal.close();
      showFolder(origin.drive, origin.parts, "Объект перемещён.");
    } catch (error) {
      message.textContent = error.message;
      action.disabled = false;
    }
  }, "primary");
  action.disabled = true;
  const current = showDialog("Куда переместить", folderPath, choices, message, action);
  try {
    const { items } = await api("folder", { drive: origin.drive, parts: destination });
    if (current !== modalRequest || !modal.open) return;
    if (destination.length) {
      choices.append(button("↑ На уровень выше", () => showMovePicker(entry, origin, destination.slice(0, -1)), "secondary"));
    }
    const folders = items.filter((item) => item.directory && !samePath([...destination, item.name], source));
    for (const folder of folders) {
      choices.append(button(`▰  ${folder.name}`, () => showMovePicker(entry, origin, [...destination, folder.name]), "secondary"));
    }
    action.disabled = samePath(destination, origin.parts);
    message.textContent = action.disabled ? "Выбери другую папку." : "";
  } catch (error) {
    if (current === modalRequest) message.textContent = error.message;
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
