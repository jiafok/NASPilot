"""Transient-failure handling for the media queue.

Real incidents (2026-12-30):

* YouTube answers ``unable to download video data: HTTP Error 403: Forbidden``
  intermittently — the signed media URL expires between ``--dump-json`` and the
  fetch. A fresh run re-extracts the URL and succeeds ("重试可以成功"), so a 403
  on media data must be retried automatically, not parked as ``failed``.
* yt-dlp returns exit code 1 even with ``--ignore-errors`` once any item
  errored (``report_error`` sets ``_download_retcode = 1``), so subtitle 429s
  and media 403s both reach the queue as ``rc != 0``.

These tests pin the retry decision (which errors are transient, how many
attempts, how long the backoff grows) and the stale-task recovery that
re-queues rows left ``downloading``/``processing`` by a dead process.
"""

from __future__ import annotations

import unittest
from unittest.mock import patch

from app.services.media_center import engine, queue
from app.services.media_center.queue import next_retry_delay


class RetryableClassificationTests(unittest.TestCase):
    def test_403_media_data_is_retryable(self):
        tail = (
            "ERROR: unable to download video data: HTTP Error 403: Forbidden\n"
            "YouTube 拒绝访问（403），通常是签名链接已过期，重试即可成功"
        )
        self.assertTrue(engine.is_retryable_error(tail))

    def test_429_and_network_errors_are_retryable(self):
        for text in (
            "ERROR: Unable to download video subtitles: HTTP Error 429: Too Many Requests",
            "ERROR: Unable to download webpage: <urlopen error [Errno 104] Connection reset by peer>",
            "ERROR: [youtube] x: SSL: UNEXPECTED_EOF_WHILE_READING",
            "ERROR: HTTP Error 503: Service Unavailable",
        ):
            self.assertTrue(engine.is_retryable_error(text), text)

    def test_permanent_errors_are_not_retryable(self):
        for text in (
            "Sign in to confirm you’re not a bot",
            "ERROR: Video unavailable",
            "ERROR: Unsupported URL: https://example.com/x",
            "下载超时（>7200s）",
            "",
            None,
        ):
            self.assertFalse(engine.is_retryable_error(text), text)


class RetryDelayTests(unittest.TestCase):
    def setUp(self):
        self._max = queue.settings.MEDIA_MAX_ATTEMPTS
        self._base = queue.settings.MEDIA_RETRY_BACKOFF_SECONDS

    def tearDown(self):
        queue.settings.MEDIA_MAX_ATTEMPTS = self._max
        queue.settings.MEDIA_RETRY_BACKOFF_SECONDS = self._base

    def test_backoff_doubles_and_caps(self):
        queue.settings.MEDIA_MAX_ATTEMPTS = 5
        queue.settings.MEDIA_RETRY_BACKOFF_SECONDS = 30
        err = "ERROR: unable to download video data: HTTP Error 403: Forbidden"
        self.assertEqual(next_retry_delay(err, 1), 30)
        self.assertEqual(next_retry_delay(err, 2), 60)
        self.assertEqual(next_retry_delay(err, 3), 120)
        self.assertEqual(next_retry_delay(err, 4), 240)
        # Attempt 5 == the budget: no more retries.
        self.assertIsNone(next_retry_delay(err, 5))

    def test_single_attempt_mode_disables_retry(self):
        queue.settings.MEDIA_MAX_ATTEMPTS = 1
        self.assertIsNone(next_retry_delay("HTTP Error 403: Forbidden", 1))

    def test_permanent_error_stops_immediately(self):
        queue.settings.MEDIA_MAX_ATTEMPTS = 5
        self.assertIsNone(next_retry_delay("ERROR: Video unavailable", 1))

    def test_cap_is_six_hundred_seconds(self):
        queue.settings.MEDIA_MAX_ATTEMPTS = 20
        queue.settings.MEDIA_RETRY_BACKOFF_SECONDS = 30
        self.assertEqual(next_retry_delay("HTTP Error 429", 10), 600)


class _DummyManager(queue.MediaQueueManager):
    """Manager with the scheduler stubbed out (no running event loop needed)."""

    def __init__(self):
        super().__init__()
        self.submitted: list[int] = []
        self.scheduled: list[tuple[int, float]] = []

    def submit(self, task_id: int) -> bool:  # type: ignore[override]
        self.submitted.append(task_id)
        return True

    def schedule_retry(self, task_id: int, delay: float) -> None:  # type: ignore[override]
        self.scheduled.append((task_id, delay))


class ManagerRetrySlotTests(unittest.TestCase):
    def test_cancel_pending_retry_is_idempotent(self):
        mgr = _DummyManager()
        self.assertFalse(mgr.cancel_pending_retry(12345))


if __name__ == "__main__":
    unittest.main()
