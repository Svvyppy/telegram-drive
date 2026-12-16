import hmac
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

from app import UPLOAD_PREFIX, create_app


TOKEN = "12345:test_token"


def auth(user=7):
    fields = {"user": json.dumps({"id": user}), "auth_date": str(int(time.time()))}
    signed = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    key = hmac.digest(b"WebAppData", TOKEN.encode(), "sha256")
    fields["hash"] = hmac.digest(key, signed.encode(), "sha256").hex()
    return {"Authorization": f"tma {urlencode(fields)}"}


class AppTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name)
        self.family = base / "Family"
        self.archive = base / "Archive"
        self.family.mkdir()
        self.archive.mkdir()
        with patch.dict(os.environ, {
            "TELEGRAM_BOT_TOKEN": TOKEN,
            "TELEGRAM_USER_IDS": "7",
            "DRIVE_ROOTS": json.dumps({"Family": str(self.family), "Archive": str(self.archive)}),
            "UPLOAD_DRIVES": '["Family"]',
            "MAX_UPLOAD_MIB": "1",
        }):
            self.client = create_app().test_client()

    def upload(self, name="фото.jpg", data=b"image", drive="Family", parts=(), headers=None):
        return self.client.put(
            "/api/upload",
            query_string={"drive": drive, "parts": json.dumps(parts), "name": name},
            data=data,
            headers=auth() if headers is None else headers,
            content_type="application/octet-stream",
        )

    def test_upload_and_download_in_existing_folder(self):
        folder = self.family / "Фото"
        folder.mkdir()
        self.assertEqual(self.upload(parts=["Фото"]).status_code, 201)
        stored = folder / "фото.jpg"
        self.assertEqual(stored.read_bytes(), b"image")
        self.assertEqual(stored.stat().st_mode & 0o777, 0o660)
        location = {"drive": "Family", "parts": ["Фото"]}
        listing = self.client.post("/api/folder", json=location, headers=auth())
        self.assertTrue(listing.json["can_upload"])
        self.assertEqual(listing.json["items"][0]["name"], "фото.jpg")
        location["parts"].append("фото.jpg")
        ticket = self.client.post("/api/ticket", json=location, headers=auth()).json["url"]
        with self.client.get(ticket, headers={"Range": "bytes=1-2"}) as response:
            self.assertEqual((response.status_code, response.data), (206, b"ma"))

    def test_no_overwrite_for_regular_file_or_symlink(self):
        stored = self.family / "фото.jpg"
        stored.write_bytes(b"first")
        self.assertEqual(self.upload().status_code, 409)
        self.assertEqual(stored.read_bytes(), b"first")
        (self.family / "link").symlink_to(stored)
        self.assertEqual(self.upload(name="link").status_code, 409)
        self.assertEqual(stored.read_bytes(), b"first")
        self.assertFalse(any(path.name.startswith(UPLOAD_PREFIX) for path in self.family.iterdir()))

    def test_invalid_uploads_are_rejected(self):
        (self.family / "other").symlink_to(self.archive, target_is_directory=True)
        self.assertEqual(self.upload(headers={}).status_code, 401)
        self.assertEqual(self.upload(headers=auth(8)).status_code, 403)
        self.assertEqual(self.upload(drive="Archive").status_code, 403)
        self.assertEqual(self.upload(parts=[".."]).status_code, 400)
        self.assertEqual(self.upload(parts=["other"]).status_code, 404)
        self.assertEqual(self.upload(name="a\\b").status_code, 400)
        self.assertEqual(self.upload(data=b"x" * (1024 * 1024 + 1)).status_code, 413)
        self.assertEqual(list(self.archive.iterdir()), [])
        self.assertEqual({path.name for path in self.family.iterdir()}, {"other"})

    def test_folder_rename_and_move(self):
        def command(endpoint, **fields):
            return self.client.post(f"/api/{endpoint}", json={"drive": "Family", **fields}, headers=auth())

        response = command("mkdir", parts=[], name="Фото")
        self.assertEqual(response.status_code, 201)
        self.assertEqual((self.family / "Фото").stat().st_mode & 0o2777, 0o2770)
        self.assertEqual(self.upload().status_code, 201)
        response = command("move", parts=["фото.jpg"], target=[], name="Лето.jpg")
        self.assertEqual(response.status_code, 200)
        response = command("move", parts=["Лето.jpg"], target=["Фото"])
        self.assertEqual(response.status_code, 200)
        self.assertEqual((self.family / "Фото" / "Лето.jpg").read_bytes(), b"image")
        self.assertFalse((self.family / "фото.jpg").exists())
        self.assertFalse((self.family / "Лето.jpg").exists())

    def test_moves_and_mkdir_are_confined(self):
        def command(endpoint, **fields):
            return self.client.post(f"/api/{endpoint}", json={"drive": "Family", **fields}, headers=auth())

        (self.family / "one").mkdir()
        (self.family / "one" / "inside").mkdir()
        (self.family / "two").mkdir()
        self.assertEqual(command("move", parts=["one"], target=[], name="two").status_code, 409)
        self.assertEqual(command("move", parts=["one"], target=["one", "inside"]).status_code, 422)
        self.assertEqual(command("mkdir", parts=[], name="../outside").status_code, 400)
        (self.family / "link").symlink_to(self.archive, target_is_directory=True)
        self.assertEqual(command("mkdir", parts=["link"], name="outside").status_code, 404)
        self.assertEqual(command("move", parts=["link"], target=[], name="outside").status_code, 404)
        self.assertEqual(list(self.archive.iterdir()), [])
        self.assertTrue((self.family / "one" / "inside").is_dir())
        self.assertTrue((self.family / "two").is_dir())

    def test_status_and_preview_require_telegram_auth(self):
        self.assertEqual(self.client.get("/api/status").status_code, 401)
        status = self.client.get("/api/status", headers=auth()).json
        self.assertEqual(status["version"], Path("VERSION").read_text().strip())
        self.assertGreater(status["drives"][0]["total"], 0)
        self.assertIn("temperature_c", status)
        self.upload()
        payload = {"drive": "Family", "parts": ["фото.jpg"]}
        self.assertEqual(self.client.post("/api/preview", json=payload).status_code, 401)
        response = self.client.post("/api/preview", json=payload, headers=auth())
        self.assertEqual((response.status_code, response.mimetype, response.data), (200, "image/jpeg", b"image"))
        (self.family / "script.svg").write_text("<svg/>")
        payload["parts"] = ["script.svg"]
        self.assertEqual(self.client.post("/api/preview", json=payload, headers=auth()).status_code, 415)

    def test_zero_byte_files(self):
        self.assertEqual(self.upload(data=b"").status_code, 201)
        self.assertEqual((self.family / "фото.jpg").stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
