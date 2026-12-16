const telegram = window.Telegram?.WebApp;
const list = document.querySelector("#files");
const path = document.querySelector("#path");
const statusLine = document.querySelector("#status");
const uploadButton = document.querySelector("#upload");
const uploadFiles = document.querySelector("#upload-files");
const state = { drive: null, parts: [], maxUploadBytes: 0 };
let navigation = 0;
let driveCount = 0;

async function api(endpoint, data) {
  const response = await fetch(`/api/${endpoint}`, {
    method: data ? "POST" : "GET",
    headers: {
      Authorization: `tma ${telegram.initData}`,
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
    cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok) {
    const message = result.user_id
      ? `${result.error} Твой Telegram ID: ${result.user_id}`
      : result.error;
    throw new Error(message || "Запрос не выполнен.");
  }
  return result;
}

function button(label, handler) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", handler);
  return element;
}

function showPath(drive, parts) {
  path.replaceChildren();
  if (!drive) {
    telegram.BackButton.hide();
    return;
  }
  if (parts.length || driveCount > 1) telegram.BackButton.show();
  else telegram.BackButton.hide();
  if (driveCount > 1) path.append(button("Диски", showDrives));
  [drive, ...parts].forEach((label, index) => {
    if (path.childElementCount) {
      const separator = document.createElement("span");
      separator.textContent = "/";
      separator.setAttribute("aria-hidden", "true");
      path.append(separator);
    }
    path.append(button(label, () => showFolder(drive, parts.slice(0, index))));
  });
}

function row(name, icon, meta, handler) {
  const item = document.createElement("li");
  const action = button("", handler);
  const marker = document.createElement("span");
  marker.className = "icon";
  marker.setAttribute("aria-hidden", "true");
  marker.textContent = icon;
  const title = document.createElement("span");
  title.className = "name";
  title.textContent = name;
  const detail = document.createElement("span");
  detail.className = "detail";
  detail.textContent = meta;
  action.append(marker, title, detail);
  item.append(action);
  list.append(item);
}

function size(bytes) {
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit += 1;
  }
  return `${bytes.toLocaleString("ru", { maximumFractionDigits: 1 })} ${units[unit]}`;
}

async function download(drive, parts, entry) {
  const current = navigation;
  statusLine.textContent = "Готовим файл…";
  try {
    const result = await api("ticket", { drive, parts: [...parts, entry.name] });
    const url = new URL(result.url, window.location.origin).href;
    if (current !== navigation) return;
    statusLine.textContent = "";
    if (telegram.isVersionAtLeast("8.0") && typeof telegram.downloadFile === "function") {
      telegram.downloadFile({ url, file_name: entry.name }, (accepted) => {
        if (!accepted && current === navigation) {
          statusLine.replaceChildren("Скачивание не началось. ", button(
            "Открыть файл", () => telegram.openLink(url),
          ));
        }
      });
    } else {
      statusLine.replaceChildren(button("Открыть файл", () => telegram.openLink(url)));
    }
  } catch (error) {
    if (current === navigation) statusLine.textContent = error.message;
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
      if (event.lengthComputable) onProgress(Math.round(event.loaded / event.total * 100));
    };
    request.onload = () => {
      if (request.status === 201) resolve();
      else reject(new Error(request.response?.error || `Ошибка загрузки (HTTP ${request.status}).`));
    };
    request.onerror = () => reject(new Error("Соединение прервалось."));
    request.send(file);
  });
}

uploadButton.addEventListener("click", () => uploadFiles.click());
uploadFiles.addEventListener("change", async () => {
  const files = Array.from(uploadFiles.files);
  uploadFiles.value = "";
  if (!files.length || !state.drive) return;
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
        const indicator = percent === 100 ? "сохраняем…" : `${percent}%`;
        statusLine.textContent = `${file.name} — ${indicator}`;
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
});

async function showFolder(drive, parts, feedback = "") {
  const current = ++navigation;
  Object.assign(state, { drive, parts });
  showPath(drive, parts);
  uploadButton.hidden = true;
  list.replaceChildren();
  statusLine.textContent = "Загружаем папку…";
  try {
    const { items, can_upload, max_upload_bytes } = await api("folder", { drive, parts });
    if (current !== navigation) return;
    uploadButton.hidden = !can_upload;
    state.maxUploadBytes = max_upload_bytes;
    statusLine.textContent = feedback || (items.length ? "" : "Папка пуста.");
    for (const entry of items) {
      if (entry.directory) {
        row(entry.name, "▰", "Открыть ›", () => showFolder(drive, [...parts, entry.name]));
      } else {
        row(entry.name, "↓", size(entry.size), () => download(drive, parts, entry));
      }
    }
  } catch (error) {
    if (current === navigation) statusLine.textContent = error.message;
  }
}

async function showDrives() {
  const current = ++navigation;
  Object.assign(state, { drive: null, parts: [] });
  showPath(null, []);
  uploadButton.hidden = true;
  list.replaceChildren();
  statusLine.textContent = "Подключаемся…";
  try {
    const { drives } = await api("drives");
    if (current !== navigation) return;
    driveCount = drives.length;
    if (drives.length === 1) {
      return showFolder(drives[0], []);
    }
    statusLine.textContent = "";
    for (const drive of drives) row(drive, "▰", "Открыть ›", () => showFolder(drive, []));
  } catch (error) {
    if (current === navigation) statusLine.textContent = error.message;
  }
}

if (telegram?.initData) {
  telegram.ready();
  telegram.BackButton.onClick(() => {
    if (state.parts.length) showFolder(state.drive, state.parts.slice(0, -1));
    else showDrives();
  });
  showDrives();
} else {
  telegram?.ready();
  statusLine.textContent = "Открой «Семейный диск» через кнопку в чате с ботом.";
}
