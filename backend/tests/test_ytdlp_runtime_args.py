"""yt-dlp argv wiring for cookies and the JS runtime.

Context (2026-12-30): after a long YouTube session every video extraction began
failing with

    Sign in to confirm you're not a bot.

Diagnosis on the running container:

* the error is per **exit IP** — every video on the socks5 proxy was refused
  (5 unrelated videos, all the same), while the same proxy could still fetch
  the channel listing;
* giving yt-dlp a supported JS runtime (node 22) did not clear it either;
* the cookie setting already existed (``MEDIA_COOKIES_FILE``) and worked, but
  ``MEDIA_JS_RUNTIMES`` was declared in ``config.py`` and **never passed to
  yt-dlp** — a dead setting.

These tests pin the fixed argv behaviour without touching the network.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from app.services.media_center import engine
from app.services.media_center.base import DownloadOptions


class JsRuntimeArgTests(unittest.TestCase):
    def test_configured_runtime_is_passed_verbatim(self):
        with patch.object(engine.settings, "MEDIA_JS_RUNTIMES", "node:/opt/node/bin/node"):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        self.assertIn("--js-runtimes", args)
        self.assertEqual(args[args.index("--js-runtimes") + 1], "node:/opt/node/bin/node")

    def test_multiple_configured_runtimes_are_all_passed(self):
        with patch.object(engine.settings, "MEDIA_JS_RUNTIMES", "deno,node"):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        values = [args[i + 1] for i, a in enumerate(args) if a == "--js-runtimes"]
        self.assertEqual(values, ["deno", "node"])

    def test_blank_setting_and_no_node_means_no_flag(self):
        with patch.object(engine.settings, "MEDIA_JS_RUNTIMES", ""), \
                patch.object(engine.shutil, "which", return_value=None):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        self.assertNotIn("--js-runtimes", args)

    def test_too_old_node_is_not_passed(self):
        # yt-dlp 2026.x ignores node < 22 ("unsupported"), so passing it only
        # produces noise in the log.
        with patch.object(engine.settings, "MEDIA_JS_RUNTIMES", ""), \
                patch.object(engine.shutil, "which", return_value="/usr/bin/node"), \
                patch.object(engine, "_node_version_major", return_value=20):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        self.assertNotIn("--js-runtimes", args)

    def test_supported_node_is_auto_detected(self):
        with patch.object(engine.settings, "MEDIA_JS_RUNTIMES", ""), \
                patch.object(engine.shutil, "which", return_value="/usr/bin/node"), \
                patch.object(engine, "_node_version_major", return_value=22):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        self.assertIn("--js-runtimes", args)
        self.assertEqual(args[args.index("--js-runtimes") + 1], "node:/usr/bin/node")


class CookieArgTests(unittest.TestCase):
    def test_existing_cookies_file_is_passed(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            cookies = Path(tmp) / "cookies.txt"
            cookies.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
            with patch.object(engine.settings, "MEDIA_COOKIES_FILE", str(cookies)):
                args = engine.build_download_args(
                    "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
                )
        self.assertIn("--cookies", args)
        self.assertEqual(args[args.index("--cookies") + 1], str(cookies))

    def test_missing_cookies_file_is_ignored(self):
        with patch.object(engine.settings, "MEDIA_COOKIES_FILE", "/nonexistent/cookies.txt"):
            args = engine.build_download_args(
                "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
            )
        self.assertNotIn("--cookies", args)


if __name__ == "__main__":
    unittest.main()
