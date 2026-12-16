#!/usr/bin/env python3
"""Install the latest stable Telegram Drive release from GitHub."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.request import Request, urlopen
from zipfile import ZipFile


INSTALL = Path("/opt/telegram-drive-deploy")
RELEASES = INSTALL / "releases"
CURRENT = INSTALL / "current"
MANIFEST = {
    "VERSION",
    "app.py",
    "web/index.html",
    "web/app.js",
    "web/style.css",
}
PACKAGE = "telegram-drive-linux.zip"
MAX_BYTES = 16 * 1024 * 1024
TAG = re.compile(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")


def version(tag):
    parts = TAG.fullmatch(tag)
    if parts is None:
        raise ValueError(f"Expected a stable version tag, got {tag!r}")
    return tuple(map(int, parts.groups()))


def release_metadata(repo):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        raise ValueError("GITHUB_REPOSITORY must be owner/name")
    request = Request(
        f"https://api.github.com/repos/{repo}/releases/latest",
        headers={"Accept": "application/vnd.github+json", "User-Agent": "telegram-drive-updater"},
    )
    with urlopen(request, timeout=30) as response:
        return json.load(response)


def download(repo, release, target):
    assets = [asset for asset in release["assets"] if asset["name"] == PACKAGE]
    if len(assets) != 1:
        raise ValueError(f"Release must contain exactly one {PACKAGE}")
    asset = assets[0]
    digest = asset.get("digest")
    if not isinstance(digest, str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError("GitHub did not provide a SHA-256 digest for the asset")
    expected = f"https://github.com/{repo}/releases/download/{release['tag_name']}/{PACKAGE}"
    if asset["browser_download_url"].casefold() != expected.casefold():
        raise ValueError("Unexpected release asset URL")
    size = 0
    hashed = hashlib.sha256()
    with urlopen(expected, timeout=60) as response, target.open("wb") as file:
        while chunk := response.read(64 * 1024):
            size += len(chunk)
            if size > MAX_BYTES:
                raise ValueError("Release asset is too large")
            hashed.update(chunk)
            file.write(chunk)
    if f"sha256:{hashed.hexdigest()}" != digest:
        raise ValueError("Release archive failed SHA-256 verification")


def unpack(archive, directory, tag):
    with ZipFile(archive) as release:
        members = release.infolist()
        if len(members) != len(MANIFEST) or {item.filename for item in members} != MANIFEST:
            raise ValueError("Unexpected release archive contents")
        if sum(item.file_size for item in members) > MAX_BYTES:
            raise ValueError("Release archive expands beyond the size limit")
        for item in members:
            mode = (item.external_attr >> 16) & 0xFFFF
            if item.is_dir() or stat.S_IFMT(mode) not in (0, stat.S_IFREG):
                raise ValueError(f"Invalid archive entry {item.filename!r}")
            target = directory / item.filename
            target.parent.mkdir(parents=True, exist_ok=True)
            with release.open(item) as source, target.open("xb") as file:
                shutil.copyfileobj(source, file)
            target.chmod(0o644)
    if (directory / "VERSION").read_text().strip() != tag:
        raise ValueError("The version inside the archive does not match the release tag")


def activate(path):
    if path is None:
        CURRENT.unlink(missing_ok=True)
        return
    pending = INSTALL / ".active-link"
    pending.unlink(missing_ok=True)
    pending.symlink_to(path)
    pending.replace(CURRENT)


def restart():
    subprocess.run(["systemctl", "restart", "telegram-drive.service"], check=True, timeout=45)


def check_health(tag):
    for _ in range(25):
        try:
            with urlopen("http://127.0.0.1:8765/healthz", timeout=2) as response:
                if json.load(response).get("version") == tag:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError(f"New service did not report version {tag}")


def install(repo):
    release = release_metadata(repo)
    tag = release["tag_name"]
    candidate = version(tag)
    previous = CURRENT.resolve(strict=True) if CURRENT.is_symlink() else None
    if previous and previous.parent == RELEASES and candidate <= version(previous.name):
        print(f"Already running {previous.name}; latest release is {tag}", flush=True)
        return
    new = RELEASES / tag
    # Redownload inactive versions to replace any files left by a failed install.
    with tempfile.TemporaryDirectory(prefix=".staging-", dir=RELEASES) as name:
        staging = Path(name)
        archive = staging / PACKAGE
        download(repo, release, archive)
        payload = staging / "app"
        payload.mkdir(mode=0o755)
        unpack(archive, payload, tag)
        if new.exists():
            shutil.rmtree(new)
        payload.rename(new)
    try:
        activate(new)
        restart()
        check_health(tag)
    except Exception:
        activate(previous)
        if previous is not None:
            restart()
        else:
            subprocess.run(["systemctl", "stop", "telegram-drive.service"], check=True, timeout=45)
        raise
    print(f"Installed {tag}", flush=True)


def main():
    RELEASES.mkdir(parents=True, exist_ok=True)
    with (INSTALL / ".update-lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        install(os.environ["GITHUB_REPOSITORY"])


if __name__ == "__main__":
    main()
