import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from deploy import update


class UpdateTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.releases = self.root / "releases"
        self.releases.mkdir()
        self.current = self.root / "current"
        self.old = self.releases / "v0.1.0"
        self.old.mkdir()
        self.current.symlink_to(self.old)
        paths = patch.multiple(update, INSTALL=self.root, RELEASES=self.releases, CURRENT=self.current)
        paths.start()
        self.addCleanup(paths.stop)

    def archive(self, path, tag="v0.2.0", extra=None):
        with ZipFile(path, "w") as archive:
            for name in update.MANIFEST:
                archive.writestr(name, tag if name == "VERSION" else "data")
            if extra:
                archive.writestr(extra, "test")

    def test_unexpected_or_wrong_version_archive_is_rejected(self):
        archive = self.root / "test.zip"
        stage = self.root / "stage"
        self.archive(archive, extra="../other")
        with self.assertRaises(ValueError):
            update.unpack(archive, stage, "v0.2.0")
        self.archive(archive, tag="v0.3.0")
        with self.assertRaises(ValueError):
            update.unpack(archive, stage, "v0.2.0")

    def test_releases_are_installed_and_failed_health_rolls_back(self):
        def download(repo, release, target):
            self.archive(target)

        with (
            patch.object(update, "release_metadata", return_value={"tag_name": "v0.2.0"}),
            patch.object(update, "download", side_effect=download),
            patch.object(update, "restart") as restart,
            patch.object(update, "check_health", side_effect=RuntimeError("unhealthy")),
        ):
            with self.assertRaises(RuntimeError):
                update.install("user/telegram-drive")
            self.assertEqual(self.current.resolve(), self.old)
            self.assertEqual(restart.call_count, 2)

        with (
            patch.object(update, "release_metadata", return_value={"tag_name": "v0.2.0"}),
            patch.object(update, "download", side_effect=download) as fetch,
            patch.object(update, "restart"),
            patch.object(update, "check_health"),
        ):
            update.install("user/telegram-drive")
            update.install("user/telegram-drive")
            self.assertEqual(self.current.resolve(), self.releases / "v0.2.0")
            self.assertEqual(fetch.call_count, 1)
