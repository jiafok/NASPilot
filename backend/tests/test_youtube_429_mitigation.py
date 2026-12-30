"""YouTube 字幕 429 的防护策略。

真实故障（2026-12-30）：订阅里的 20 个 YouTube 任务全部失败，错误完全相同：

    YouTube 限流（429），请稍后重试或降低同步频率 —
    ERROR: Unable to download video subtitles for 'zh-Hans': HTTP Error 429: Too Many Requests

根因有两条：

1. 容器里没有 `MEDIA_SUB_LANGS`，代码落回默认列表 `en,…,zh-Hans,…`。
   在英语视频上，`zh-Hans` 不是原文轨，而是 YouTube 现生成的**翻译字幕**；
   这类请求会被限流。实测 `en` 能下，`zh-Hans` 必 429。
2. `yt-dlp` 先下字幕、再下视频，且没传 `--ignore-errors`：一条可选字幕轨
   429 就把整个任务终止，视频根本没下载（目录里只留下 `.en.vtt`）。

修复：YouTube 只请求非英文的 `-orig`（原文）轨、加 `--ignore-errors` 兜底、
字幕之间留 1 秒间隔、媒体已下但字幕缺时记为“已完成 + 警告”。
"""

import unittest
from types import SimpleNamespace

from app.services.media_center import engine
from app.services.media_center.base import DownloadOptions, resolve_options
from app.services.media_center.providers import (
    BilibiliProvider,
    YoutubeProvider,
    _subtitle_sidecar_present,
)


class YoutubeSubLangTests(unittest.TestCase):
    def test_english_codes_are_kept_as_is(self):
        self.assertEqual(
            YoutubeProvider.adjust_sub_langs("en,en-US,en-GB"),
            "en,en-US,en-GB",
        )

    def test_non_english_codes_become_original_only(self):
        # `zh-Hans` on an English video is an on-demand translation -> 429.
        # `zh-Hans-orig` is the original track (only exists when the video *is*
        # Chinese), so it never touches the translation endpoint.
        self.assertEqual(
            YoutubeProvider.adjust_sub_langs("en,zh,zh-Hans,ai-zh"),
            "en,zh-orig,zh-Hans-orig,ai-zh-orig",
        )

    def test_wildcards_are_reduced_to_the_base_code(self):
        # yt-dlp reads each entry as a regex; `en.*` matches every translated
        # track (en-de, en-fr, …) which is the original 429 flood.
        self.assertEqual(YoutubeProvider.adjust_sub_langs("en.*"), "en")
        self.assertEqual(YoutubeProvider.adjust_sub_langs("zh-*"), "zh-orig")

    def test_duplicates_are_removed(self):
        self.assertEqual(
            YoutubeProvider.adjust_sub_langs("en,en,zh-Hans,zh-Hans"),
            "en,zh-Hans-orig",
        )

    def test_other_providers_are_untouched(self):
        self.assertEqual(BilibiliProvider.adjust_sub_langs("en,zh-Hans,ai-zh"), "en,zh-Hans,ai-zh")


class ResolveOptionsTests(unittest.TestCase):
    def setUp(self):
        # The developer's .env may set MEDIA_SUB_LANGS (e.g. `en.*`); pin the
        # value under test so the assertion does not depend on the machine.
        from app.core.config import settings

        self._settings = settings
        self._saved = settings.MEDIA_SUB_LANGS
        settings.MEDIA_SUB_LANGS = "en,en-US,en-GB,zh,zh-CN,zh-Hans,zh-Hant,ai-zh"

    def tearDown(self):
        self._settings.MEDIA_SUB_LANGS = self._saved

    @staticmethod
    def _sub(**overrides):
        base = dict(
            provider="youtube",
            media_mode="video",
            audio_only=False,
            video_height=720,
            audio_format="mp3",
            number_prefix=False,
            rate_limit=None,
            network_mode="direct",
            proxy_url=None,
            proxy_username=None,
            proxy_password=None,
            vpn_container=None,
        )
        base.update(overrides)
        return SimpleNamespace(**base)

    def test_youtube_resolution_uses_original_only_languages(self):
        options = resolve_options(self._sub())
        self.assertIn("en", options.sub_langs.split(","))
        self.assertIn("zh-Hans-orig", options.sub_langs.split(","))
        # The plain translation code must never reach yt-dlp for YouTube.
        self.assertNotIn("zh-Hans", options.sub_langs.split(","))

    def test_bilibili_resolution_keeps_the_configured_languages(self):
        options = resolve_options(self._sub(provider="bilibili"))
        self.assertIn("zh-Hans", options.sub_langs.split(","))
        self.assertNotIn("zh-Hans-orig", options.sub_langs.split(","))


class DownloadArgTests(unittest.TestCase):
    def test_ignore_errors_is_passed(self):
        # Without it a 429 on an optional subtitle aborts before the video.
        args = engine.build_download_args(
            "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
        )
        self.assertIn("--ignore-errors", args)

    def test_subtitle_requests_are_spaced(self):
        args = engine.build_download_args(
            "https://example.com/v", "%(title)s.%(ext)s", DownloadOptions()
        )
        self.assertEqual(args[args.index("--sleep-subtitles") + 1], "1")

    def test_empty_sub_langs_falls_back_to_the_constant(self):
        from app.core.config import DEFAULT_MEDIA_SUB_LANGS

        opts = DownloadOptions(sub_langs="")
        args = engine.build_download_args("https://example.com/v", "%(title)s.%(ext)s", opts)
        self.assertEqual(args[args.index("--sub-langs") + 1], DEFAULT_MEDIA_SUB_LANGS)

    def test_constant_has_no_regex_wildcards(self):
        from app.core.config import DEFAULT_MEDIA_SUB_LANGS

        self.assertFalse([c for c in DEFAULT_MEDIA_SUB_LANGS.split(",") if "*" in c])


class SidecarWarningTests(unittest.TestCase):
    def test_sidecar_detected_for_downloaded_subtitle(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            media = root / "Lesson.mp4"
            media.write_bytes(b"")
            self.assertFalse(_subtitle_sidecar_present(str(media)))
            (root / "Lesson.en.srt").write_text("1\n", encoding="utf-8")
            self.assertTrue(_subtitle_sidecar_present(str(media)))

    def test_missing_primary_is_not_a_crash(self):
        self.assertFalse(_subtitle_sidecar_present(None))
        self.assertFalse(_subtitle_sidecar_present(""))
        self.assertFalse(_subtitle_sidecar_present("/nonexistent/dir/Lesson.mp4"))


if __name__ == "__main__":
    unittest.main()
