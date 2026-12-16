import ctypes
import errno
import hmac
import json
import mimetypes
import os
import re
import stat
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import parse_qsl

from flask import Flask, abort, jsonify, request, send_file
from itsdangerous import BadData, URLSafeTimedSerializer
from werkzeug.exceptions import HTTPException


UPLOAD_PREFIX = ".telegram-drive-upload-"
PREVIEW_TYPES = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp"}
MAX_PREVIEW_BYTES = 12 * 1024 * 1024


def rename_without_replacing(source_fd, old_name, target_fd, new_name):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    rename_noreplace = 1
    if rename(source_fd, os.fsencode(old_name), target_fd, os.fsencode(new_name), rename_noreplace):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))


def read_thermal():
    for path in (Path("/sys/class/thermal/thermal_zone0/temp"), Path("/sys/class/hwmon/hwmon0/temp1_input")):
        try:
            return round(int(path.read_text().strip()) / 1000, 1)
        except (OSError, ValueError):
            continue
    return None


def read_cpu_times():
    values = [int(value) for value in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
    return sum(values), sum(values[3:5])


def host_metrics():
    cpu = None
    ram = None
    uptime = None
    try:
        start, start_idle = read_cpu_times()
        time.sleep(0.12)
        end, end_idle = read_cpu_times()
        if end > start:
            cpu = round(100 * min(1, max(0, 1 - (end_idle - start_idle) / (end - start))), 1)
    except (OSError, ValueError, IndexError):
        pass
    try:
        memory = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            field, _, value = line.partition(":")
            if field in {"MemTotal", "MemAvailable"}:
                memory[field] = int(value.split()[0]) * 1024
        ram = {
            "total": memory["MemTotal"],
            "used": max(0, memory["MemTotal"] - memory["MemAvailable"]),
        }
    except (OSError, ValueError, IndexError, KeyError):
        pass
    try:
        uptime = int(float(Path("/proc/uptime").read_text().split()[0]))
    except (OSError, ValueError, IndexError):
        pass
    return {
        "host": os.uname().nodename,
        "cpu_percent": cpu,
        "temperature_c": read_thermal(),
        "memory": ram,
        "uptime_seconds": uptime,
    }


def create_app():
    app = Flask(__name__, static_folder="web", static_url_path="/assets")
    max_upload_mib = int(os.getenv("MAX_UPLOAD_MIB", "128"))
    if not 1 <= max_upload_mib <= 2048:
        raise ValueError("MAX_UPLOAD_MIB must be between 1 and 2048")
    max_upload_bytes = max_upload_mib * 1024 * 1024
    app.config["MAX_CONTENT_LENGTH"] = max_upload_bytes
    version_file = Path(__file__).with_name("VERSION")
    version = version_file.read_text().strip() if version_file.exists() else "dev"
    token = os.environ["TELEGRAM_BOT_TOKEN"].strip()
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
        raise ValueError("Set TELEGRAM_BOT_TOKEN in the service environment")
    telegram_key = hmac.digest(b"WebAppData", token.encode(), "sha256")
    download_key = hmac.digest(b"FamilyDriveDownload", token.encode(), "sha256")
    tickets = URLSafeTimedSerializer(download_key, salt="file-download-v1")
    allowed = {
        int(value.strip())
        for value in os.getenv("TELEGRAM_USER_IDS", "").split(",")
        if value.strip()
    }
    roots = json.loads(os.getenv("DRIVE_ROOTS", '{"Family":"/srv/storage/family"}'))
    if not isinstance(roots, dict) or not roots:
        raise ValueError("DRIVE_ROOTS must map drive names to absolute paths")
    roots = {name: Path(path) for name, path in roots.items()}
    if not all(name and path.is_absolute() for name, path in roots.items()):
        raise ValueError("DRIVE_ROOTS must map drive names to absolute paths")

    upload_drives = set(json.loads(os.getenv("UPLOAD_DRIVES", '["Family"]'))) & roots.keys()

    @app.after_request
    def headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self' https://telegram.org; "
            "style-src 'self'; img-src 'self' data: blob:; object-src 'none'; "
            "base-uri 'none'; form-action 'none'"
        )
        if request.path.startswith("/assets/") or request.path == "/":
            response.headers["Cache-Control"] = "no-cache"
        else:
            response.headers["Cache-Control"] = "private, no-store"
        return response

    @app.errorhandler(HTTPException)
    def http_error(error):
        messages = {
            400: "Неверный запрос.",
            401: "Открой приложение заново через меню бота в Telegram.",
            403: "Нет доступа.",
            404: "Файл или папка недоступны.",
            409: "Файл с таким именем уже есть. Переименуй файл и повтори.",
            410: "Срок ссылки истёк. Нажми «Скачать» ещё раз.",
            413: f"Файл превышает лимит {max_upload_mib} МиБ.",
            415: "Предпросмотр недоступен для этого файла.",
            422: "Не удалось выполнить операцию в выбранной папке.",
            501: "Файловая система не поддерживает перенос без перезаписи.",
            507: "На диске недостаточно места.",
        }
        return jsonify(error=messages.get(error.code, "Запрос не выполнен.")), error.code

    def telegram_user():
        raw = request.headers.get("Authorization", "").removeprefix("tma ")
        try:
            pairs = parse_qsl(raw, strict_parsing=True, max_num_fields=40)
            fields = dict(pairs)
            if len(fields) != len(pairs):
                abort(401)
            supplied = fields.pop("hash")
            if not re.fullmatch(r"[a-f0-9]{64}", supplied):
                abort(401)
            data = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
            expected = hmac.digest(telegram_key, data.encode(), "sha256").hex()
            if not hmac.compare_digest(supplied, expected):
                abort(401)
            if not -60 <= time.time() - int(fields["auth_date"]) <= 3600:
                abort(401)
            user_id = json.loads(fields["user"])["id"]
            if type(user_id) is not int or user_id < 1:
                abort(401)
        except (KeyError, ValueError, TypeError):
            abort(401)
        return user_id

    @app.before_request
    def authorize_api():
        if request.path.startswith("/api/"):
            user_id = telegram_user()
            if request.method == "POST" and not 0 < (request.content_length or 0) <= 16 * 1024:
                abort(400)
            if user_id not in allowed:
                return jsonify(error="Аккаунт пока не добавлен.", user_id=str(user_id)), 403

    def location(data):
        if not isinstance(data, dict):
            abort(400)
        drive = data.get("drive")
        parts = data.get("parts")
        if not isinstance(drive, str) or drive not in roots:
            abort(404)
        if not isinstance(parts, list) or len(parts) > 80:
            abort(400)
        if any(
            not isinstance(part, str)
            or part in ("", ".", "..")
            or part.startswith(UPLOAD_PREFIX)
            or "/" in part
            or re.search(r"[\x00\ud800-\udfff]", part)
            or len(part.encode("utf-8")) > 255
            for part in parts
        ):
            abort(400)
        return drive, parts

    @contextmanager
    def open_entry(drive, parts, *, directory):
        # Walk relative to open directory handles, so moving a directory or
        # replacing it with a symlink during a request cannot escape the root.
        common = os.O_RDONLY | os.O_NOFOLLOW
        directory_flags = common | os.O_DIRECTORY
        fd = os.open(roots[drive], directory_flags)
        try:
            for index, name in enumerate(parts):
                last = index == len(parts) - 1
                flags = common | os.O_NONBLOCK if last and not directory else directory_flags
                next_fd = os.open(name, flags, dir_fd=fd)
                os.close(fd)
                fd = next_fd
            yield fd
        finally:
            os.close(fd)

    def validate_new_name(name):
        if (
            not isinstance(name, str) or not name or len(name.encode("utf-8", "surrogatepass")) > 255
            or name.startswith(UPLOAD_PREFIX)
            or name.endswith((".", " "))
            or re.search(r'[<>:"/\\|?*\x00-\x1f\x7f\ud800-\udfff]', name)
        ):
            abort(400)
        return name

    def write_error(error):
        if error.errno == errno.EEXIST:
            abort(409)
        if error.errno in {errno.EACCES, errno.EPERM, errno.EROFS}:
            abort(403)
        if error.errno in {errno.ENOENT, errno.ENOTDIR, errno.ELOOP}:
            abort(404)
        if error.errno in {errno.ENOSPC, errno.EDQUOT}:
            abort(507)
        if error.errno in {errno.EINVAL, errno.EXDEV, errno.ENOTEMPTY}:
            abort(422)
        if error.errno in {errno.ENOSYS, errno.EOPNOTSUPP}:
            abort(501)
        raise error

    def file_version(info):
        return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]

    @app.get("/")
    def index():
        return app.send_static_file("index.html")

    @app.get("/healthz")
    def health():
        return jsonify(version=version)

    @app.get("/api/drives")
    def drives():
        return jsonify(drives=list(roots))

    @app.post("/api/folder")
    def folder():
        drive, parts = location(request.get_json())
        items = []
        try:
            with open_entry(drive, parts, directory=True) as fd, os.scandir(fd) as entries:
                for entry in entries:
                    if entry.name.startswith(UPLOAD_PREFIX):
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                        entry.name.encode("utf-8")
                    except (FileNotFoundError, UnicodeEncodeError):
                        continue
                    is_directory = stat.S_ISDIR(info.st_mode)
                    if is_directory or stat.S_ISREG(info.st_mode):
                        items.append({
                            "name": entry.name,
                            "directory": is_directory,
                            "size": None if is_directory else info.st_size,
                            "modified": info.st_mtime,
                            "preview": (
                                not is_directory
                                and info.st_size <= MAX_PREVIEW_BYTES
                                and mimetypes.guess_type(entry.name)[0] in PREVIEW_TYPES
                            ),
                        })
        except OSError:
            abort(404)
        items.sort(key=lambda item: (not item["directory"], item["name"].casefold()))
        return jsonify(items=items, can_upload=drive in upload_drives, max_upload_bytes=max_upload_bytes)

    @app.get("/api/status")
    def server_status():
        metrics = host_metrics()
        capacities = []
        for drive in roots:
            try:
                with open_entry(drive, [], directory=True) as fd:
                    space = os.fstatvfs(fd)
                capacities.append({
                    "name": drive,
                    "total": space.f_blocks * space.f_frsize,
                    "free": space.f_bavail * space.f_frsize,
                })
            except OSError:
                capacities.append({"name": drive, "total": None, "free": None})
        return jsonify(**metrics, version=version, drives=capacities)

    @app.post("/api/mkdir")
    def new_folder():
        data = request.get_json()
        drive, parts = location(data)
        if drive not in upload_drives:
            abort(403)
        name = validate_new_name(data.get("name"))
        try:
            with open_entry(drive, parts, directory=True) as fd:
                os.mkdir(name, 0o2770, dir_fd=fd)
                folder_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    os.fchmod(folder_fd, 0o2770)
                finally:
                    os.close(folder_fd)
        except OSError as error:
            write_error(error)
        return jsonify(name=name), 201

    @app.post("/api/move")
    def move():
        data = request.get_json()
        drive, source = location(data)
        if drive not in upload_drives:
            abort(403)
        _, target = location({"drive": drive, "parts": data.get("target")})
        if not source or target[:len(source)] == source:
            abort(422)
        name = source[-1] if "name" not in data else validate_new_name(data["name"])
        if source == [*target, name]:
            return jsonify(name=name)
        try:
            with (
                open_entry(drive, source[:-1], directory=True) as source_fd,
                open_entry(drive, target, directory=True) as target_fd,
            ):
                kind = os.stat(source[-1], dir_fd=source_fd, follow_symlinks=False).st_mode
                if not (stat.S_ISDIR(kind) or stat.S_ISREG(kind)):
                    abort(404)
                rename_without_replacing(source_fd, source[-1], target_fd, name)
        except OSError as error:
            write_error(error)
        return jsonify(name=name)

    @app.post("/api/preview")
    def preview():
        drive, parts = location(request.get_json())
        mime = mimetypes.guess_type(parts[-1])[0] if parts else None
        if mime not in PREVIEW_TYPES:
            abort(415)
        try:
            with open_entry(drive, parts, directory=False) as fd:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_PREVIEW_BYTES:
                    abort(415)
                # Read only up to the preview size limit even if the file grows.
                with os.fdopen(os.dup(fd), "rb") as file:
                    content = file.read(MAX_PREVIEW_BYTES + 1)
                if len(content) > MAX_PREVIEW_BYTES:
                    abort(415)
        except OSError:
            abort(404)
        return app.response_class(content, mimetype=mime)

    @app.put("/api/upload")
    def upload():
        try:
            parts = json.loads(request.args.get("parts", ""))
        except (ValueError, RecursionError):
            abort(400)
        drive, parts = location({"drive": request.args.get("drive"), "parts": parts})
        if drive not in upload_drives:
            abort(403)
        name = validate_new_name(request.args.get("name"))
        if request.content_length is not None and request.content_length > max_upload_bytes:
            abort(413)
        try:
            with open_entry(drive, parts, directory=True) as fd:
                temporary = UPLOAD_PREFIX + uuid.uuid4().hex
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                file_fd = os.open(temporary, flags, 0o600, dir_fd=fd)
                try:
                    with os.fdopen(file_fd, "wb") as file:
                        size = 0
                        while chunk := request.stream.read(64 * 1024):
                            size += len(chunk)
                            if size > max_upload_bytes:
                                abort(413)
                            file.write(chunk)
                        if request.content_length is not None and size != request.content_length:
                            abort(400)
                        file.flush()
                        os.fchmod(file.fileno(), 0o660)
                        os.fsync(file.fileno())
                    # Atomic publication without replacing an existing entry.
                    os.link(temporary, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                finally:
                    os.unlink(temporary, dir_fd=fd)
        except OSError as error:
            write_error(error)
        return jsonify(name=name, size=size), 201

    @app.post("/api/ticket")
    def ticket():
        drive, parts = location(request.get_json())
        if not parts:
            abort(404)
        try:
            with open_entry(drive, parts, directory=False) as fd:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    abort(404)
        except OSError:
            abort(404)
        signed = tickets.dumps({"drive": drive, "parts": parts, "version": file_version(info)})
        return jsonify(url=f"/download/{signed}")

    @app.get("/download/<signed>")
    def download(signed):
        try:
            data = tickets.loads(signed, max_age=300)
        except BadData:
            abort(410)
        drive, parts = location(data)
        try:
            with open_entry(drive, parts, directory=False) as fd:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or file_version(info) != data["version"]:
                    abort(404)
                file = os.fdopen(os.dup(fd), "rb")
        except OSError:
            abort(404)
        try:
            # Use a descriptor so the streamed file is the same one we checked.
            response = send_file(
                file,
                as_attachment=True,
                download_name=re.sub(r"[\x00-\x1f\x7f]", "_", parts[-1]),
                mimetype="application/octet-stream",
                conditional=False,
                etag=False,
            )
            response.content_length = info.st_size
            if info.st_size:
                response.make_conditional(request, accept_ranges=True, complete_length=info.st_size)
            response.headers["Access-Control-Allow-Origin"] = "https://web.telegram.org"
            return response
        except Exception:
            file.close()
            raise

    return app
