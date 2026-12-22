"""Async SQLAlchemy database session and engine."""

import logging

from collections.abc import AsyncGenerator

from sqlalchemy import text
from sqlalchemy.ext.asyncio import (
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase

from app.core.config import settings

_IS_SQLITE = "sqlite" in settings.DATABASE_URL

engine = create_async_engine(
    settings.DATABASE_URL,
    echo=settings.DEBUG,
    pool_pre_ping=True,
    pool_size=settings.DB_POOL_SIZE,
    max_overflow=settings.DB_POOL_OVERFLOW,
    pool_timeout=settings.DB_POOL_TIMEOUT,
    pool_recycle=settings.DB_POOL_RECYCLE,
    connect_args={"check_same_thread": False} if _IS_SQLITE else {},
)

if _IS_SQLITE:
    # ── Concurrency settings, required now that maintenance runs in background ──
    #
    # SQLite's default rollback journal lets a single writer block every other
    # reader *and* writer for the whole transaction. That was tolerable while
    # heavy work was user-triggered — but the English scan now runs on its own,
    # and a 60s scan made an unrelated `POST /auth/login` fail with
    # "database is locked".
    #
    #   WAL          readers never block the writer and vice versa
    #   busy_timeout instead of failing immediately, wait for the lock
    #   synchronous  NORMAL is the safe pairing with WAL (full fsync is only
    #                needed for rollback journal mode)
    from sqlalchemy import event

    @event.listens_for(engine.sync_engine, "connect")
    def _sqlite_pragmas(dbapi_connection, _record):  # noqa: ANN001
        # Transactions are opened explicitly (see _sqlite_begin_immediate), so
        # the driver must not open its own deferred one.
        dbapi_connection.isolation_level = None
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA busy_timeout=15000")
            cursor.execute("PRAGMA foreign_keys=ON")
        finally:
            cursor.close()

async def begin_write(db: AsyncSession) -> None:
    """Start the unit of work as an SQLite *writer*.

    Why this exists: under WAL, a transaction that READS first and writes later
    has to upgrade its read snapshot. If any other connection committed in
    between, SQLite rejects the upgrade **immediately** and never consults
    ``busy_timeout`` - the caller sees "database is locked" without waiting.

    Starting with ``BEGIN IMMEDIATE`` takes the write lock up front, so there is
    no upgrade and contention becomes a bounded wait instead.

    Why it is NOT applied to every transaction: a transaction that only reads
    would then take the write lock too, and any long-lived response (a paused
    video keeps its HTTP connection open indefinitely) would hold that lock for
    as long as it lives, blocking every writer in the process. Readers therefore
    stay deferred; only read-modify-write paths call this.

    Call it as the FIRST thing in a unit of work. It commits any pending changes
    first so the BEGIN is unambiguous.
    """
    if not _IS_SQLITE:
        return
    await db.commit()  # never nest: an open transaction cannot be upgraded
    await db.execute(text("BEGIN IMMEDIATE"))


async_session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)


class Base(DeclarativeBase):
    """Declarative base for all models."""

    pass


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency — yields an async session."""
    async with async_session_factory() as session:
        try:
            yield session
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()


async def init_db() -> None:
    """Create all tables and apply migrations on first start / dev mode."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    # Fix legacy SQLite tables with non-autoincrement PKs (from old BigInteger model)
    await _migrate_sqlite_autoincrement("log_entries", "id,timestamp,logger,level,source,message,extra")
    await _migrate_sqlite_autoincrement("task_executions", "id,task_id,start_time,end_time,status,exit_code,stdout,stderr,duration_ms,triggered_by,error_message")
    await _migrate_sqlite_autoincrement("notification_records", "id,channel_id,channel_type,title,message,level,event_type,status,error_message,created_at")
    # The legacy YouTube tables are only present on pre-media-center databases;
    # `services/media_center/migrate_legacy.py` reads them with raw SQL and
    # handles the audio_only → media_mode mapping, so no column migration here.
    # English Learning Center — multi-dimensional classification columns
    for table in ("courses", "lessons"):
        for column, ddl in (
            ("level", "VARCHAR(4)"),
            ("topics", "JSON"),
            ("skills", "JSON"),
            ("format", "VARCHAR(24)"),
            ("features", "JSON"),
        ):
            await _add_column_if_missing(table, column, ddl)
    for column, ddl in (
        ("repeat_target", "INTEGER NOT NULL DEFAULT 1"),
        ("completed_plays", "INTEGER NOT NULL DEFAULT 0"),
    ):
        added = await _add_column_if_missing("user_progress", column, ddl)
        if column == "completed_plays" and added:
            async with engine.begin() as conn:
                await conn.execute(
                    text("UPDATE user_progress SET completed_plays=1 WHERE completed=1 AND completed_plays=0")
                )
    # Media Download Center — task metadata snapshot columns
    for column, ddl in (
        ("channel_name", "VARCHAR(255)"),
        ("playlist_name", "VARCHAR(255)"),
        ("item_index", "INTEGER"),
        ("duration", "INTEGER"),
    ):
        await _add_column_if_missing("media_download_tasks", column, ddl)
    # Refresh-token rotation grace window (lost-response recovery).
    # Both columns are additive and nullable, so the rollback is simply to stop
    # using them: old rows keep working and nothing reads them when
    # REFRESH_REUSE_GRACE_SECONDS is 0.
    for column, ddl in (
        ("replaced_by_id", "INTEGER"),
        ("grace_used_at", "DATETIME"),
    ):
        await _add_column_if_missing("refresh_tokens", column, ddl)
    # Clean up self-referential log spam from previous sqlalchemy.engine INFO feedback loop
    await _cleanup_log_spam()


async def _add_column_if_missing(table: str, column: str, ddl: str) -> bool:
    """Add a column on existing SQLite databases (``create_all`` never alters).

    Returns ``True`` when the column was just created.
    """
    import sqlalchemy as sa

    if "sqlite" not in settings.DATABASE_URL:
        return False

    logger = logging.getLogger("naspilot.db")
    try:
        async with engine.begin() as conn:
            exists = await conn.execute(
                sa.text("SELECT name FROM sqlite_master WHERE type='table' AND name=:t"),
                {"t": table},
            )
            if not exists.fetchone():
                return False
            info = await conn.execute(sa.text(f"PRAGMA table_info('{table}')"))
            if any(row[1] == column for row in info):
                return False
            await conn.execute(sa.text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
        logger.info("Migrated %s: added column %s", table, column)
        return True
    except Exception:
        logger.exception("Failed to add column %s.%s", table, column)
        return False


async def _migrate_sqlite_autoincrement(table: str, columns: str) -> None:
    """Fix SQLite tables where ``id`` is ``BIGINT`` (does not auto-increment).

    SQLite auto-increments only ``INTEGER PRIMARY KEY`` columns, not ``BIGINT``.
    If the ``id`` column is ``BIGINT``, drop & recreate the table with correct type.
    Tables already using ``INTEGER`` are left untouched.
    """
    import sqlalchemy as sa
    import re

    if "sqlite" not in settings.DATABASE_URL:
        return

    logger = logging.getLogger("naspilot.db")
    try:
        async with engine.begin() as conn:
            # Check if table exists
            result = await conn.execute(
                sa.text(f"SELECT name FROM sqlite_master WHERE type='table' AND name='{table}'")
            )
            if not result.fetchone():
                return

            # Check id column type via PRAGMA
            info = await conn.execute(sa.text(f"PRAGMA table_info('{table}')"))
            id_col = None
            for row in info:
                if row[1] == 'id':  # row[1] = column name
                    id_col = {'type': (row[2] or '').upper(), 'pk': bool(row[5])}
                    break

            if not id_col:
                return

            # SQLite auto-increments INTEGER PRIMARY KEY automatically
            if id_col['type'] == 'INTEGER' and id_col['pk']:
                return  # already correct

            logger.warning("%s has id=%s (pk=%s) — migrating...", table, id_col['type'], id_col['pk'])

            # Build CREATE TABLE with correct id type from sqlite_master
            raw = await conn.execute(
                sa.text(f"SELECT sql FROM sqlite_master WHERE type='table' AND name='{table}'")
            )
            ddl = raw.fetchone()[0] or ""

            # Replace id column definition: id BIGINT NOT NULL → id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT
            new_ddl = re.sub(r'"id"\s+BIGINT\s+NOT\s+NULL', '"id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT', ddl, count=1)
            new_ddl = re.sub(r'\bid\s+BIGINT\s+NOT\s+NULL', 'id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT', new_ddl, count=1)
            # Remove the old table-level PRIMARY KEY(id) constraint (handles both quoted & unquoted)
            new_ddl = re.sub(r',\s*PRIMARY KEY\s*\("id"\)', '', new_ddl)
            new_ddl = re.sub(r',\s*PRIMARY KEY\s*\(id\)', '', new_ddl)
            new_ddl = re.sub(r'PRIMARY KEY\s*\("id"\)\s*,?\s*', '', new_ddl)
            new_ddl = re.sub(r'PRIMARY KEY\s*\(id\)\s*,?\s*', '', new_ddl)

            # Rename table in DDL
            new_ddl = new_ddl.replace(f'CREATE TABLE "{table}"', f'CREATE TABLE "{table}_new"')
            new_ddl = new_ddl.replace(f"CREATE TABLE {table}", f"CREATE TABLE {table}_new")

            await conn.execute(sa.text(f"DROP TABLE IF EXISTS {table}_new"))
            await conn.execute(sa.text(new_ddl))
            try:
                await conn.execute(sa.text(f"INSERT INTO {table}_new SELECT {columns} FROM {table}"))
            except Exception:
                pass
            await conn.execute(sa.text(f"DROP TABLE IF EXISTS {table}"))
            await conn.execute(sa.text(f"ALTER TABLE {table}_new RENAME TO {table}"))
            logger.info("%s migration complete", table)
    except Exception:
        logger.exception("%s migration failed (non-fatal)", table)


async def _cleanup_log_spam() -> None:
    """Delete all legacy DB log entries — logs now go to file only.

    The log_entries table is kept for schema compatibility but no new rows
    are written. Delete all existing rows to reduce DB file size, then
    vacuum on a separate connection (SQLite forbids VACUUM inside a transaction).
    """
    import sqlalchemy as sa

    if "sqlite" not in settings.DATABASE_URL:
        return

    logger = logging.getLogger("naspilot.db")
    deleted = 0

    # ── Step 1: DELETE inside a transaction (auto-committed on exit) ──
    try:
        async with engine.begin() as conn:
            result = await conn.execute(
                sa.text("SELECT name FROM sqlite_master WHERE type='table' AND name='log_entries'")
            )
            if not result.fetchone():
                return

            result = await conn.execute(sa.text("DELETE FROM log_entries"))
            deleted = result.rowcount
        # engine.begin() commits on __aexit__
    except Exception:
        logger.exception("Log entries cleanup failed (non-fatal)")
        return

    if deleted > 0:
        logger.info("Deleted %d legacy DB log entries (logs now file-only)", deleted)
    else:
        return  # nothing to vacuum

    # ── Step 2: VACUUM on separate connection (outside any transaction) ──
    # SQLite forbids VACUUM from within a transaction.  The DELETE committed
    # above, so we now open a fresh connection and run VACUUM in autocommit.
    try:
        # A throwaway AUTOCOMMIT engine: VACUUM cannot run inside a transaction,
        # and the request session may already have one open. This engine carries
        # no listeners and no transaction of its own, so the statement reaches
        # SQLite unwrapped.
        vacuum_engine = create_async_engine(
            settings.DATABASE_URL,
            isolation_level="AUTOCOMMIT",
            connect_args={"check_same_thread": False} if _IS_SQLITE else {},
        )
        try:
            async with vacuum_engine.connect() as conn:
                await conn.exec_driver_sql("VACUUM")
            logger.info("Database vacuum completed")
        finally:
            await vacuum_engine.dispose()
    except Exception:
        logger.exception("Database vacuum failed (non-fatal — disk space not reclaimed)")
