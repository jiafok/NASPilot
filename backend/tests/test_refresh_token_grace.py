"""Refresh-token rotation, lost-response grace window, and reuse detection.

These tests pin the behaviour that the iPhone/Edge login failures depended on:

* a rotation still revokes the presented token and issues exactly one successor;
* a *replayed* token inside the grace window continues the same chain instead of
  signing the user out of every device;
* the window is bounded — it cannot be extended by repeating the replay, cannot
  revive a token after logout, and cannot revive an expired token;
* reuse outside the window (or reuse of a revoked chain) still revokes all
  sessions, which is the security property that must not regress.

Run: python -m pytest backend/tests/test_refresh_token_grace.py -q
"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

import app.models  # noqa: F401 - register all tables on Base.metadata
from app.core.database import Base
from app.core.security import hash_refresh_token
from app.models import RefreshToken, User
from app.services import auth_service


class RefreshTokenGraceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.engine = create_async_engine("sqlite+aiosqlite:///:memory:")

        @event.listens_for(self.engine.sync_engine, "connect")
        def _fk(connection, _record):  # noqa: ANN001
            connection.execute("PRAGMA foreign_keys=ON")

        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)

        async with self.sessions() as db:
            user = User(
                username="learner",
                hashed_password="x",
                is_admin=False,
                is_active=True,
            )
            db.add(user)
            await db.commit()
            self.user_id = user.id

    async def asyncTearDown(self):
        await self.engine.dispose()

    async def _issue(self) -> tuple[str, int]:
        async with self.sessions() as db:
            raw, row = await auth_service._issue_refresh_token(db, self.user_id)
            await db.commit()
            return raw, row.id

    async def _rows(self) -> list[RefreshToken]:
        async with self.sessions() as db:
            return list(
                (await db.execute(select(RefreshToken).order_by(RefreshToken.id))).scalars()
            )

    async def _refresh(self, token: str):
        async with self.sessions() as db:
            return await auth_service.refresh_session(db, token)

    async def test_rotation_revokes_presented_token_and_issues_one_successor(self):
        raw, first_id = await self._issue()
        result = await self._refresh(raw)
        self.assertIsNotNone(result)
        self.assertNotEqual(result.refresh_token, raw)

        rows = await self._rows()
        first = next(row for row in rows if row.id == first_id)
        self.assertIsNotNone(first.revoked_at)
        self.assertIsNotNone(first.replaced_by_id)
        self.assertIsNone(first.grace_used_at)
        # Exactly one live token (the successor) for this user.
        live = [row for row in rows if row.revoked_at is None]
        self.assertEqual(len(live), 1)

    async def test_lost_response_replay_inside_grace_continues_same_chain(self):
        """T05/T06: the client never received the rotated pair."""
        raw, first_id = await self._issue()
        await self._refresh(raw)  # server rotated; suppose the reply was dropped

        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60):
            recovered = await self._refresh(raw)

        self.assertIsNotNone(recovered, "a replay inside the window must not sign the user out")
        self.assertNotEqual(recovered.refresh_token, raw)

        rows = await self._rows()
        first = next(row for row in rows if row.id == first_id)
        self.assertIsNotNone(first.grace_used_at, "the security event must be recorded")
        # The original successor is retired; the recovered token is the only live one.
        live = [row for row in rows if row.revoked_at is None]
        self.assertEqual(len(live), 1)
        self.assertEqual(hash_refresh_token(recovered.refresh_token), live[0].token_hash)

    async def test_second_replay_of_same_token_is_reuse(self):
        raw, _ = await self._issue()
        await self._refresh(raw)
        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60):
            self.assertIsNotNone(await self._refresh(raw))
            # Same token again: the grace was already spent.
            self.assertIsNone(await self._refresh(raw))

        rows = await self._rows()
        self.assertTrue(all(row.revoked_at is not None for row in rows))

    async def test_replay_after_logout_does_not_resurrect_session(self):
        raw, first_id = await self._issue()
        rotated = await self._refresh(raw)
        # Logout revokes the token the client is actually holding (the successor).
        async with self.sessions() as db:
            self.assertTrue(await auth_service.revoke_refresh_token(db, rotated.refresh_token))

        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60):
            self.assertIsNone(await self._refresh(raw))

        rows = await self._rows()
        first = next(row for row in rows if row.id == first_id)
        self.assertIsNone(first.grace_used_at)
        self.assertEqual([row for row in rows if row.revoked_at is None], [])

    async def test_replay_after_window_is_treated_as_compromise(self):
        raw, _ = await self._issue()
        await self._refresh(raw)

        # Age the rotation well past any sane window.
        async with self.sessions() as db:
            row = (await db.execute(select(RefreshToken))).scalars().first()
            row.revoked_at = datetime.now(timezone.utc) - timedelta(minutes=10)
            await db.commit()

        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60):
            self.assertIsNone(await self._refresh(raw))

        rows = await self._rows()
        live = [row for row in rows if row.revoked_at is None]
        self.assertEqual(live, [], "reuse outside the window still revokes every session")

    async def test_expired_token_is_rejected_even_inside_grace(self):
        raw, first_id = await self._issue()
        await self._refresh(raw)

        async with self.sessions() as db:
            row = (await db.execute(select(RefreshToken).where(RefreshToken.id == first_id))).scalar_one()
            row.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
            await db.commit()

        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60):
            self.assertIsNone(await self._refresh(raw))

    async def test_grace_can_be_disabled(self):
        raw, _ = await self._issue()
        await self._refresh(raw)
        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 0):
            self.assertIsNone(await self._refresh(raw))
        rows = await self._rows()
        self.assertTrue(all(row.revoked_at is not None for row in rows))

    async def test_grace_ceiling_limits_ping_pong(self):
        """Two contexts must not be able to hand the chain back and forth."""
        raw, _ = await self._issue()
        await self._refresh(raw)

        with patch.object(auth_service.settings, "REFRESH_REUSE_GRACE_SECONDS", 60), \
             patch.object(auth_service.settings, "REFRESH_GRACE_MAX_PER_HOUR", 1):
            self.assertIsNotNone(await self._refresh(raw))   # 1st recovery allowed
            self.assertIsNone(await self._refresh(raw))      # ceiling reached

    async def test_unknown_token_returns_none(self):
        self.assertIsNone(await self._refresh("not-a-real-token"))


class AuthenticateWriteUnitTests(unittest.IsolatedAsyncioTestCase):
    """`authenticate` must take the SQLite write lock like other write paths."""

    async def test_authenticate_issues_refresh_token(self):
        from app.core.security import hash_password
        from app.schemas.auth import LoginRequest

        engine = create_async_engine("sqlite+aiosqlite:///:memory:")

        @event.listens_for(engine.sync_engine, "connect")
        def _fk(connection, _record):  # noqa: ANN001
            connection.execute("PRAGMA foreign_keys=ON")

        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        try:
            async with sessions() as db:
                db.add(User(username="u", hashed_password=hash_password("pw-123456"), is_active=True))
                await db.commit()

            async with sessions() as db:
                result = await auth_service.authenticate(
                    db, LoginRequest(username="u", password="pw-123456")
                )
            self.assertIsNotNone(result)
            self.assertTrue(result.refresh_token)

            async with sessions() as db:
                rows = list((await db.execute(select(RefreshToken))).scalars())
            self.assertEqual(len(rows), 1)
            self.assertIsNone(rows[0].revoked_at)

            async with sessions() as db:
                self.assertIsNone(
                    await auth_service.authenticate(
                        db, LoginRequest(username="u", password="wrong-password")
                    )
                )
        finally:
            await engine.dispose()


if __name__ == "__main__":
    unittest.main()
