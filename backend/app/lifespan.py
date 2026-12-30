"""Simple context guard so the lifespan block below stays compact."""

from contextlib import asynccontextmanager
from typing import AsyncGenerator

from fastapi import FastAPI

from app.core.config import settings
from app.core.database import async_session_factory
from app.core.logging_config import setup_logging
from app.plugins.registry import registry
from app.scheduler.scheduler_service import shutdown_scheduler, start_scheduler
from app.services.auth_service import bootstrap_admin
from app.services.media_center.ytdlp_core import ensure_dependencies

# Strong references for fire-and-forget startup tasks
_startup_tasks: set = set()

@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None, None]:
    """Application startup / shutdown lifecycle."""
    setup_logging()
    # ── Startup ────────────────────────────────────────────────────────
    from app.core.database import init_db

    await init_db()

    # Create initial admin user
    async with async_session_factory() as db:
        await bootstrap_admin(db)

    # Register builtin plugins
    registry.load_builtin()

    # Sync builtin plugins to database (so API /plugins returns them)
    await registry.sync_builtin_to_db()

    # Start scheduler
    await start_scheduler()

    # Rebuild state owned by plugins — right now that means the rclone FUSE
    # mount, which has to come back after every container restart. Run it as a
    # background task: mounting talks to the network and must never delay the
    # web UI becoming reachable.
    import asyncio

    _startup_tasks.add(asyncio.create_task(registry.run_startup_hooks()))

    # Keep the FUSE mount alive for the whole process lifetime. The startup
    # hook above only fires when an enabled plugin instance already exists, so
    # an instance created later (or a boot-time mount that failed because the
    # network was not up yet) needs a watchdog that re-reads the config.
    from app.plugins.builtin.rclone_mount import _start_watchdog

    _start_watchdog()

    # Media Download Center — re-register per-subscription schedules
    from app.services.media_center.migrate_legacy import migrate_legacy_youtube
    from app.services.media_center.scheduler import sync_all_schedules

    # Media paths: load runtime overrides (and seed the editable setting rows)
    from app.services.media_center import settings_store

    await settings_store.load()
    settings_store.ensure_dirs()

    # One-time (idempotent) move of legacy YouTube rows into the unified center
    await migrate_legacy_youtube()
    await sync_all_schedules()


    # Start real-time metrics collector
    from app.core.metrics import start_collector
    start_collector()

    # English Learning Center — keep classifications up to date automatically.
    # The watcher covers every way a file can appear (download, SMB/SFTP copy,
    # rsync) with a single mechanism.
    from app.services.english import watcher as english_watcher

    english_watcher.start_watcher(int(settings.ENGLISH_AUTO_SCAN_SECONDS or 0))
    if settings.ENGLISH_SCAN_ON_STARTUP:
        english_watcher.request_scan("startup")

    # Media Subscription Center — detect yt-dlp/ffmpeg (auto-installs yt-dlp
    # when missing). Runs in the background so a slow pip never blocks boot.
    # Stale tasks are re-queued *after* that, so a missing yt-dlp cannot turn
    # every recovered task into a permanent failure.
    import asyncio

    async def _media_startup() -> None:
        await ensure_dependencies()
        from app.services.media_center.queue import recover_stale_tasks

        await recover_stale_tasks()

    _startup_tasks.add(asyncio.create_task(_media_startup()))

    yield

    # ── Shutdown ──────────────────────────────────────────────────────
    from app.services.english import watcher as english_watcher

    await english_watcher.stop_watcher()
    await shutdown_scheduler()
